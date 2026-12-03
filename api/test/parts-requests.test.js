const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { createHandler } = require("../parts-requests");
const { syncSimulatedReceipts } = require("../_shared/parts-request-purchase-order");
const { STAFF_TABLE, saveStaff } = require("../_shared/parts-request-access");

const tenant = "parts-test";
const owner = { userId: "owner", email: "owner@example.test", userRoles: ["admin"], displayName: "Owner" };
const foreman = { userId: "foreman", email: "foreman@example.test", userRoles: ["authenticated"], displayName: "Foreman" };
const tech = { userId: "tech", email: "tech@example.test", userRoles: ["authenticated"], displayName: "Tech" };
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
        const resource = filter.match(/ and resource eq '([^']+)'/)?.[1];
        for (const row of rows.values()) {
          if (row.partitionKey === partition && (!resource || row.resource === resource)) yield structuredClone(row);
        }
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

async function addMember(app, actor, role = "tech", location = tenant) {
  await app.table("useraccess").createEntity({
    partitionKey: "v1", rowKey: actor.email, email: actor.email, displayName: actor.displayName, status: "active",
    locationIdsJson: JSON.stringify([location])
  });
  if (role) await saveStaff(app.table(STAFF_TABLE), location, actor.email, { role, active: true });
}

async function seed(app) {
  const { table } = app;
  await table("workitems").createEntity({ partitionKey: tenant, rowKey: "work-1", invoiceId: "inv-1", jobId: "job-1", vehicleId: "v-1", customerId: "customer-1" });
  await table("servicedocuments").createEntity({
    partitionKey: tenant, rowKey: "inv-1", revision: randomUUID(),
    documentJson: JSON.stringify({
      id: "inv-1", documentType: "invoice", invoiceNumber: "INV-100", stage: "accepted",
      vehicleId: "v-1", customerId: "customer-1", subtotal: 100, taxTotal: 0, total: 100,
      paidAmount: 100, paymentDate: "2026-11-01", lineItems: [
        { id: "labor", type: "labor", lineSubtotal: 100, taxAmount: 0, lineTotal: 100 }
      ], paymentTransactions: [{ transactionId: "original-payment" }], timeline: []
    })
  });
  await table("appsettings").createEntity({ partitionKey: tenant, rowKey: "business.tax.rate", valueJson: "8.25" });
  await addMember(app, tech);
  await addMember(app, foreman, "foreman");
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
  assert.equal((await app.call(tech, request())).status, 403);
  await seed(app);
  assert.equal((await app.call(tech)).body.jobs[0].invoiceNumber, "INV-100");
  assert.equal((await app.call(tech, request(), "another-tenant")).status, 403);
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
  await addMember(app, requester);
  await addMember(app, coworker);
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

test("technicians see all location jobs without assignments and still require live permissions", async () => {
  const app = setup();
  await seed(app);
  await app.table("workitems").createEntity({ partitionKey: tenant, rowKey: "work-2", invoiceId: "inv-1", customerId: "customer-1" });
  await app.table("workitems").createEntity({ partitionKey: tenant, rowKey: "completed", invoiceId: "inv-1", completedAt: "2026-11-02T12:00:00Z" });
  await app.table("workitems").createEntity({ partitionKey: tenant, rowKey: "lead-with-no-invoice" });
  const staff = (body, location = tenant, query) => app.call(tech, body, location, query);
  const member = { op: "save-staff", email: tech.email, role: "tech", active: true };
  assert.equal((await app.call(tech, member)).status, 403);
  const saved = await app.call(owner, member);
  assert.equal(saved.status, 200);
  assert.equal(saved.body.email, tech.email);
  const shop = await staff();
  assert.deepEqual(shop.body.jobs.map(job => job.id), ["work-1", "work-2"]);
  assert.deepEqual(shop.body.workOrders.map(job => job.id), ["work-1", "work-2", "completed"]);
  assert.equal(shop.body.workOrders.at(-1).stage, "Completed");
  assert.equal(shop.body.staffName, tech.displayName);
  assert.equal((await app.call(null, undefined, tenant, undefined, { cookie: "pf_parts_staff=previous-pin-session" })).status, 401);
  assert.equal((await staff(undefined, "other-tenant")).status, 403);
  assert.equal((await staff(undefined, tenant, { scope: "setup" })).status, 403);
  assert.equal((await staff({ ...request(), jobId: "work-2" })).status, 201);
  assert.equal((await staff({ op: "save-job-photo", jobId: "work-2", dataUrl: "" })).status, 400, "reaches image validation without an assignment");
  for (const op of ["save-job-photo", "share-job-photo"]) {
    assert.equal((await app.call(null, { op, jobId: "work-1" })).status, 401);
    assert.equal((await staff({ op, jobId: "work-1" }, "other-tenant")).status, 403);
    assert.equal((await staff({ op, jobId: "missing-job" })).status, 404);
  }
  const mine = request();
  assert.equal((await staff(mine)).status, 201);
  assert.equal((await staff({ op: "review", id: mine.id, decision: "approve" })).status, 403);
  assert.equal((await app.call(owner, { ...member, active: false })).status, 200);
  assert.equal((await staff()).status, 403);
});

test("a lift move updates only the linked appointment and rejects occupied, stale, or unrelated bookings", async () => {
  const app = setup();
  await seed(app);
  await app.table("appsettings").createEntity({ partitionKey: tenant, rowKey: "schedule.settings", valueJson: JSON.stringify({
    timeZone: "America/Los_Angeles", bays: [{ id: "lift-a", name: "Lift A" }, { id: "lift-b", name: "Lift B" }, { id: "lift-c", name: "Lift C" }]
  }) });
  const start = "2099-01-15T09:00:00";
  const end = "2099-01-15T11:00:00";
  const schedule = app.table("schedule");
  const slot = { partitionKey: tenant, rowKey: "visit-block", workItemId: "work-1", invoiceId: "inv-1",
    customerId: "customer-1", start, end, resource: "lift-a", notes: "Existing appointment note",
    appointmentInfoSentAt: "2026-11-01T16:00:00Z" };
  await schedule.createEntity(slot);
  await schedule.createEntity({ ...slot, rowKey: "blocked", resource: "lift-b", customerId: "", workItemId: "", isBlocked: true });
  await schedule.createEntity({ ...slot, rowKey: "other-job", workItemId: "different-job", resource: "lift-c", end: start,
    start: "2099-01-15T08:00:00" });
  await schedule.createEntity({ ...slot, rowKey: "later-block", resource: "lift-a", start: "2099-01-16T09:00:00", end: "2099-01-16T11:00:00" });
  await schedule.createEntity({ ...slot, rowKey: "foreign-tenant", partitionKey: "other-location", resource: "lift-c" });
  const [{ next, appointments }] = (await app.call(tech)).body.workOrders;
  assert.equal(next.lift, "Lift A");
  assert.deepEqual(appointments.map(a => a.id), ["visit-block", "later-block"]);
  assert.deepEqual(next.lifts.map(lift => [lift.id, lift.available]), [["lift-a", true], ["lift-b", false], ["lift-c", true]]);
  const move = { op: "move-lift", jobId: "work-1", appointmentId: slot.rowKey, expectedResource: "lift-a",
    expectedStart: start, expectedEnd: end, resource: "lift-c" };
  assert.equal((await app.call(foreman, move)).status, 403);
  assert.equal((await app.call(tech, { ...move, appointmentId: "other-job" })).status, 404);
  assert.equal((await app.call(tech, { ...move, resource: "made-up-lift" })).status, 400);
  assert.equal((await app.call(tech, { ...move, resource: "lift-b" })).status, 409);
  assert.equal((await app.call(tech, { ...move, expectedEnd: "2099-01-15T12:00:00" })).status, 409);
  assert.equal((await app.call(tech, move)).status, 200);
  const saved = await schedule.getEntity(tenant, slot.rowKey);
  assert.equal(saved.resource, "lift-c");
  assert.equal(saved.start, start);
  assert.equal(saved.end, end);
  assert.equal(saved.notes, slot.notes);
  assert.equal(saved.appointmentInfoSentResource, "lift-c");
  assert.equal((await schedule.getEntity(tenant, "later-block")).resource, "lift-a");
  assert.equal((await app.call(tech, move)).status, 409, "the same request is stale after the move");
});

test("a foreman only sees permitted requests and approved markup is frozen for PO and invoice retries", async () => {
  const app = setup();
  await seed(app);
  const op = { op: "save-rules", foremanLimit: 5899, markupPercent: 20 };
  assert.equal((await app.call(tech, op)).status, 403);
  assert.equal((await app.call(owner, { ...op, foremanLimit: -1 })).status, 400);
  assert.equal((await app.call(owner, op)).status, 200);
  assert.equal((await app.call(owner, undefined, "another-tenant", { scope: "setup" })).body.rules.foremanLimit, 5000);
  const requestAtLimit = request("DEMO-BP101");
  const aboveLimit = request("DEMO-BR220");
  await app.call(tech, requestAtLimit);
  await app.call(tech, aboveLimit);
  const scope = await app.call(foreman);
  assert.equal(scope.body.role, "foreman");
  assert.deepEqual(scope.body.jobs, []);
  assert.deepEqual(scope.body.invoices, []);
  assert.deepEqual(scope.body.requests.map(item => item.id), [requestAtLimit.id]);
  assert.equal((await app.call(foreman, { op: "review", id: aboveLimit.id, decision: "approve" })).status, 404);
  app.failNextInvoiceEdit();
  const ordered = await app.call(foreman, { op: "review", id: requestAtLimit.id, decision: "approve" });
  assert.equal(ordered.body.invoiceSynced, false);
  assert(ordered.body.purchaseOrderId);
  assert.equal((await app.call(foreman, { op: "sync-invoice", id: requestAtLimit.id })).status, 403);
  assert.equal((await app.call(owner, { ...op, markupPercent: 10 })).status, 200);
  assert.equal((await app.call(owner, { op: "sync-invoice", id: requestAtLimit.id })).body.invoiceSynced, true);
  const saved = await invoice(app);
  assert.equal(saved.lineItems[1].unitPrice, 70.79);
  const order = await app.table("purchaseorders").getEntity(tenant, ordered.body.purchaseOrderId);
  const need = await app.table("inventoryneeds").getEntity(tenant, JSON.parse(order.linesJson)[0].needId);
  assert.equal(need.customerPrice, 70.79);
  assert.equal(saved.paidAmount, 100);
});

test("the old PIN login cannot mint a session or attach a staff account", async () => {
  const app = setup();
  const login = await app.call(null, { op: "staff-login", name: "Bay Tech", pin: "917382" });
  assert.equal(login.status, 410);
  assert.equal(login.headers["set-cookie"], undefined);
  const member = { ...tech, email: "foreign@example.test" };
  await addMember(app, member, null, "other-tenant");
  assert.equal((await app.call(owner, { op: "save-staff", email: member.email, role: "tech", active: true, jobs: [] })).status, 404);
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
  const otherTech = { ...tech, userId: "other-tech", email: "other-tech@example.test" };
  await addMember(app, otherTech);
  assert.equal((await app.call(otherTech)).body.requests.length, 0);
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
