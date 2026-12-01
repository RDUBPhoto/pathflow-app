const { randomUUID } = require("node:crypto");
const { getTableClient, isLocalDevelopmentRequest, requirePrincipal } = require("../_shared/auth");
const { resolveTenantId } = require("../_shared/tenant");
const { LIMIT, catalog, fail, roleFor, cost, canSee, canReview, validateLines, activeJob,
  cents, invoicePatch, replaceRevision } = require("../_shared/parts-request-workflow");
const { purchaseOrderId, ensureSimulatedPurchaseOrder, purchaseOrderSummary } = require("../_shared/parts-request-purchase-order");
const { STAFF_TABLE, RULES_TABLE, RULES_KEY, isStaffMode, staffCookie, resolvePartsStaff, signInStaff, savePartsStaff,
  staffProfile, rulesFrom, validateRules } = require("../_shared/parts-request-access");

const REQUESTS = "partsrequests";
const DOCUMENTS = "servicedocuments";
const WORKITEMS = "workitems";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const KEY = /^[a-zA-Z0-9._:-]{1,128}$/;

function respond(context, status, body) {
  context.res = { status, headers: { "content-type": "application/json", "cache-control": "no-store" }, body };
}

async function find(client, tenant, id) {
  if (!id) return null;
  try { return await client.getEntity(tenant, id); }
  catch (error) { if (error.statusCode !== 404) throw error; return null; }
}

async function rows(client, tenant) {
  const result = [];
  for await (const row of client.listEntities({ queryOptions: { filter: `PartitionKey eq '${tenant}'` } })) {
    result.push(row);
  }
  return result;
}

function document(row) {
  return row && !row.deleted && row.documentJson ? JSON.parse(row.documentJson) : null;
}

function jobInfo(work, invoice) {
  return {
    id: work.rowKey, number: invoice.jobNumber || work.jobId || invoice.invoiceNumber,
    vehicle: invoice.vehicle || [work.vehicleYear, work.vehicleMake, work.vehicleModel].filter(Boolean).join(" ") || "Vehicle not set",
    vin: invoice.vehicleVin || work.vin || "", invoiceNumber: invoice.invoiceNumber,
    customer: invoice.customerName || work.customerName || ""
  };
}

function publicRequest(request) {
  const { requesterId, invoiceId, denialReadAt, markupPercent, ...rest } = request;
  return rest;
}

function createHandler({ table = getTableClient, authorize = requirePrincipal, isLocal = isLocalDevelopmentRequest } = {}) {
  return async function (context, req) {
    // The simulated supplier must never create billable lines on a hosted deployment.
    if (!isLocal(req)) return respond(context, 404, { error: "Not found." });
    const tenant = resolveTenantId(req, req.body);
    const body = req.body || {};
    try {
      const staffMode = isStaffMode(req);
      const staff = staffMode ? await table(STAFF_TABLE) : null;
      if (staffMode && req.method === "POST" && body.op === "staff-login") {
        const token = await signInStaff(staff, tenant, body);
        respond(context, 200, { ok: true });
        context.res.headers["set-cookie"] = staffCookie(req, token);
        return;
      }
      const signedIn = staffMode ? await resolvePartsStaff(staff, tenant, req) : null;
      if (staffMode && req.method === "POST" && body.op === "staff-logout") {
        if (signedIn) await replaceRevision(staff, signedIn.row, { ...signedIn.row, sessionHash: "", sessionExpiresAt: 0 });
        respond(context, 200, { ok: true });
        context.res.headers["set-cookie"] = staffCookie(req);
        return;
      }
      const actor = staffMode ? signedIn?.actor : await authorize(context, req, { allowSwa: false });
      if (staffMode && !actor) fail(401, "Sign in to Parts Requests.");
      if (!actor) return;
      if (req.method === "GET" && req.query?.scope === "catalog") {
        return respond(context, 200, { catalog, source: "simulated" });
      }
      // Local UI sessions share an ID per role; their email distinguishes staff.
      const ownerId = actor.source === "dev" && ["dev-admin", "dev-user"].includes(actor.userId)
        ? actor.email : actor.userId || actor.email;
      const role = roleFor(actor);
      const settings = await table(RULES_TABLE);
      const settingsRow = await find(settings, tenant, RULES_KEY);
      const rules = rulesFrom(settingsRow);
      const reviewable = request => canReview(role, request, rules.foremanLimit);
      const permittedJob = job => !staffMode || role === "tech" && actor.assignedJobs.includes(job.rowKey);

      const adminScope = req.method === "GET" && req.query?.scope === "setup";
      const adminOperation = req.method === "POST" && ["save-rules", "save-staff"].includes(body.op);
      if (adminScope || adminOperation) {
        if (staffMode || !actor.userRoles.includes("admin")) fail(403, "Shop admin access is required.");
        if (body.op === "save-rules" && adminOperation) {
          const updated = validateRules(body);
          const valueJson = JSON.stringify(updated);
          if (settingsRow) await replaceRevision(settings, settingsRow, { ...settingsRow, valueJson });
          else await settings.createEntity({ partitionKey: tenant, rowKey: RULES_KEY, valueJson, revision: randomUUID() });
          return respond(context, 200, updated);
        }
        const [documents, work, staffTable] = await Promise.all([table(DOCUMENTS), table(WORKITEMS), table(STAFF_TABLE)]);
        const [documentsRows, workRows] = await Promise.all([rows(documents, tenant), rows(work, tenant)]);
        const byId = new Map(documentsRows.map(row => [row.rowKey, document(row)]));
        const jobs = workRows.filter(job => activeJob(job, byId.get(job.invoiceId))).map(job => jobInfo(job, byId.get(job.invoiceId)));
        if (adminOperation) return respond(context, 200, await savePartsStaff(staffTable, tenant, body, new Set(jobs.map(job => job.id))));
        return respond(context, 200, { rules, jobs, staff: (await rows(staffTable, tenant)).map(staffProfile) });
      }
      const requests = await table(REQUESTS);

      if (req.method === "GET" && req.query?.scope === "alerts") {
        const stored = (await rows(requests, tenant)).map(row => JSON.parse(row.requestJson));
        const urgency = ["Now", "Today", "This week"];
        return respond(context, 200, {
          approvals: stored.filter(request => request.status === "Waiting" && reviewable(request))
            .sort((a, b) => urgency.indexOf(a.urgency) - urgency.indexOf(b.urgency) || a.createdAt.localeCompare(b.createdAt))
            .map(publicRequest),
          denials: stored.filter(request => request.requesterId === ownerId && request.status === "Denied" && !request.denialReadAt)
            .sort((a, b) => String(b.decidedAt || "").localeCompare(String(a.decidedAt || "")))
            .map(publicRequest)
        });
      }

      const [documents, workitems] = await Promise.all([table(DOCUMENTS), table(WORKITEMS)]);

      if (req.method === "GET") {
        const [stored, invoices, jobs, purchaseOrders] = await Promise.all([
          rows(requests, tenant), rows(documents, tenant), rows(workitems, tenant),
          rows(await table("purchaseorders"), tenant)
        ]);
        const byId = new Map(invoices.map(row => [row.rowKey, document(row)]));
        const ordersById = new Map(purchaseOrders.filter(order => order.simulated).map(order => [order.rowKey, order]));
        const visible = stored.map(row => JSON.parse(row.requestJson)).filter(request => canSee(role, ownerId, request, rules.foremanLimit));
        const mine = visible.filter(request => request.requesterId === ownerId).map(request => request.id);
        return respond(context, 200, {
          role, catalog, mine, foremanLimit: rules.foremanLimit, ...(staffMode ? { staffName: actor.displayName } : {}),
          jobs: jobs.filter(job => permittedJob(job) && activeJob(job, byId.get(job.invoiceId))).map(job => jobInfo(job, byId.get(job.invoiceId))),
          requests: visible.map(request => ({
            ...publicRequest(request), ...purchaseOrderSummary(request, ordersById.get(purchaseOrderId(request)))
          })).sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
          invoices: staffMode ? [] : [...new Set(visible.filter(item => item.invoiceSynced && reviewable(item)).map(item => item.invoiceId))]
            .flatMap(id => {
              const invoice = byId.get(id);
              if (!invoice) return [];
              const request = visible.find(item => item.invoiceId === id);
              const paid = cents(invoice.paidAmount);
              const total = cents(invoice.total);
              return [{ job: request.job, invoice: {
                total, paid, due: Math.max(0, total - paid),
                lines: visible.filter(item => item.invoiceId === id && item.invoiceSynced && reviewable(item))
                  .flatMap(item => item.lines.flatMap((line, index) => {
                    const saved = invoice.lineItems?.find(entry => entry.id === `parts-request-${item.id}-${index}`);
                    return saved ? [{ ...line, requestId: item.id, customerTotal: cents(saved.lineTotal) }] : [];
                  }))
              } }];
            })
        });
      }

      if (req.method !== "POST") return respond(context, 405, { error: "Method not allowed." });
      if (typeof body.id !== "string" || !UUID.test(body.id)) fail(400, "A valid request ID is required.");
      const current = await find(requests, tenant, body.id);
      const request = current && JSON.parse(current.requestJson);
      const now = new Date().toISOString();

      if (body.op === "create") {
        if (staffMode && role !== "tech") fail(403, "Technician access is required to request parts.");
        if (request) {
          if (request.requesterId !== ownerId) fail(409, "Request ID is already in use.");
          return respond(context, 200, publicRequest(request));
        }
        if (typeof body.jobId !== "string" || !KEY.test(body.jobId)) fail(400, "Select an active job.");
        const work = await find(workitems, tenant, body.jobId);
        if (staffMode && (!work || !permittedJob(work))) fail(404, "This job is not assigned to you.");
        const invoice = document(await find(documents, tenant, work?.invoiceId));
        if (!activeJob(work, invoice)) fail(409, "This job no longer has an active linked invoice.");
        if (!["Now", "Today", "This week"].includes(body.urgency)) fail(400, "Select an urgency.");
        const created = {
          id: body.id, jobId: body.jobId, job: jobInfo(work, invoice), invoiceId: invoice.id,
          requesterId: ownerId, requester: actor.displayName || actor.email,
          lines: validateLines(body.lines), urgency: body.urgency, note: String(body.note || "").trim().slice(0, 500),
          status: "Waiting", createdAt: now
        };
        await requests.createEntity({ partitionKey: tenant, rowKey: created.id, revision: randomUUID(), requestJson: JSON.stringify(created) });
        return respond(context, 201, publicRequest(created));
      }

      if (body.op === "acknowledge-denial") {
        if (!request || request.requesterId !== ownerId || request.status !== "Denied") fail(404, "Request not found.");
        if (!request.denialReadAt) {
          await replaceRevision(requests, current, { requestJson: JSON.stringify({ ...request, denialReadAt: now }) });
        }
        return respond(context, 200, { ok: true });
      }

      if (!request || !canSee(role, ownerId, request, rules.foremanLimit)) fail(404, "Request not found.");
      if (!reviewable(request)) fail(403, "You are not allowed to approve this request.");
      if (body.op === "review") {
        if (!["approve", "deny"].includes(body.decision)) fail(400, "Select approve or deny.");
        if (request.status !== "Waiting") fail(409, "This request has already been reviewed.");
        const decisionNote = String(body.note || "").trim().slice(0, 500);
        if (body.decision === "deny" && !decisionNote) fail(400, "A denial note is required.");
        const approved = body.decision === "approve";
        if (approved) {
          const work = await find(workitems, tenant, request.jobId);
          const invoice = document(await find(documents, tenant, request.invoiceId));
          if (!activeJob(work, invoice)) fail(409, "This job no longer has an active linked invoice.");
        }
        const decided = {
          ...request, decisionNote, decidedBy: actor.displayName || actor.email, decidedAt: now,
          status: approved ? "Ordered" : "Denied",
          ...(approved ? { orderNumber: `SIM-${request.id.slice(0, 8).toUpperCase()}`, eta: "Simulated delivery", invoiceSynced: false,
            markupPercent: rules.markupPercent } : {})
        };
        const saved = await replaceRevision(requests, current, { requestJson: JSON.stringify(decided) });
        if (!approved) return respond(context, 200, publicRequest(decided));
        const po = await syncPurchaseOrder(decided);
        return respond(context, 200, { ...(await syncInvoice(saved, decided)), ...po });
      }

      if (body.op === "sync-invoice") {
        if (staffMode) fail(403, "An office approver must update the invoice.");
        if (request.status !== "Ordered" || !request.orderNumber) fail(409, "A confirmed order is required.");
        return respond(context, 200, await syncInvoice(current, request));
      }
      if (body.op === "sync-purchase-order") {
        if (staffMode) fail(403, "An office approver must update the purchase order.");
        if (request.status !== "Ordered" || !request.orderNumber) fail(409, "A confirmed order is required.");
        return respond(context, 200, { ...publicRequest(request), ...(await syncPurchaseOrder(request)) });
      }
      fail(400, "Unknown request operation.");

      async function syncPurchaseOrder(ordered) {
        try {
          const orders = await table("purchaseorders");
          const existing = await find(orders, tenant, purchaseOrderId(ordered));
          if (existing) {
            if (!existing.simulated || existing.sourceRequestId !== ordered.id) fail(409, "The purchase order ID is already in use.");
            return purchaseOrderSummary(ordered, existing);
          }
          const [work, invoiceRow, needs] = await Promise.all([
            find(workitems, tenant, ordered.jobId), find(documents, tenant, ordered.invoiceId), table("inventoryneeds")
          ]);
          const invoice = document(invoiceRow);
          if (!activeJob(work, invoice)) fail(409, "The linked job or invoice is no longer active.");
          const order = await ensureSimulatedPurchaseOrder(orders, needs, tenant, ordered, work, invoice);
          return purchaseOrderSummary(ordered, order);
        } catch (error) {
          context.log?.warn?.("Local simulated purchase order could not be linked.");
          return { purchaseOrderError: error.statusCode === 409 ? error.message : "Purchase order setup could not be confirmed." };
        }
      }

      async function syncInvoice(row, ordered) {
        if (ordered.invoiceSynced) return publicRequest(ordered);
        try {
          const [work, invoiceRow, settings, paymentTable] = await Promise.all([
            find(workitems, tenant, ordered.jobId), find(documents, tenant, ordered.invoiceId),
            table("appsettings"), table("invoiceresponses")
          ]);
          const invoice = document(invoiceRow);
          const alreadyApplied = invoice?.timeline?.some(item => item.id === `parts-request-${ordered.id}`);
          if (!alreadyApplied) {
            if (!activeJob(work, invoice)) fail(409, "The linked job or invoice is no longer active.");
            const [tax, payment] = await Promise.all([
              find(settings, tenant, "business.tax.rate"), find(paymentTable, tenant, ordered.invoiceId)
            ]);
            const rawRate = Number(JSON.parse(tax?.valueJson || "0"));
            const taxRate = Number.isFinite(rawRate) ? Math.max(0, Math.min(100, rawRate)) : 0;
            const recordedPaid = Number(payment?.paidAmount);
            if (Number.isFinite(recordedPaid) && (payment?.paymentRevision || payment?.paidAt && recordedPaid > Number(invoice.paidAmount || 0))) {
              invoice.paidAmount = recordedPaid;
            }
            const patch = invoicePatch(invoice, ordered, taxRate, now);
            const documentJson = JSON.stringify(patch);
            if (Buffer.byteLength(documentJson, "utf16le") > 64000) fail(409, "Invoice storage limit reached.");
            await replaceRevision(documents, invoiceRow, {
              documentJson, deleted: false, changedAt: now, changedBy: actor.email || ownerId
            });
          }
          const synced = { ...ordered, invoiceSynced: true };
          await replaceRevision(requests, row, { requestJson: JSON.stringify(synced) });
          return publicRequest(synced);
        } catch (error) {
          context.log?.warn?.("Simulated order is saved; parts request invoice sync needs a retry.");
          return { ...publicRequest(ordered), invoiceSynced: false,
            syncError: error.statusCode === 409 ? error.message : "Invoice update could not be confirmed." };
        }
      }
    } catch (error) {
      let status = [400, 401, 403, 404, 409, 412, 429].includes(error.statusCode) ? error.statusCode : 503;
      if (status === 412) status = 409;
      if (status === 503) context.log?.error?.("Local parts requests operation failed.");
      respond(context, status, { error: status === 503 ? "Parts requests are temporarily unavailable." :
        error.statusCode === 412 ? "This record changed. Refresh and try again." : error.message });
    }
  };
}

module.exports = createHandler();
module.exports.createHandler = createHandler;
