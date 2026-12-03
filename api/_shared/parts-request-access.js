const { createHash, randomUUID } = require("node:crypto");
const { fail, LIMIT, MARKUP_PERCENT, replaceRevision } = require("./parts-request-workflow");

const RULES_TABLE = "partsrequestrules";
const RULES_KEY = "rules";
const STAFF_TABLE = "partsrequeststaff";
const prefix = "account-";
const emailKey = value => String(value || "").trim().toLowerCase();
const enabled = value => value === true || value === "true" || value === 1 || value === "1";

function array(value) {
  try { const result = JSON.parse(value); return Array.isArray(result) ? result : []; }
  catch { return []; }
}

function workspaceMember(row, tenant) {
  return !!row && ![row.disabled, row.revoked, row.accessRevoked].some(enabled) &&
    ["", "active", "invited"].includes(String(row.status || "").toLowerCase()) &&
    ([row.allLocations, row.isSuperAdmin].some(enabled) || array(row.locationIdsJson).includes(tenant));
}

function workspaceAdmin(row) {
  return enabled(row?.isSuperAdmin) || array(row?.rolesJson).includes("admin");
}

async function readStaff(client, tenant, email) {
  if (!emailKey(email)) return null;
  const rowKey = prefix + createHash("sha256").update(emailKey(email)).digest("hex");
  try { return await client.getEntity(tenant, rowKey); }
  catch (error) { if (error.statusCode !== 404) throw error; return null; }
}

async function listStaff(client, tenant) {
  const result = new Map();
  for await (const row of client.listEntities({ queryOptions: { filter: `PartitionKey eq '${tenant}'` } })) {
    if (row.partitionKey === tenant && row.rowKey?.startsWith(prefix) && row.email) result.set(row.email, row);
  }
  return result;
}

function staffProfile(user, grant) {
  const email = emailKey(user.email || user.rowKey);
  return {
    email, name: String(user.displayName || email), role: grant?.role === "foreman" ? "foreman" : "tech",
    active: grant?.active === true
  };
}

async function saveStaff(client, tenant, email, changes) {
  const emailValue = emailKey(email);
  const saved = await readStaff(client, tenant, emailValue);
  return writeStaff(client, tenant, emailValue, saved, changes);
}

async function writeStaff(client, tenant, emailValue, saved, changes) {
  const row = {
    ...saved, partitionKey: tenant, rowKey: prefix + createHash("sha256").update(emailValue).digest("hex"),
    email: emailValue, role: changes.role ?? saved?.role ?? "tech", active: changes.active ?? saved?.active ?? false
  };
  if (saved) return replaceRevision(client, saved, row);
  const created = { ...row, revision: randomUUID() };
  await client.createEntity(created);
  return created;
}

async function setTechnician(client, tenant, email, checked) {
  const saved = await readStaff(client, tenant, email);
  if (!checked && saved?.role !== "tech") return;
  await writeStaff(client, tenant, emailKey(email), saved, { role: "tech", active: checked });
}

function rulesFrom(row) {
  if (!row) return { foremanLimit: LIMIT, markupPercent: MARKUP_PERCENT };
  return JSON.parse(row.valueJson);
}

function validateRules({ foremanLimit, markupPercent }) {
  if (!Number.isSafeInteger(foremanLimit) || foremanLimit < 0 || foremanLimit > 1_000_000 ||
      typeof markupPercent !== "number" || !Number.isFinite(markupPercent) || markupPercent < 0 || markupPercent > 500 ||
      Number(markupPercent.toFixed(2)) !== markupPercent) fail(400, "Enter a valid approval limit and markup.");
  return { foremanLimit, markupPercent };
}

module.exports = { STAFF_TABLE, RULES_TABLE, RULES_KEY, workspaceMember, workspaceAdmin, readStaff, listStaff, staffProfile, saveStaff,
  setTechnician, rulesFrom, validateRules };
