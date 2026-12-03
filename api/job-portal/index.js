const { getTableClient, isLocalDevelopmentRequest, requirePrincipal } = require("../_shared/auth");
const { resolveTenantId } = require("../_shared/tenant");
const { STAFF_TABLE, readStaff } = require("../_shared/parts-request-access");
const { listWorkOrders } = require("../_shared/job-portal-jobs");
const { operations, jobDocument, jobInfo, photoEligible, runJobAction } = require("../_shared/job-portal-actions");

function respond(context, status, body) {
  context.res = { status, headers: { "content-type": "application/json", "cache-control": "private, no-store" }, body };
}

async function list(client, tenant) {
  const rows = [];
  for await (const row of client.listEntities({ queryOptions: { filter: `PartitionKey eq '${tenant}'` } })) rows.push(row);
  return rows;
}

module.exports = async function (context, req) {
  const body = req.body || {};
  const tenant = resolveTenantId(req, body);
  const local = isLocalDevelopmentRequest(req);
  try {
    const actor = await requirePrincipal(context, req, { allowSwa: false, allowDev: local });
    if (!actor) return;
    const admin = actor.userRoles.includes("admin");
    const grant = admin ? null : await readStaff(await getTableClient(STAFF_TABLE), tenant, actor.email);
    if (!admin && !(grant?.active === true && grant.role === "tech")) {
      return respond(context, 403, { error: "Ask a workspace admin to enable Technician access for this location." });
    }
    if (req.method === "POST" && !operations.has(body.op)) return respond(context, 400, { error: "Unknown job action." });
    const [documents, workitems] = await Promise.all([getTableClient("servicedocuments"), getTableClient("workitems")]);
    if (req.method === "GET") {
      const [rows, work] = await Promise.all([list(documents, tenant), list(workitems, tenant)]);
      const invoices = new Map(rows.map(row => [row.rowKey, jobDocument(row)]));
      return respond(context, 200, {
        role: admin ? "owner" : "tech", staffName: actor.displayName || actor.email,
        jobs: work.filter(job => photoEligible(job, invoices.get(job.invoiceId))).map(job => jobInfo(job, invoices.get(job.invoiceId))),
        workOrders: await listWorkOrders(getTableClient, tenant, work, invoices, jobInfo)
      });
    }
    if (req.method !== "POST") return respond(context, 405, { error: "Method not allowed." });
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
