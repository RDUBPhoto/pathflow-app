const { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } = require("node:crypto");
const { promisify } = require("node:util");
const { fail, LIMIT, MARKUP_PERCENT, replaceRevision } = require("./parts-request-workflow");

const derive = promisify(scrypt);
const COOKIE = "pf_parts_staff";
const RULES_TABLE = "partsrequestrules";
const RULES_KEY = "rules";
const STAFF_TABLE = "partsrequeststaff";
const SESSION_SECONDS = 12 * 60 * 60;
const KEY = /^[a-zA-Z0-9._:-]{1,128}$/;
const HEX = /^[0-9a-f]{64}$/;
const PIN = /^\d{6,10}$/;
const LOCK_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS = 5;

function digest(value) { return createHash("sha256").update(value).digest("hex"); }
function staffName(value) { return typeof value === "string" ? value.trim().replace(/\s+/g, " ") : ""; }
function asHeader(req, name) {
  return Object.entries(req.headers || {}).find(([key]) => key.toLowerCase() === name)?.[1] || "";
}
function isStaffMode(req) { return asHeader(req, "x-parts-staff") === "1"; }

function staffCookie(req, value = "") {
  const secure = /^https:/i.test(String(req.url || "")) || asHeader(req, "x-forwarded-proto") === "https";
  return `${COOKIE}=${value}; Path=/api/parts-requests; HttpOnly; SameSite=Strict; Max-Age=${value ? SESSION_SECONDS : 0}${secure ? "; Secure" : ""}`;
}

async function find(client, tenant, id) {
  try { return await client.getEntity(tenant, id); }
  catch (error) { if (error.statusCode !== 404) throw error; return null; }
}

function staffProfile(row) {
  return { id: row.rowKey, name: row.name, role: row.role, active: row.active, jobs: JSON.parse(row.jobIdsJson || "[]") };
}

async function resolvePartsStaff(client, tenant, req) {
  const match = String(asHeader(req, "cookie")).match(/(?:^|;\s*)pf_parts_staff=([a-f0-9]{64})\.([a-f0-9]{64})(?:;|$)/);
  if (!match) return null;
  const row = await find(client, tenant, match[1]);
  if (!row?.active || !["tech", "foreman"].includes(row.role) || !(row.sessionExpiresAt > Date.now()) ||
      !HEX.test(row.sessionHash || "") || !timingSafeEqual(Buffer.from(row.sessionHash, "hex"), Buffer.from(digest(match[2]), "hex"))) return null;
  return { row, actor: { source: "parts-staff", userId: `parts-staff:${row.rowKey}`, displayName: row.name,
    userRoles: row.role === "foreman" ? ["parts-foreman"] : [], assignedJobs: staffProfile(row).jobs } };
}

async function signInStaff(client, tenant, { name, pin }) {
  const label = staffName(name);
  if (!label || label.length > 100 || typeof pin !== "string" || !PIN.test(pin)) fail(401, "Name or PIN is incorrect.");
  const id = digest(label.toLowerCase());
  const row = await find(client, tenant, id);
  const now = Date.now();
  if (row?.active && row.lockedUntil > now) fail(429, "Too many attempts. Try again in 15 minutes.");
  const computed = await derive(pin, row?.salt || "parts-request-unknown-staff", 64);
  if (!row?.active || !row.pinHash || !timingSafeEqual(computed, Buffer.from(row.pinHash, "hex"))) {
    if (row?.active) {
      const failures = row.lockedUntil ? 1 : (row.failures || 0) + 1;
      await replaceRevision(client, row, { ...row, failures, lockedUntil: failures >= MAX_ATTEMPTS ? now + LOCK_MS : 0 });
    }
    fail(401, "Name or PIN is incorrect.");
  }
  const secret = randomBytes(32).toString("hex");
  await replaceRevision(client, row, { ...row, failures: 0, lockedUntil: 0,
    sessionHash: digest(secret), sessionExpiresAt: now + SESSION_SECONDS * 1000 });
  return `${id}.${secret}`;
}

async function savePartsStaff(client, tenant, input, activeJobIds) {
  const { id, pin, role, active, jobs } = input;
  if (!["tech", "foreman"].includes(role) || typeof active !== "boolean" || !Array.isArray(jobs) ||
      jobs.length > 100 || jobs.some(job => typeof job !== "string" || !KEY.test(job) || !activeJobIds.has(job))) {
    fail(400, "Select a staff role and valid active jobs.");
  }
  if (id && (typeof id !== "string" || !HEX.test(id))) fail(400, "Invalid staff account.");
  const saved = id ? await find(client, tenant, id) : null;
  if (id && !saved) fail(404, "Staff account not found.");
  const name = saved?.name || staffName(input.name);
  if (!name || name.length > 100 || ((!saved || pin) && (typeof pin !== "string" || !PIN.test(pin)))) {
    fail(400, "Enter a staff name and a PIN of 6 to 10 digits.");
  }
  const rowKey = saved?.rowKey || digest(name.toLowerCase());
  const salt = pin ? randomBytes(16).toString("hex") : saved.salt;
  const pinHash = pin ? (await derive(pin, salt, 64)).toString("hex") : saved.pinHash;
  const revoke = !active || !!pin || role !== saved?.role;
  const row = { ...saved, partitionKey: tenant, rowKey, name, role, active, salt, pinHash,
    jobIdsJson: JSON.stringify(role === "tech" ? Array.from(new Set(jobs)) : []),
    ...(revoke ? { sessionHash: "", sessionExpiresAt: 0, failures: 0, lockedUntil: 0 } : {}) };
  if (saved) await replaceRevision(client, saved, row);
  else {
    try { await client.createEntity({ ...row, revision: randomUUID() }); }
    catch (error) { if (error.statusCode !== 409) throw error; fail(409, "A staff account with that name already exists."); }
  }
  return staffProfile(row);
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

module.exports = { STAFF_TABLE, RULES_TABLE, RULES_KEY, isStaffMode, staffCookie, resolvePartsStaff, signInStaff, savePartsStaff,
  staffProfile, rulesFrom, validateRules };
