const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { createHandler } = require("../parts-requests");
const { syncSimulatedReceipts } = require("../_shared/parts-request-purchase-order");

const tenant = "parts-test";
const owner = { userId: "owner", userRoles: ["admin"], displayName: "Owner" };
const foreman = { userId: "foreman", userRoles: ["parts-foreman"], displayName: "Foreman" };
const tech = { userId: "tech", userRoles: ["authenticated"], displayName: "Tech" };
const miss = () => Object.assign(new Error("Not found"), { statusCode: 404 });

function setup(isLocal = true) {
  const tables = new Map();
  let rejectInvoiceEdit = false;
  let rejectSyncFlag = false;
  let rejectNextPurchaseOrder = false;
  function table(name) {
    if (tables.has(name)) return tables.get(name);
    const rows = new Map();
    const key = (p, r) => p + "/" + r;
    const client = {
      async getEntity(p, r) {
        if (!rows.has(key(p, r))) throw miss();
        return structuredClone(rows.get(key(p, r)));
      },
      async createEntity(row) {
        if (name === "purchaseorders" && rejectNextPurchaseOrder) {
          rejectNextPurchaseOrder = false;
          throw new Error("Purchase order storage unavailable");
        }
        const id = key(row.partitionKey, row.rowKey);
        if (rows.has(id)) throw Object.assign(new Error("Conflict"), { statusCode: 409 });
        rows.set(id, structuredClone(row));
      },
      async replaceIfRevision(row, revision) {
        if (name === "servicedocuments" && rejectInvoiceEdit) { rejectInvoiceEdit = false; return false; }
        if (name === "partsrequests" && rejectSyncFlag && JSON.parse(row.requestJson).invoiceSynced) {
          rejectSyncFlag = false;
          return false;
        }
        const id = key(row.partitionKey, row.rowKey);
        if (rows.get(id)?.revision !== revision) return false;
        rows.set(id, structuredClone(row));
        return true;
      },
      async *listEntities({ queryOptions: { filter } }) {
        const partition = filter.split("'")[1];
        for (const row of rows.values()) if (row.partitionKey === partition) yield structuredClone(row);
      }
    };
    tables.set(name, client);
    return client;
  }
  const handle = createHandler({
    table, isLocal: () => isLocal,
    authorize: (context, req) => {
      if (!req.actor) context.res = { status: 401 };
      return req.actor;
    }
  });
  async function call(actor, body, tenantId = tenant, query, headers = {}) {
    const context = {};
    await handle(context, { actor, body, query, method: body ? "POST" : "GET", headers: { "x-tenant-id": tenantId, ...headers } });
    return context.res;
  }
  return {
    call, table,
    failNextInvoiceEdit() { rejectInvoiceEdit = true; },
    failNextSyncFlag() { rejectSyncFlag = true; },
    failNextPurchaseOrder() { rejectNextPurchaseOrder = true; }
  };
}

async function seed({ table }) {
  await table("workitems").createEntity({ partitionKey: tenant, rowKey: "work-1", invoiceId: "inv-1", jobId: "job-1", vehicleId: "v-1" });
  await table("servicedocuments").createEntity({
    partitionKey: tenant, rowKey: "inv-1", revision: randomUUID(),
    documentJson: JSON.stringify({
      id: "inv-1", documentType: "invoice", invoiceNumber: "INV-100", stage: "accepted",
      vehicleId: "v-1", subtotal: 100, taxTotal: 0, total: 100,
      paidAmount: 100, paymentDate: "2026-11-01", lineItems: [
        { id: "labor", type: "labor", lineSubtotal: 100, taxAmount: 0, lineTotal: 100 }
      ], paymentTransactions: [{ transactionId: "original-payment" }], timeline: []
    })
  });
  await table("appsettings").createEntity({ partitionKey: tenant, rowKey: "business.tax.rate", valueJson: "8.25" });
}

function request(sku = "DEMO-OF330", quantity = 1) {
  return { id: randomUUID(), op: "create", jobId: "work-1", urgency: "Today", lines: [{ sku, quantity, unitCost: 1 }] };
}

async function invoice(app) {
  return JSON.parse((await app.table("servicedocuments").getEntity(tenant, "inv-1")).documentJson);
}

test("requires local staff and uses the exact linked invoice", async () => {
  assert.equal((await setup(false).call(owner)).status, 404);
  const app = setup();
  assert.equal((await app.call(null)).status, 401);
  assert.equal((await app.call(tech, request())).status, 409);
  await seed(app);
  assert.equal((await app.call(tech)).body.jobs[0].invoiceNumber, "INV-100");
  assert.equal((await app.call(tech, request(), "another-tenant")).status, 409);
});

test("catalog lookups are read-only and do not expose jobs or requests", async () => {
  const app = setup();
  await seed(app);
  await app.call(tech, request());
  const lookup = await app.call(tech, undefined, tenant, { scope: "catalog" });
  assert.equal(lookup.status, 200);
  assert.deepEqual(Object.keys(lookup.body).sort(), ["catalog", "source"]);
  assert.equal(lookup.body.source, "simulated");
});

test("dashboard approvals respect review authority and disappear after a decision", async () => {
  const app = setup();
  await seed(app);
  const routine = { ...request(), urgency: "This week" };
  const urgent = { ...request("DEMO-BP101"), urgency: "Now" };
  await app.call(tech, routine);
  await app.call(tech, urgent);
  const alerts = actor => app.call(actor, undefined, tenant, { scope: "alerts" });
  const ids = result => result.body.approvals.map(item => item.id);
  assert.equal((await alerts(null)).status, 401);
  assert.deepEqual(ids(await alerts(tech)), []);
  assert.deepEqual(ids(await alerts(foreman)), [routine.id]);
  assert.deepEqual(ids(await alerts(owner)), [urgent.id, routine.id]);
  assert.equal((await app.call(owner, { op: "review", id: urgent.id, decision: "deny", note: " " })).status, 400);
  assert.equal((await app.call(owner, { op: "review", id: urgent.id, decision: "deny", note: "Use another part." })).status, 200);
  assert.deepEqual(ids(await alerts(owner)), [routine.id]);
  assert.equal((await app.call(foreman, { op: "review", id: routine.id, decision: "approve" })).status, 200);
  assert.deepEqual(ids(await alerts(owner)), []);
  assert.equal((await invoice(app)).lineItems.length, 2);
});

test("only the requester gets and can clear a denied request alert", async () => {
  const app = setup();
  await seed(app);
  const requester = { ...tech, source: "dev", userId: "dev-user", email: "requester@example.test" };
  const coworker = { ...requester, email: "coworker@example.test" };
  const input = request();
  await app.call(requester, input);
  const ack = { op: "acknowledge-denial", id: input.id };
  assert.equal((await app.call(requester, ack)).status, 404);
  await app.call(owner, { op: "review", id: input.id, decision: "deny", note: "Already in the shop." });
  const alerts = actor => app.call(actor, undefined, tenant, { scope: "alerts" });
  const denials = (await alerts(requester)).body.denials;
  assert.equal(denials.length, 1);
  assert.equal(denials[0].decisionNote, "Already in the shop.");
  assert.equal(denials[0].requesterId, undefined);
  assert.deepEqual((await alerts(owner)).body.denials, []);
  assert.deepEqual((await alerts(coworker)).body.denials, []);
  assert.deepEqual((await app.call(requester, undefined, "another-tenant", { scope: "alerts" })).body.denials, []);
  assert.equal((await app.call(coworker, ack)).status, 404);
  assert.equal((await app.call(owner, ack)).status, 404);
  assert.equal((await app.call(requester, ack)).status, 200);
  assert.equal((await app.call(requester, ack)).status, 200);
  assert.deepEqual((await alerts(requester)).body.denials, []);
  const history = (await app.call(requester)).body;
  assert.deepEqual(history.mine, [input.id]);
  assert.equal(history.requests[0].decisionNote, denials[0].decisionNote);
  assert.equal((await invoice(app)).lineItems.length, 1);
  const orders = app.table("purchaseorders").listEntities({ queryOptions: { filter: `PartitionKey eq '${tenant}'` } });
  assert.equal((await orders.next()).done, true);
});

test("staff PIN sessions cannot fall back to Pathflow, cross locations or request unassigned jobs", async () => {
  const app = setup();
  await seed(app);
  await app.table("workitems").createEntity({ partitionKey: tenant, rowKey: "work-2", invoiceId: "inv-1" });
  const staffMode = { "x-parts-staff": "1" };
  const staff = (body, cookie, location = tenant, query) => app.call(null, body, location, query, { ...staffMode, cookie });
  const member = { op: "save-staff", name: "Bay Technician", pin: "358419", role: "tech", active: true, jobs: ["work-1"] };
  assert.equal((await app.call(tech, member)).status, 403);
  const saved = await app.call(owner, member);
  assert.equal(saved.status, 200);
  assert.equal(saved.body.pinHash, undefined);
  assert.equal((await app.call(owner, undefined, tenant, undefined, staffMode)).status, 401);
  const login = await staff({ op: "staff-login", name: "bay technician", pin: member.pin });
  assert.equal(login.status, 200);
  assert.match(login.headers["set-cookie"], /Path=\/api\/parts-requests; HttpOnly; SameSite=Strict/);
  const cookie = login.headers["set-cookie"].split(";")[0];
  const shop = await staff(undefined, cookie);
  assert.deepEqual(shop.body.jobs.map(job => job.id), ["work-1"]);
  assert.equal(shop.body.staffName, "Bay Technician");
  assert.equal((await app.call(null, undefined, tenant, undefined, { cookie })).status, 401);
  assert.equal((await staff(undefined, cookie, "other-tenant")).status, 401);
  assert.equal((await staff(undefined, cookie, tenant, { scope: "setup" })).status, 403);
  assert.equal((await staff({ ...request(), jobId: "work-2" }, cookie)).status, 404);
  const mine = request();
  assert.equal((await staff(mine, cookie)).status, 201);
  assert.equal((await staff({ op: "review", id: mine.id, decision: "approve" }, cookie)).status, 403);
  const updated = await app.call(owner, { ...member, id: saved.body.id, pin: "", jobs: ["work-2"] });
  assert.equal(updated.status, 200);
  assert.deepEqual((await staff(undefined, cookie)).body.jobs.map(job => job.id), ["work-2"]);
  assert.equal((await staff({ op: "staff-logout" }, cookie)).status, 200);
  assert.equal((await staff(undefined, cookie)).status, 401);
  const newLogin = await staff({ op: "staff-login", name: member.name, pin: member.pin });
  assert.equal(newLogin.status, 200);
  const nextCookie = newLogin.headers["set-cookie"].split(";")[0];
  assert.equal((await app.call(owner, { ...member, id: saved.body.id, pin: "", active: false })).status, 200);
  assert.equal((await staff(undefined, nextCookie)).status, 401);
});

test("a foreman only sees permitted requests and approved markup is frozen for PO and invoice retries", async () => {
  const app = setup();
  await seed(app);
  const op = { op: "save-rules", foremanLimit: 5899, markupPercent: 20 };
  assert.equal((await app.call(tech, op)).status, 403);
  assert.equal((await app.call(owner, { ...op, foremanLimit: -1 })).status, 400);
  assert.equal((await app.call(owner, op)).status, 200);
  assert.equal((await app.call(owner, undefined, "another-tenant", { scope: "setup" })).body.rules.foremanLimit, 5000);
  const member = { op: "save-staff", name: "Shop Foreman", pin: "713498", role: "foreman", active: true, jobs: [] };
  assert.equal((await app.call(owner, member)).status, 200);
  const staffMode = { "x-parts-staff": "1" };
  const login = await app.call(null, { op: "staff-login", name: member.name, pin: member.pin }, tenant, undefined, staffMode);
  const headers = { ...staffMode, cookie: login.headers["set-cookie"].split(";")[0] };
  const requestAtLimit = request("DEMO-BP101");
  const aboveLimit = request("DEMO-BR220");
  await app.call(tech, requestAtLimit);
  await app.call(tech, aboveLimit);
  const scope = await app.call(null, undefined, tenant, undefined, headers);
  assert.equal(scope.body.role, "foreman");
  assert.deepEqual(scope.body.jobs, []);
  assert.deepEqual(scope.body.invoices, []);
  assert.deepEqual(scope.body.requests.map(item => item.id), [requestAtLimit.id]);
  assert.equal((await app.call(null, { op: "review", id: aboveLimit.id, decision: "approve" }, tenant, undefined, headers)).status, 404);
  app.failNextInvoiceEdit();
  const ordered = await app.call(null, { op: "review", id: requestAtLimit.id, decision: "approve" }, tenant, undefined, headers);
  assert.equal(ordered.body.invoiceSynced, false);
  assert(ordered.body.purchaseOrderId);
  assert.equal((await app.call(null, { op: "sync-invoice", id: requestAtLimit.id }, tenant, undefined, headers)).status, 403);
  assert.equal((await app.call(owner, { ...op, markupPercent: 10 })).status, 200);
  assert.equal((await app.call(owner, { op: "sync-invoice", id: requestAtLimit.id })).body.invoiceSynced, true);
  const saved = await invoice(app);
  assert.equal(saved.lineItems[1].unitPrice, 70.79);
  const order = await app.table("purchaseorders").getEntity(tenant, ordered.body.purchaseOrderId);
  const need = await app.table("inventoryneeds").getEntity(tenant, JSON.parse(order.linesJson)[0].needId);
  assert.equal(need.customerPrice, 70.79);
  assert.equal(saved.paidAmount, 100);
});

test("repeated incorrect PINs lock a staff account until the admin resets the PIN", async () => {
  const app = setup();
  const member = { op: "save-staff", name: "Bay Tech", pin: "917382", role: "tech", active: true, jobs: [] };
  const saved = await app.call(owner, member);
  const login = pin => app.call(null, { op: "staff-login", name: member.name, pin }, tenant, undefined, { "x-parts-staff": "1" });
  for (let i = 0; i < 5; i++) assert.equal((await login("918373")).status, 401);
  assert.equal((await login(member.pin)).status, 429);
  await app.call(owner, { ...member, id: saved.body.id, pin: "746318" });
  assert.equal((await login(member.pin)).status, 401);
  assert.equal((await login("746318")).status, 200);
});

test("a final invoice sent after submission is not updated or ordered", async () => {
  const app = setup();
  await seed(app);
  const input = request();
  await app.call(tech, input);
  const documents = app.table("servicedocuments");
  const row = await documents.getEntity(tenant, "inv-1");
  const doc = JSON.parse(row.documentJson);
  doc.timeline.push({ message: "Final invoice sent to customer." });
  await documents.replaceIfRevision({ ...row, documentJson: JSON.stringify(doc) }, row.revision);
  assert.equal((await app.call(owner, { op: "review", id: input.id, decision: "approve" })).status, 409);
  assert.equal((await app.call(owner)).body.requests[0].status, "Waiting");
  assert.equal((await invoice(app)).lineItems.length, 1);
});

test("uses authoritative cost and enforces approval and visibility boundaries", async () => {
  const app = setup();
  await seed(app);
  const expensive = request("DEMO-BP101");
  const created = await app.call(tech, expensive);
  assert.equal(created.status, 201);
  assert.equal(created.body.lines[0].part.unitCost, 5899);
  assert.equal((await app.call(tech, expensive)).status, 200);
  assert.equal((await app.call({ ...tech, userId: "other-tech" })).body.requests.length, 0);
  assert.equal((await app.call(foreman)).body.requests.length, 0);
  assert.equal((await app.call(foreman, { op: "review", id: expensive.id, decision: "approve" })).status, 404);
  assert.equal((await app.call(tech, { op: "review", id: expensive.id, decision: "approve" })).status, 403);
  assert.equal((await app.call(owner, { op: "review", id: expensive.id, decision: "deny" })).status, 400);
  const denied = await app.call(owner, { op: "review", id: expensive.id, decision: "deny", note: "Use an alternate part." });
  assert.equal(denied.body.status, "Denied");
  assert.equal((await app.call(tech)).body.requests[0].decisionNote, "Use an alternate part.");
  assert.equal((await invoice(app)).lineItems.length, 1);
});

test("a confirmed order updates the existing invoice without changing the recorded payment", async () => {
  const app = setup();
  await seed(app);
  const input = request();
  await app.call(tech, input);
  const approval = { op: "review", id: input.id, decision: "approve" };
  const replies = await Promise.all([app.call(foreman, approval), app.call(owner, approval)]);
  assert.deepEqual(replies.map(reply => reply.status).sort(), [200, 409]);
  assert.equal(replies.find(reply => reply.status === 200).body.invoiceSynced, true);
  const approvalResult = replies.find(reply => reply.status === 200).body;
  const updated = await invoice(app);
  assert.equal(updated.lineItems.length, 2);
  assert.equal(updated.stage, "sent");
  assert.equal(updated.total, 113.57);
  assert.equal(updated.paidAmount, 100);
  assert.equal(updated.paymentTransactions[0].transactionId, "original-payment");
  assert.equal(updated.lineItems[1].partStatus, "ordered");
  const purchaseOrder = await app.table("purchaseorders").getEntity(tenant, approvalResult.purchaseOrderId);
  const [poLine] = JSON.parse(purchaseOrder.linesJson);
  assert.equal(purchaseOrder.status, "ordered");
  assert.equal(purchaseOrder.simulated, true);
  assert.equal(poLine.relatedInvoiceLineItemId, updated.lineItems[1].id);
  assert.equal(poLine.needId, updated.lineItems[1].jobPartId);
  const need = await app.table("inventoryneeds").getEntity(tenant, poLine.needId);
  assert.equal(need.relatedWorkItemId, "work-1");
  assert.equal(need.purchaseOrderId, approvalResult.purchaseOrderId);
  assert.equal(need.qtyOrdered, 1);
  assert.equal((await app.call(owner)).body.invoices[0].invoice.due, 1357);
});

test("a failed PO write can be repaired without duplicating the need or modifying the invoice again", async () => {
  const app = setup();
  await seed(app);
  const input = request("DEMO-OF330", 2);
  await app.call(tech, input);
  app.failNextPurchaseOrder();
  const first = await app.call(owner, { op: "review", id: input.id, decision: "approve" });
  assert.equal(first.body.purchaseOrderId, undefined);
  assert.equal(first.body.invoiceSynced, true);
  const repair = { op: "sync-purchase-order", id: input.id };
  const second = await app.call(owner, repair);
  const replay = await app.call(owner, repair);
  assert.equal(second.body.purchaseOrderId, replay.body.purchaseOrderId);
  assert.equal(second.body.orderNumber, first.body.orderNumber);
  const saved = await invoice(app);
  assert.equal(saved.lineItems.length, 2);
  const row = await app.table("inventoryneeds").getEntity(tenant, saved.lineItems[1].jobPartId);
  assert.equal(row.qtyOrdered, 2);
  assert.equal(row.qtyReceived, 0);
  assert.equal(row.purchaseOrderId, second.body.purchaseOrderId);
});

test("receipt projection never double-counts a partial or overwrites a later full receipt", async () => {
  const app = setup();
  await seed(app);
  const input = request("DEMO-OF330", 2);
  await app.call(tech, input);
  const approval = await app.call(owner, { op: "review", id: input.id, decision: "approve" });
  const orders = app.table("purchaseorders");
  const needs = app.table("inventoryneeds");
  const order = await orders.getEntity(tenant, approval.body.purchaseOrderId);
  const [line] = JSON.parse(order.linesJson);
  const receipt = async qty => syncSimulatedReceipts(needs, tenant, order.rowKey, [{ ...line, qtyReceived: qty }], new Date().toISOString());
  await receipt(1);
  await receipt(1);
  const partial = await needs.getEntity(tenant, line.needId);
  assert.equal(partial.qtyReceived, 1);
  assert.equal(partial.jobPartStatus, "ordered");
  await receipt(2);
  await receipt(1);
  const complete = await needs.getEntity(tenant, line.needId);
  assert.equal(complete.qtyReceived, 2);
  assert.equal(complete.jobPartStatus, "received");
  await orders.replaceIfRevision({ ...order, status: "received", linesJson: JSON.stringify([{ ...line, qtyReceived: 2 }]) }, order.revision);
  const mine = (await app.call(tech)).body.requests[0];
  assert.equal(mine.status, "Arrived");
  assert.equal(mine.qtyReceived, 2);
});

test("retries an invoice conflict or dropped sync flag without reordering or duplicating lines", async () => {
  const app = setup();
  await seed(app);
  const input = request();
  await app.call(tech, input);
  app.failNextInvoiceEdit();
  const first = await app.call(owner, { op: "review", id: input.id, decision: "approve" });
  assert.equal(first.body.invoiceSynced, false);
  assert.equal((await invoice(app)).lineItems.length, 1);
  app.failNextSyncFlag();
  const retry = await app.call(owner, { op: "sync-invoice", id: input.id });
  assert.equal(retry.body.invoiceSynced, false);
  assert.equal((await invoice(app)).lineItems.length, 2);
  const repaired = await app.call(owner, { op: "sync-invoice", id: input.id });
  assert.equal(repaired.body.invoiceSynced, true);
  assert.equal(repaired.body.orderNumber, first.body.orderNumber);
  assert.equal((await invoice(app)).lineItems.length, 2);
});
