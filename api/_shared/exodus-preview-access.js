const { createHash, createHmac, randomBytes, timingSafeEqual } = require("node:crypto");
const { asString, getTableClient, readHeader } = require("./auth");

const TABLE = "exoduseditoraccess";
const PARTITION = "preview";
const COOKIE = "__Host-pathflow-exodus-editor";
const TICKET_TTL_MS = 3 * 60 * 1000;
const SESSION_TTL_MS = 2 * 60 * 60 * 1000;
const EDITOR_PATH = "/exodus-editor-preview";
const TOKEN_FIELD = /^[a-f0-9]{64}$/;

function previewAccessConfiguration(mode) {
  if (process.env.EXODUS_EDITOR_PREVIEW_MODE !== mode) return null;
  if (mode === "preview" && process.env.PATHFLOW_ENVIRONMENT !== "staging") return null;
  const key = asString(process.env.EXODUS_EDITOR_PREVIEW_KEY);
  if (!TOKEN_FIELD.test(key)) return null;
  try {
    const target = new URL(asString(process.env.EXODUS_EDITOR_PREVIEW_ORIGIN));
    if (target.protocol !== "https:" || target.href !== target.origin + "/") return null;
    return { origin: target.origin, key: Buffer.from(key, "hex") };
  } catch {
    return null;
  }
}

function signature(config, nonce, expires) {
  return createHmac("sha256", config.key).update(`exodus-editor\n${config.origin}\n${nonce}\n${expires}`).digest("hex");
}

function matchesDigest(actual, expected) {
  return TOKEN_FIELD.test(actual || "") && TOKEN_FIELD.test(expected || "") &&
    timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex"));
}

function launchPreview(config) {
  const nonce = randomBytes(32).toString("hex");
  const expires = Date.now() + TICKET_TTL_MS;
  return `${config.origin}${EDITOR_PATH}#${nonce}.${expires}.${signature(config, nonce, expires)}`;
}

function hash(value) {
  return createHash("sha256").update(value).digest("hex");
}

async function redeemPreview(config, ticket) {
  const match = /^([a-f0-9]{64})\.(\d{13})\.([a-f0-9]{64})$/.exec(ticket);
  if (!match) return null;
  const [, nonce, expires, mac] = match;
  const now = Date.now();
  if (Number(expires) <= now || Number(expires) > now + TICKET_TTL_MS + 30_000 ||
      !matchesDigest(mac, signature(config, nonce, expires))) return null;
  const sessionToken = randomBytes(32).toString("hex");
  const client = await getTableClient(TABLE);
  try {
    await client.createEntity({
      partitionKey: PARTITION, rowKey: nonce, tokenHash: hash(sessionToken),
      expiresAt: new Date(now + SESSION_TTL_MS).toISOString()
    });
  } catch (error) {
    if (error.statusCode === 409) return null;
    throw error;
  }
  return `${COOKIE}=${nonce}.${sessionToken}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_TTL_MS / 1000}`;
}

async function hasPreviewSession(req) {
  const cookies = readHeader(req.headers, "cookie");
  const value = cookies.split(";").map(cookie => cookie.trim()).find(cookie => cookie.startsWith(COOKIE + "="));
  const match = /^([a-f0-9]{64})\.([a-f0-9]{64})$/.exec(value?.slice(COOKIE.length + 1) || "");
  if (!match) return false;
  const client = await getTableClient(TABLE);
  try {
    const session = await client.getEntity(PARTITION, match[1]);
    return Date.parse(session.expiresAt) > Date.now() && matchesDigest(session.tokenHash, hash(match[2]));
  } catch (error) {
    if (error.statusCode === 404) return false;
    throw error;
  }
}

module.exports = { previewAccessConfiguration, launchPreview, redeemPreview, hasPreviewSession };
