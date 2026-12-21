const { getTableClient, isLocalDevelopmentRequest, requirePrincipal } = require("../_shared/auth");
const { resolveTenantId } = require("../_shared/tenant");
const { STAFF_TABLE, readStaff } = require("../_shared/parts-request-access");
const { listWorkOrders, liftSettings, workshopStatus } = require("../_shared/job-portal-jobs");
const { operations, jobDocument, jobInfo, photoEligible, runJobAction } = require("../_shared/job-portal-actions");
const { staffJobPhotos } = require("../_shared/portal-photos");
const { jobPartRequests, requestAlerts, createPartRequest, updatePartRequest } = require("../_shared/job-portal-part-requests");
const { fail } = require("../_shared/parts-request-workflow");

const KEY = /^[A-Za-z0-9._:-]{1,128}$/;

function respond(context, status, body) {
  context.res = { status, headers: { "content-type": "application/json", "cache-control": "private, no-store" }, body };
}

async function list(client, tenant) {
  const rows = [];
  for await (const row of client.listEntities({ queryOptions: { filter: `PartitionKey eq '${tenant}'` } })) rows.push(row);
  return rows;
}

async function find(client, tenant, id) {
  if (!id) return null;
  try { return await client.getEntity(tenant, id); }
  catch (error) { if (error.statusCode !== 404) throw error; return null; }
}

async function openWorkfile(tenant, id, workitems, documents) {
  if (typeof id !== "string" || !KEY.test(id)) fail(400, "Select a job.");
  const work = await find(workitems, tenant, id);
  if (!work) fail(404, "Job not found.");
  const invoice = jobDocument(await find(documents, tenant, work.invoiceId));
  const { calendar } = await liftSettings(getTableClient, tenant);
  const status = workshopStatus(work, invoice, calendar);
  if (!status || (!work.jobId && invoice?.documentType !== "invoice") ||
    (invoice?.customerId && invoice.customerId !== work.customerId)) fail(404, "This job is no longer on the shop floor list.");
  return { work, invoice, status };
}

function lines(doc, type) {
  return (Array.isArray(doc?.lineItems) ? doc.lineItems : []).filter(line => line?.type === type)
    .map(line => ({ description: line.description, sku: type === "part" ? line.code || line.sku || "" : "", quantity: line.quantity }));
}

async function workfile(tenant, actor, admin, work, invoice, status, documents) {
  const labor = lines(invoice, "labor");
  const quoteId = invoice?.sourceQuoteId || (invoice?.id.startsWith("invoice-") ? invoice.id.slice(8) : "");
  const [quote, photos, requests] = await Promise.all([
    !labor.length && quoteId ? find(documents, tenant, quoteId).then(jobDocument) : null,
    staffJobPhotos(tenant, work, invoice),
    jobPartRequests(getTableClient, tenant, work.rowKey, actor, admin)
  ]);
  const estimates = invoice?.customerId && quote?.customerId === invoice.customerId && quote?.documentType === "quote"
    ? lines(quote, "labor") : [];
  return { parts: lines(invoice, "part"), labor, estimates, photos, requests, canRequest: !status.closed };
}

module.exports = async function (context, req) {
  const body = req.body || {};
  const tenant = resolveTenantId(req, body);
  const local = isLocalDevelopmentRequest(req);
  try {
    const actor = await requirePrincipal(context, req, { allowSwa: false, allowDev: local, allowJobPortal: true });
    if (!actor) return;
    const technician = actor.userRoles.includes("technician");
    const admin = !technician && actor.userRoles.includes("admin");
    const grant = admin || technician ? null : await readStaff(await getTableClient(STAFF_TABLE), tenant, actor.email);
    const alerts = req.method === "GET" && req.query?.scope === "part-request-alerts";
    if (!admin && !technician && !(grant?.active === true && grant.role === "tech")) {
      if (alerts) return respond(context, 200, { approvals: [], denials: [] });
      return respond(context, 403, { error: "Ask a workspace admin to enable Technician access for this location." });
    }
    if (alerts) return respond(context, 200, await requestAlerts(getTableClient, tenant, actor, admin));
    if (req.method === "GET" && req.query?.scope === "my-part-requests") {
      return respond(context, 200, await jobPartRequests(getTableClient, tenant, null, actor, admin));
    }
    if (req.method === "POST" && ["review-part-request", "ack-part-request-denial"].includes(body.op)) {
      return respond(context, 200, await updatePartRequest(getTableClient, tenant, actor, admin, body));
    }
    const [documents, workitems] = await Promise.all([getTableClient("servicedocuments"), getTableClient("workitems")]);
    if (req.method === "GET") {
      if (req.query?.jobId) {
        const { work, invoice, status } = await openWorkfile(tenant, req.query.jobId, workitems, documents);
        if (req.query.photoId) {
          const image = await staffJobPhotos(tenant, work, invoice, req.query.photoId);
          if (!image) return respond(context, 404, { error: "This photo is unavailable." });
          context.res = { status: 200, isRaw: true, body: image.bytes, headers: { "content-type": image.type,
            "cache-control": "private, no-store", "x-content-type-options": "nosniff" } };
          return;
        }
        return respond(context, 200, await workfile(tenant, actor, admin, work, invoice, status, documents));
      }
      const [rows, work] = await Promise.all([list(documents, tenant), list(workitems, tenant)]);
      const invoices = new Map(rows.map(row => [row.rowKey, jobDocument(row)]));
      const workOrders = await listWorkOrders(getTableClient, tenant, work, invoices, jobInfo, { inShopOnly: true });
      const activeIds = new Set(workOrders.filter(job => !job.closed).map(job => job.id));
      return respond(context, 200, {
        role: admin ? "owner" : "tech", staffName: actor.displayName || actor.email,
        jobs: work.filter(job => activeIds.has(job.rowKey) && photoEligible(job, invoices.get(job.invoiceId)))
          .map(job => jobInfo(job, invoices.get(job.invoiceId))), workOrders
      });
    }
    if (req.method !== "POST") return respond(context, 405, { error: "Method not allowed." });
    if (body.op === "request-parts") {
      const { work, invoice, status } = await openWorkfile(tenant, body.jobId, workitems, documents);
      if (status.closed) fail(409, "This job is already complete.");
      return respond(context, 201, await createPartRequest(getTableClient, tenant, actor, jobInfo(work, invoice), body));
    }
    if (!operations.has(body.op)) return respond(context, 400, { error: "Unknown job action." });
    const result = await runJobAction({ context, table: getTableClient, tenant, actor, body, local,
      origin: req.headers?.origin, documents, workitems });
    return respond(context, result.status, result.body);
  } catch (error) {
    const code = error.statusCode;
    if (code === 412) return respond(context, 409, { error: "The appointment changed. Refresh and try again." });
    if ([400, 403, 404, 409].includes(code)) return respond(context, code, { error: error.message });
    context.log?.error?.("Job Portal operation failed.");
    return respond(context, 503, { error: "The Job Portal is temporarily unavailable." });
  }
};
