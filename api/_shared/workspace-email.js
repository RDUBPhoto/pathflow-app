const { asString, getTableClient } = require("./auth");
const { senderDomainConfig } = require("./email-sender-domain");
const { isExodusWorkspace } = require("./tenant");

const SENDER_ROW = "__sender__";
const EMAIL_TEMPLATE_TABLE = "emailtemplates";

function platformSender() {
  const fromEmail = asString(process.env.EMAIL_FROM || process.env.FROM_EMAIL);
  return { fromEmail, fromName: "", replyTo: "", source: fromEmail ? "environment" : "none" };
}

function address(value, domain) {
  const raw = asString(value);
  const email = asString(raw.match(/<([^>]+)>/)?.[1] || raw).toLowerCase();
  if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)) return "";
  return !domain || email.endsWith("@" + domain) ? email : "";
}

async function getSenderConfig(templateClient, tenantId) {
  const exodus = isExodusWorkspace(tenantId);
  const config = senderDomainConfig(tenantId);
  const domain = exodus ? "exodus4x4.com" : "";
  let row;
  try {
    const client = templateClient || await getTableClient(EMAIL_TEMPLATE_TABLE);
    row = await client.getEntity(tenantId, SENDER_ROW);
  } catch {
    // A missing or unavailable sender row must never expose the platform sender to Exodus.
  }
  const fromEmail = address(row?.fromEmail, domain);
  if (fromEmail) {
    return {
      fromEmail, fromName: asString(row.fromName), replyTo: address(row.replyTo, domain), source: "tenant"
    };
  }
  if (!exodus) return platformSender();
  const fallback = config?.domain === domain ? address(config.fallbackFrom, domain) : "";
  if (!fallback) return { fromEmail: "", fromName: "", replyTo: "", source: "none" };
  return { fromEmail: fallback, fromName: "Exodus 4x4", replyTo: fallback, source: "workspace-fallback" };
}

// Authentication mail must never enter the customer messages table (it contains one-time links).
async function getAccountSender(tenantId) {
  if (!isExodusWorkspace(tenantId)) return platformSender();
  const sender = await getSenderConfig(null, tenantId);
  return { ...sender, fromName: "Exodus 4x4" };
}

module.exports = { getSenderConfig, getAccountSender, SENDER_ROW, EMAIL_TEMPLATE_TABLE };
