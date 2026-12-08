const { randomUUID } = require("node:crypto");
const { fail, replaceRevision } = require("./parts-request-workflow");

const TABLE = "jobportalpartrequests";
const KEY = /^[0-9a-f-]{36}$/i;
const URGENCY = ["Now", "Today", "This week"];
const text = value => typeof value === "string" ? value.trim() : "";
const owner = actor => text(actor.email).toLowerCase() || text(actor.userId);
const publicRequest = ({ requesterId, denialReadAt, ...request }) => request;

async function requests(table, tenant, jobId) {
  const client = await table(TABLE);
  const field = jobId ? ` and jobId eq '${jobId}'` : "";
  const result = [];
  for await (const row of client.listEntities({ queryOptions: { filter: `PartitionKey eq '${tenant}'${field}` } })) {
    if (row.partitionKey !== tenant || (jobId && row.jobId !== jobId)) continue;
    result.push(JSON.parse(row.requestJson));
  }
  return result.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

async function jobPartRequests(table, tenant, jobId, actor, admin) {
  return (await requests(table, tenant, jobId)).filter(request => (jobId && admin) || request.requesterId === owner(actor)).map(publicRequest);
}

async function requestAlerts(table, tenant, actor, admin) {
  const stored = await requests(table, tenant);
  return {
    approvals: admin ? stored.filter(request => request.status === "Waiting")
      .sort((a, b) => URGENCY.indexOf(a.urgency) - URGENCY.indexOf(b.urgency) || a.createdAt.localeCompare(b.createdAt))
      .map(publicRequest) : [],
    denials: stored.filter(request => request.requesterId === owner(actor) && request.status === "Denied" && !request.denialReadAt).map(publicRequest)
  };
}

async function find(client, tenant, id) {
  try { return await client.getEntity(tenant, id); }
  catch (error) { if (error.statusCode === 404) return null; throw error; }
}

async function createPartRequest(table, tenant, actor, job, input) {
  if (typeof input.id !== "string" || !KEY.test(input.id)) fail(400, "A valid request ID is required.");
  if (!Array.isArray(input.lines) || !input.lines.length || input.lines.length > 10 || !URGENCY.includes(input.urgency)) {
    fail(400, "Enter between one and ten parts and choose an urgency.");
  }
  const lines = input.lines.map(line => {
    const name = text(line?.description);
    const sku = text(line?.sku);
    const quantity = line?.quantity;
    if (!name || name.length > 160 || sku.length > 64 || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 999) {
      fail(400, "Each part needs a description and a quantity from 1 to 999.");
    }
    return { part: { name, sku, brand: "", stock: 0, unitCost: 0 }, quantity };
  });
  const client = await table(TABLE);
  const readExisting = async () => {
    const row = await find(client, tenant, input.id);
    if (!row) return null;
    const stored = JSON.parse(row.requestJson);
    if (stored.requesterId !== owner(actor) || stored.jobId !== job.id) fail(409, "The request ID is already in use.");
    return publicRequest(stored);
  };
  const existing = await readExisting();
  if (existing) return existing;
  const request = { id: input.id, jobId: job.id, job, requester: actor.displayName || actor.email,
    requesterId: owner(actor), manual: true, lines, urgency: input.urgency, note: text(input.note).slice(0, 500),
    status: "Waiting", createdAt: new Date().toISOString() };
  try {
    await client.createEntity({ partitionKey: tenant, rowKey: request.id, revision: randomUUID(),
      jobId: job.id, requestJson: JSON.stringify(request) });
  } catch (error) {
    if (error.statusCode !== 409) throw error;
    const duplicate = await readExisting();
    if (duplicate) return duplicate;
    throw error;
  }
  return publicRequest(request);
}

async function updatePartRequest(table, tenant, actor, admin, input) {
  const acknowledging = input.op === "ack-part-request-denial";
  if (!acknowledging && !admin) fail(403, "Office approval is required.");
  if (typeof input.id !== "string" || !KEY.test(input.id)) fail(400, "A valid request ID is required.");
  const client = await table(TABLE);
  const row = await find(client, tenant, input.id);
  const request = row && JSON.parse(row.requestJson);
  if (!request || (acknowledging && (request.requesterId !== owner(actor) || request.status !== "Denied"))) fail(404, "Request not found.");
  const now = new Date().toISOString();
  if (acknowledging) {
    if (!request.denialReadAt) await replaceRevision(client, row, {
      jobId: row.jobId, requestJson: JSON.stringify({ ...request, denialReadAt: now })
    });
    return { ok: true };
  }
  if (request.status !== "Waiting") fail(409, "This request has already been reviewed.");
  if (!["approve", "deny"].includes(input.decision)) fail(400, "Choose approve or deny.");
  const note = text(input.note).slice(0, 500);
  if (input.decision === "deny" && !note) fail(400, "Enter a reason for the denial.");
  const updated = { ...request, status: input.decision === "approve" ? "Approved" : "Denied",
    decidedAt: now, decidedBy: actor.displayName || actor.email, decisionNote: note };
  await replaceRevision(client, row, { jobId: row.jobId, requestJson: JSON.stringify(updated) });
  return publicRequest(updated);
}

module.exports = { jobPartRequests, requestAlerts, createPartRequest, updatePartRequest };
