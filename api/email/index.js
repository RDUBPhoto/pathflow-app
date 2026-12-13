const { scopedTenantPartition } = require("../_shared/notification-partition");
const { TableClient } = require("../_shared/table-client");
const { BlobServiceClient } = require("@azure/storage-blob");
const { EmailClient } = require("@azure/communication-email");
const { randomUUID } = require("crypto");
const { resolveTenantId, sanitizeTenantId } = require("../_shared/tenant");
const { requirePrincipal } = require("../_shared/auth");
const { senderDomainConfig, readSenderDomain } = require("../_shared/email-sender-domain");
const { appointmentCalendarFile, isBlockedAppointment, schedulePartition } = require("../_shared/appointment-calendar");
const { makeShopCalendar, readShopHours } = require("../_shared/shop-hours");

const EMAIL_TABLE = "emailmessages";
const EMAIL_TEMPLATE_TABLE = "emailtemplates";
const CUSTOMERS_TABLE = "customers";
const LANES_TABLE = "lanes";
const WORKITEMS_TABLE = "workitems";
const NOTIFICATIONS_TABLE = "notifications";
const USERS_TABLE = "useraccess";
const TENANTS_TABLE = "tenants";
const APP_SETTINGS_TABLE = "appsettings";
const BRANDING_CONTAINER = "branding";
const USERS_PARTITION = "v1";
const SIGNATURE_ROW = "__signature__";
const SENDER_ROW = "__sender__";
const EMAIL_FOOTER_TERMS_KEY = "email.footer.terms.html";
const LEGACY_QUOTE_TERMS_KEY = "quote.terms.html";
const ORDERS_INBOX_EMAIL_KEY = "orders.inbox.email";
const FOOTER_TERMS_MARKER = 'data-pathflow-footer-terms="1"';
const AUTO_CREATED_CREATOR = "Auto-Created Lead";

function asString(value) {
  return value == null ? "" : String(value).trim();
}

function asBool(value) {
  return value === true || value === "true" || value === 1 || value === "1";
}

function asObject(value) {
  if (value && typeof value === "object") return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === "object") return parsed;
    } catch (_) {}
  }
  return {};
}

function readHeader(req, key) {
  const headers = req && req.headers ? req.headers : {};
  const target = asString(key).toLowerCase();
  if (!target) return "";

  if (typeof headers.get === "function") {
    return asString(headers.get(target) || headers.get(key));
  }

  const entries = Object.entries(headers || {});
  for (const [name, value] of entries) {
    if (asString(name).toLowerCase() !== target) continue;
    if (Array.isArray(value)) return asString(value[0]);
    return asString(value);
  }
  return "";
}

function parseUrlEncodedBody(rawBody) {
  const out = {};
  const params = new URLSearchParams(asString(rawBody));
  for (const [key, value] of params.entries()) {
    out[key] = value;
  }
  return out;
}

function parseMultipartBody(rawBody, contentType) {
  const match = asString(contentType).match(/boundary="?([^";]+)"?/i);
  if (!match) return {};
  const boundary = `--${match[1]}`;
  const source = String(rawBody || "");
  const sections = source.split(boundary);
  const out = {};

  for (const sectionRaw of sections) {
    let section = sectionRaw.replace(/^\r?\n/, "");
    if (!section || section === "--" || section === "--\r\n") continue;
    section = section.replace(/\r?\n--$/, "").trimEnd();
    if (!section) continue;

    const headerBreak = section.indexOf("\r\n\r\n");
    const altHeaderBreak = section.indexOf("\n\n");
    const splitIndex = headerBreak >= 0 ? headerBreak : altHeaderBreak;
    if (splitIndex < 0) continue;

    const headerText = section.slice(0, splitIndex);
    const valueOffset = headerBreak >= 0 ? 4 : 2;
    const rawValue = section.slice(splitIndex + valueOffset).replace(/\r?\n$/, "");
    const headers = headerText.split(/\r?\n/);
    const dispositionLine = headers.find(line => /^content-disposition:/i.test(line));
    if (!dispositionLine) continue;

    const nameMatch = dispositionLine.match(/name="([^"]+)"/i);
    if (!nameMatch || !nameMatch[1]) continue;
    if (/filename="[^"]*"/i.test(dispositionLine)) continue;
    out[nameMatch[1]] = rawValue;
  }

  return out;
}

function parseRequestBody(req) {
  const body = req && req.body;
  if (body && typeof body === "object" && !Buffer.isBuffer(body)) {
    return body;
  }

  const rawValue = req && req.rawBody != null ? req.rawBody : body;
  const rawBody = Buffer.isBuffer(rawValue) ? rawValue.toString("utf8") : String(rawValue || "");
  if (!rawBody) return {};

  const contentType = readHeader(req, "content-type").toLowerCase();
  if (contentType.includes("application/json")) {
    return asObject(rawBody);
  }
  if (contentType.includes("application/x-www-form-urlencoded")) {
    return parseUrlEncodedBody(rawBody);
  }
  if (contentType.includes("multipart/form-data")) {
    const parsedMultipart = parseMultipartBody(rawBody, contentType);
    if (Object.keys(parsedMultipart).length) return parsedMultipart;
  }

  const parsedJson = asObject(rawBody);
  if (Object.keys(parsedJson).length) return parsedJson;
  return {};
}

function json(status, body) {
  return {
    status,
    headers: { "content-type": "application/json" },
    body
  };
}

function readQueryParam(req, key) {
  if (req.query && req.query[key] != null) return asString(req.query[key]);
  const rawUrl = asString(req.url);
  if (!rawUrl || rawUrl.indexOf("?") < 0) return "";
  try {
    const parsed = new URL(rawUrl, "http://localhost");
    return asString(parsed.searchParams.get(key));
  } catch {
    return "";
  }
}

function normalizeEmail(value) {
  const raw = asString(value);
  if (!raw) return "";
  const inBrackets = raw.match(/<([^>]+)>/);
  const candidate = asString(inBrackets && inBrackets[1] ? inBrackets[1] : raw);
  const at = candidate.indexOf("@");
  if (at < 1) return "";
  return candidate.toLowerCase();
}

function isEmailAddress(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(asString(value));
}

function escapeHtml(value) {
  return asString(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function parseSettingValue(valueJson) {
  const raw = asString(valueJson);
  if (!raw) return "";
  try {
    const parsed = JSON.parse(raw);
    return asString(parsed);
  } catch {
    return raw;
  }
}

function looksLikeHtml(value) {
  return /<[^>]+>/.test(asString(value));
}

function stripHtml(value) {
  return asString(value)
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function splitDisplayName(rawName, fallbackEmail) {
  const clean = asString(rawName)
    .replace(/^"+|"+$/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\([^)]*\)/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  let candidate = clean;
  if (!candidate) {
    const local = asString(fallbackEmail).split("@")[0] || "";
    candidate = local
      .replace(/[._-]+/g, " ")
      .replace(/\d+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  if (!candidate) {
    return { firstName: "New", lastName: "Lead", fullName: "New Lead" };
  }

  const parts = candidate
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 4)
    .map(part => {
      const lower = part.toLowerCase();
      return lower.charAt(0).toUpperCase() + lower.slice(1);
    });

  const firstName = parts[0] || "New";
  const lastName = parts.length > 1 ? parts.slice(1).join(" ") : "Lead";
  return {
    firstName,
    lastName,
    fullName: `${firstName} ${lastName}`.trim()
  };
}

function getEmailMode() {
  const mode = asString(process.env.EMAIL_MODE).toLowerCase();
  if (mode === "mock") return "mock";
  if (mode === "azure") return "azure";
  return "sendgrid";
}

function getAzureEmailConnectionString() {
  return asString(process.env.ACS_EMAIL_CONNECTION_STRING || process.env.COMMUNICATION_SERVICES_CONNECTION_STRING);
}

function getDefaultSender() {
  const fromEmail = asString(process.env.EMAIL_FROM || process.env.FROM_EMAIL);
  return {
    fromEmail,
    fromName: "",
    replyTo: "",
    source: fromEmail ? "environment" : "none"
  };
}

async function getSenderConfig(templateClient, tenantId) {
  const fallback = getDefaultSender();
  let row = null;
  try {
    row = await templateClient.getEntity(tenantId, SENDER_ROW);
  } catch (_) {
    row = null;
  }

  const fromEmail = normalizeEmail(row && row.fromEmail);
  const fromName = asString(row && row.fromName);
  const replyTo = normalizeEmail(row && row.replyTo);
  if (fromEmail) {
    return {
      fromEmail,
      fromName,
      replyTo,
      source: "tenant"
    };
  }
  return fallback;
}

async function setSenderConfig(templateClient, tenantId, payload) {
  const fromEmail = normalizeEmail(payload && payload.fromEmail);
  const fromName = asString(payload && payload.fromName);
  const replyTo = normalizeEmail(payload && payload.replyTo);
  if (!isEmailAddress(fromEmail)) {
    throw new Error("fromEmail must be a valid email address.");
  }
  if (replyTo && !isEmailAddress(replyTo)) {
    throw new Error("replyTo must be a valid email address.");
  }

  await templateClient.upsertEntity(
    {
      partitionKey: tenantId,
      rowKey: SENDER_ROW,
      fromEmail,
      fromName,
      replyTo,
      updatedAt: new Date().toISOString()
    },
    "Merge"
  );
}

async function clearSenderConfig(templateClient, tenantId) {
  try {
    await templateClient.deleteEntity(tenantId, SENDER_ROW);
  } catch (_) {}
}

function requireSenderAdmin(context, principal) {
  if (principal.userRoles?.some(role => role === "admin" || role === "superadmin")) return true;
  context.res = json(403, { error: "Admin access is required to manage the email sender." });
  return false;
}

function getConfigStatus(sender) {
  const mode = getEmailMode();
  const hasApiKey = !!asString(process.env.SENDGRID_API_KEY);
  const hasAzureConnection = !!getAzureEmailConnectionString();
  const fromEmail = asString(sender.fromEmail);
  const hasFromEmail = !!fromEmail;
  const readyForLive = mode === "sendgrid"
    ? hasApiKey && hasFromEmail
    : mode === "azure"
      ? hasAzureConnection && hasFromEmail
      : false;
  return {
    mode,
    provider: mode === "sendgrid" ? "sendgrid" : (mode === "azure" ? "azure" : "mock"),
    configured: {
      apiKey: hasApiKey,
      azureConnectionString: hasAzureConnection,
      fromEmail: hasFromEmail
    },
    fromEmail: fromEmail || null,
    fromName: asString(sender.fromName) || null,
    replyTo: asString(sender.replyTo) || null,
    senderSource: sender.source,
    readyForLive
  };
}

function sortByCreatedDesc(a, b) {
  const ta = Date.parse(asString(a.createdAt));
  const tb = Date.parse(asString(b.createdAt));
  if (Number.isFinite(ta) && Number.isFinite(tb)) return tb - ta;
  if (Number.isFinite(tb)) return 1;
  if (Number.isFinite(ta)) return -1;
  return String(b.id || "").localeCompare(String(a.id || ""));
}

function sortByCreatedAsc(a, b) {
  return sortByCreatedDesc(b, a);
}

function toEmailMessage(entity) {
  return {
    id: asString(entity.rowKey),
    customerId: asString(entity.customerId) || null,
    customerName: asString(entity.customerName) || null,
    direction: asString(entity.direction) === "inbound" ? "inbound" : "outbound",
    from: asString(entity.fromEmail) || null,
    to: asString(entity.toEmail) || null,
    subject: asString(entity.subject),
    message: asString(entity.message),
    html: asString(entity.html) || null,
    createdAt: asString(entity.createdAt) || new Date().toISOString(),
    read: asBool(entity.read),
    readAt: asString(entity.readAt) || null,
    simulated: asBool(entity.simulated),
    provider: asString(entity.provider) || null,
    providerMessageId: asString(entity.providerMessageId) || null
  };
}

function toThreadSummaries(messages) {
  const map = new Map();
  for (const item of messages) {
    const key = asString(item.customerId) || asString(item.from) || asString(item.to) || asString(item.id);
    if (!key) continue;

    const ts = Date.parse(asString(item.createdAt));
    const unread = item.direction === "inbound" && !item.read ? 1 : 0;
    const existing = map.get(key);
    if (!existing) {
      map.set(key, {
        key,
        customerId: item.customerId || null,
        customerName: item.customerName || null,
        customerEmail: item.direction === "inbound" ? (item.from || null) : (item.to || null),
        latestSubject: item.subject || "",
        latestMessage: item.message || "",
        latestAt: item.createdAt || new Date().toISOString(),
        latestDirection: item.direction,
        unread,
        _latestTs: Number.isFinite(ts) ? ts : 0
      });
      continue;
    }

    existing.unread += unread;
    if (Number.isFinite(ts) && ts >= existing._latestTs) {
      existing._latestTs = ts;
      existing.latestSubject = item.subject || "";
      existing.latestMessage = item.message || "";
      existing.latestAt = item.createdAt || existing.latestAt;
      existing.latestDirection = item.direction;
      existing.customerEmail = item.direction === "inbound" ? (item.from || null) : (item.to || null);
      if (item.customerId) existing.customerId = item.customerId;
      if (item.customerName) existing.customerName = item.customerName;
    }
  }

  return Array.from(map.values())
    .sort((a, b) => b._latestTs - a._latestTs)
    .map(item => ({
      key: item.key,
      customerId: item.customerId,
      customerName: item.customerName,
      customerEmail: item.customerEmail,
      latestSubject: item.latestSubject,
      latestMessage: item.latestMessage,
      latestAt: item.latestAt,
      latestDirection: item.latestDirection,
      unread: item.unread
    }));
}

function escapedFilterValue(value) {
  return asString(value).replace(/'/g, "''");
}

async function getTableClient(tableName) {
  const conn = asString(process.env.STORAGE_CONNECTION_STRING);
  if (!conn) throw new Error("Missing STORAGE_CONNECTION_STRING");
  const client = TableClient.fromConnectionString(conn, tableName);
  try {
    await client.createTable();
  } catch (_) {}
  return client;
}

async function getAppSettingValue(settingsClient, tenantId, key) {
  try {
    const entity = await settingsClient.getEntity(asString(tenantId), asString(key));
    return parseSettingValue(entity && entity.valueJson);
  } catch (_) {
    return "";
  }
}

function businessSenderName(value) {
  return typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim() : "";
}

async function getOutboundSender(templateClient, settingsClient, tenantId) {
  const [sender, profile] = await Promise.all([
    getSenderConfig(templateClient, tenantId),
    settingsClient.getEntity(tenantId, "business.profile").then(row => asObject(row.valueJson)).catch(() => ({}))
  ]);
  let fromName = businessSenderName(profile.companyName);
  if (!fromName) {
    try {
      const tenant = await (await getTableClient(TENANTS_TABLE)).getEntity("v1", tenantId);
      fromName = businessSenderName(tenant.name);
    } catch (_) {
      // Missing workspace branding should not stop email delivery.
    }
  }
  return { ...sender, fromName: fromName || "Service Team" };
}

async function getEmailFooterTerms(settingsClient, tenantId) {
  const primary = await getAppSettingValue(settingsClient, tenantId, EMAIL_FOOTER_TERMS_KEY);
  if (primary) return primary;
  const legacy = await getAppSettingValue(settingsClient, tenantId, LEGACY_QUOTE_TERMS_KEY);
  return legacy;
}

function appendGlobalFooter(message, html, footerTerms) {
  const termsRaw = asString(footerTerms);
  if (!termsRaw) {
    return {
      message: asString(message),
      html: asString(html)
    };
  }

  const existingHtml = asString(html);
  if (existingHtml.includes(FOOTER_TERMS_MARKER)) {
    // Already composed upstream (quote/invoice preview body contains footer terms).
    return {
      message: asString(message),
      html: existingHtml
    };
  }

  const termsHtml = looksLikeHtml(termsRaw)
    ? termsRaw
    : escapeHtml(termsRaw).replace(/\n/g, "<br/>");
  const termsText = looksLikeHtml(termsRaw) ? stripHtml(termsRaw) : termsRaw;

  const nextMessage = [asString(message), "", "Terms:", termsText]
    .filter(section => section !== "")
    .join("\n");

  let nextHtml = existingHtml;
  if (nextHtml) {
    nextHtml = `${nextHtml}<hr style="margin-top:20px;border:none;border-top:1px solid #d5d9e2;" /><div style="margin-top:12px;"><strong>Terms:</strong><br/>${termsHtml}</div>`;
  } else {
    nextHtml = `<div style="font-family:Arial,Helvetica,sans-serif;line-height:1.5;"><p>${escapeHtml(asString(message)).replace(/\n/g, "<br/>")}</p><hr style="margin-top:20px;border:none;border-top:1px solid #d5d9e2;" /><div style="margin-top:12px;"><strong>Terms:</strong><br/>${termsHtml}</div></div>`;
  }

  return {
    message: nextMessage,
    html: nextHtml
  };
}

async function listAllMessages(client, tenantId) {
  const out = [];
  const iter = client.listEntities({ queryOptions: { filter: `PartitionKey eq '${escapedFilterValue(tenantId)}'` } });
  for await (const entity of iter) {
    out.push(toEmailMessage(entity));
  }
  return out;
}

async function saveEmailMessage(client, tenantId, payload, mockMessageId) {
  const now = new Date().toISOString();
  const id = mockMessageId || randomUUID();
  const entity = {
    partitionKey: tenantId,
    rowKey: id,
    customerId: asString(payload.customerId),
    customerName: asString(payload.customerName),
    direction: asString(payload.direction) === "inbound" ? "inbound" : "outbound",
    fromEmail: asString(payload.from),
    toEmail: asString(payload.to),
    subject: asString(payload.subject),
    message: asString(payload.message),
    html: asString(payload.html),
    createdAt: now,
    read: asBool(payload.read),
    readAt: asString(payload.readAt),
    simulated: asBool(payload.simulated),
    provider: asString(payload.provider),
    providerMessageId: asString(payload.providerMessageId)
  };
  if (mockMessageId) {
    try {
      await client.createEntity(entity);
    } catch (error) {
      if (error?.statusCode !== 409) throw error;
      const previous = await client.getEntity(tenantId, id);
      return { id, createdAt: asString(previous.createdAt) };
    }
  } else {
    await client.upsertEntity(entity, "Merge");
  }
  return { id, createdAt: now };
}

async function markRead(client, tenantId, id) {
  const itemId = asString(id);
  if (!itemId) return false;
  try {
    await client.getEntity(tenantId, itemId);
  } catch {
    return false;
  }

  await client.upsertEntity(
    {
      partitionKey: tenantId,
      rowKey: itemId,
      read: true,
      readAt: new Date().toISOString()
    },
    "Merge"
  );
  return true;
}

async function listTemplates(templateClient, tenantId) {
  const templates = [];
  let signature = "";
  const iter = templateClient.listEntities({ queryOptions: { filter: `PartitionKey eq '${escapedFilterValue(tenantId)}'` } });
  for await (const entity of iter) {
    const rowKey = asString(entity.rowKey);
    if (!rowKey) continue;
    if (rowKey === SENDER_ROW) {
      continue;
    }
    if (rowKey === SIGNATURE_ROW) {
      signature = asString(entity.body);
      continue;
    }

    templates.push({
      id: rowKey,
      name: asString(entity.name),
      subject: asString(entity.subject),
      body: asString(entity.body),
      updatedAt: asString(entity.updatedAt) || asString(entity.timestamp)
    });
  }

  templates.sort((a, b) => {
    const ta = Date.parse(asString(a.updatedAt));
    const tb = Date.parse(asString(b.updatedAt));
    if (Number.isFinite(ta) && Number.isFinite(tb)) return tb - ta;
    if (Number.isFinite(tb)) return 1;
    if (Number.isFinite(ta)) return -1;
    return a.name.localeCompare(b.name);
  });
  return { templates, signature };
}

async function upsertTemplate(templateClient, tenantId, payload) {
  const id = asString(payload.id) || randomUUID();
  const name = asString(payload.name);
  const subject = asString(payload.subject);
  const body = asString(payload.body);
  if (!name || !subject || !body) {
    throw new Error("Template name, subject, and body are required.");
  }

  await templateClient.upsertEntity(
    {
      partitionKey: tenantId,
      rowKey: id,
      name,
      subject,
      body,
      updatedAt: new Date().toISOString()
    },
    "Merge"
  );
  return id;
}

async function deleteTemplate(templateClient, tenantId, id) {
  const templateId = asString(id);
  if (!templateId || templateId === SIGNATURE_ROW) return false;
  try {
    await templateClient.deleteEntity(tenantId, templateId);
    return true;
  } catch {
    return false;
  }
}

async function setDefaultSignature(templateClient, tenantId, signature) {
  await templateClient.upsertEntity(
    {
      partitionKey: tenantId,
      rowKey: SIGNATURE_ROW,
      body: asString(signature),
      updatedAt: new Date().toISOString()
    },
    "Merge"
  );
}

async function findCustomerByEmail(customersClient, tenantId, email) {
  const target = normalizeEmail(email);
  if (!target) return null;
  const iter = customersClient.listEntities({ queryOptions: { filter: `PartitionKey eq '${escapedFilterValue(tenantId)}'` } });
  for await (const entity of iter) {
    const itemEmail = normalizeEmail(entity.email);
    if (!itemEmail || itemEmail !== target) continue;
    return {
      id: asString(entity.rowKey),
      name: asString(entity.name),
      firstName: asString(entity.firstName),
      lastName: asString(entity.lastName),
      email: itemEmail
    };
  }
  return null;
}

async function createCustomerFromInbound(customersClient, tenantId, senderEmail, senderName) {
  const email = normalizeEmail(senderEmail);
  if (!email) return null;
  const now = new Date().toISOString();
  const id = randomUUID();
  const parsed = splitDisplayName(senderName, email);

  await customersClient.upsertEntity(
    {
      partitionKey: tenantId,
      rowKey: id,
      name: parsed.fullName,
      firstName: parsed.firstName,
      lastName: parsed.lastName,
      email,
      phone: "",
      address: "",
      creator: AUTO_CREATED_CREATOR,
      createdAt: now,
      updatedAt: now
    },
    "Merge"
  );

  return {
    id,
    name: parsed.fullName,
    firstName: parsed.firstName,
    lastName: parsed.lastName,
    email
  };
}

async function ensureLeadsLane(lanesClient, tenantId) {
  const iter = lanesClient.listEntities({ queryOptions: { filter: `PartitionKey eq '${escapedFilterValue(tenantId)}'` } });
  let maxSort = 0;
  let existing = null;
  for await (const entity of iter) {
    const name = asString(entity.name);
    const sort = Number(entity.sort);
    if (Number.isFinite(sort)) maxSort = Math.max(maxSort, sort);
    if (!existing && /\bleads?\b/i.test(name)) {
      existing = {
        id: asString(entity.rowKey),
        name: name || "Leads"
      };
    }
  }
  if (existing && existing.id) return existing;

  const id = randomUUID();
  await lanesClient.upsertEntity(
    {
      partitionKey: tenantId,
      rowKey: id,
      name: "Leads",
      sort: maxSort + 10
    },
    "Merge"
  );
  return { id, name: "Leads" };
}

async function createLeadWorkItem(workItemsClient, tenantId, laneId, customer, subject) {
  const safeLane = escapedFilterValue(laneId);
  const safeTenant = escapedFilterValue(tenantId);
  const iter = workItemsClient.listEntities({
    queryOptions: { filter: `PartitionKey eq '${safeTenant}' and laneId eq '${safeLane}'` }
  });
  let maxSort = 0;
  for await (const entity of iter) {
    const sort = Number(entity.sort);
    if (Number.isFinite(sort)) maxSort = Math.max(maxSort, sort);
  }

  const now = new Date().toISOString();
  const titleBase = asString(customer && customer.name) || asString(customer && customer.email) || "New Lead";
  const titleSubject = asString(subject) || "Email inquiry";
  const title = `${titleBase} — ${titleSubject}`.slice(0, 240);

  const id = randomUUID();
  await workItemsClient.upsertEntity(
    {
      partitionKey: tenantId,
      rowKey: id,
      title,
      laneId: asString(laneId),
      customerId: asString(customer && customer.id),
      sort: maxSort + 10,
      createdAt: now,
      updatedAt: now
    },
    "Merge"
  );
  return id;
}

async function sendViaSendgrid(to, subject, message, sender, html, disableClickTracking = false, calendarAttachment) {
  const key = asString(process.env.SENDGRID_API_KEY);
  const from = normalizeEmail(sender && sender.fromEmail);
  if (!key || !from) {
    throw new Error("EMAIL_MODE is sendgrid but SENDGRID_API_KEY or EMAIL_FROM is missing.");
  }

  const fromName = asString(sender && sender.fromName);
  const replyTo = normalizeEmail(sender && sender.replyTo);
  const content = [{ type: "text/plain", value: asString(message) }];
  let htmlValue = asString(html);
  let attachments = [];
  if (htmlValue) {
    const prepared = await buildInlineBrandingAttachments(htmlValue);
    htmlValue = prepared.html;
    attachments = prepared.attachments;
    content.push({ type: "text/html", value: htmlValue });
  }
  const payload = {
    personalizations: [{ to: [{ email: to }] }],
    from: fromName ? { email: from, name: fromName } : { email: from },
    subject,
    content
  };
  if (calendarAttachment) attachments.push(calendarAttachment);
  if (attachments.length) payload.attachments = attachments;
  if (replyTo) payload.reply_to = { email: replyTo };
  if (disableClickTracking) {
    payload.tracking_settings = { click_tracking: { enable: false, enable_text: false } };
  }

  const response = await fetch("https://api.sendgrid.com/v3/mail/send", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(payload)
  });

  if (!response.ok) {
    const detail = asString(await response.text());
    throw new Error(`SendGrid rejected message (${response.status}): ${detail || "Unknown provider error."}`);
  }

  return {
    provider: "sendgrid",
    providerMessageId: asString(response.headers.get("x-message-id"))
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function retryDelayMsFromError(error, attempt) {
  const retryAfter = error && error.response && error.response.headers
    ? Number(error.response.headers.get && error.response.headers.get("retry-after"))
    : NaN;
  if (Number.isFinite(retryAfter) && retryAfter >= 0) {
    return Math.min(5000, Math.max(500, retryAfter * 1000));
  }
  return Math.min(5000, 650 * Math.max(1, attempt));
}

function isRetryableAzureEmailError(error) {
  const statusCode = Number(error && (error.statusCode || error.status || error.code));
  const message = asString(error && error.message).toLowerCase();
  if (statusCode === 429 || statusCode === 408) return true;
  if (statusCode >= 500 && statusCode < 600) return true;
  return message.includes("too many requests")
    || message.includes("rate limit")
    || message.includes("throttl")
    || message.includes("timeout");
}

async function sendViaAzureEmail(to, subject, message, sender, html, calendarAttachment) {
  const conn = getAzureEmailConnectionString();
  const from = normalizeEmail(sender && sender.fromEmail);
  if (!conn || !from) {
    throw new Error("EMAIL_MODE is azure but ACS_EMAIL_CONNECTION_STRING (or COMMUNICATION_SERVICES_CONNECTION_STRING) or EMAIL_FROM is missing.");
  }

  const emailClient = new EmailClient(conn);
  const payload = {
    senderAddress: from,
    content: {
      subject: asString(subject),
      plainText: asString(message)
    },
    recipients: {
      to: [{ address: asString(to) }]
    }
  };
  let htmlValue = asString(html);
  let attachments = [];
  if (htmlValue) {
    const prepared = await buildInlineBrandingAttachments(htmlValue);
    htmlValue = prepared.html;
    attachments = prepared.attachments;
  }
  if (htmlValue) payload.content.html = htmlValue;
  if (calendarAttachment) attachments.push(calendarAttachment);
  if (attachments.length) {
    payload.attachments = attachments.map((attachment) => ({
      name: asString(attachment.filename) || "logo.png",
      contentType: asString(attachment.type) || "application/octet-stream",
      contentInBase64: asString(attachment.content),
      ...(attachment.content_id ? { contentId: asString(attachment.content_id) } : {})
    })).filter((attachment) => attachment.contentInBase64);
  }

  let lastError = null;
  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const poller = await emailClient.beginSend(payload);
      const result = await poller.pollUntilDone();
      const status = asString(result && result.status).toLowerCase();
      if (status && status !== "succeeded") {
        throw new Error(`Azure Email rejected message (${status}).`);
      }
      return {
        provider: "azure",
        providerMessageId: asString(result && result.id)
      };
    } catch (err) {
      lastError = err;
      if (attempt >= maxAttempts || !isRetryableAzureEmailError(err)) break;
      await sleep(retryDelayMsFromError(err, attempt));
    }
  }

  const statusCode = Number(lastError && (lastError.statusCode || lastError.status || 0));
  const errorMessage = asString(lastError && lastError.message);
  if (statusCode === 429 || /too many requests|rate limit|throttl/i.test(errorMessage)) {
    throw new Error("Azure Email is rate limiting sends right now. Please retry in a moment.");
  }
  throw lastError || new Error("Azure Email send failed.");
}

async function calendarAttachmentFor(tenant, customerId, slot) {
  if (!customerId || !/^[A-Za-z0-9._:-]{1,128}$/.test(asString(slot?.id))) return null;
  const schedules = await getTableClient("schedule");
  let row;
  try {
    row = await schedules.getEntity(schedulePartition(tenant), asString(slot.id));
  } catch (err) {
    if (err.statusCode === 404) return null;
    throw err;
  }
  if (row.customerId !== customerId || isBlockedAppointment(row) ||
      row.start !== slot.start || row.end !== slot.end || row.resource !== slot.resource) return null;
  const [hours, profile] = await Promise.all([
    readShopHours(process.env.STORAGE_CONNECTION_STRING, tenant),
    getTableClient(APP_SETTINGS_TABLE).then(async client => {
      try { return asObject((await client.getEntity(tenant, "business.profile")).valueJson); }
      catch (err) { if (err.statusCode !== 404) throw err; return {}; }
    })
  ]);
  const calendar = makeShopCalendar(hours);
  const file = appointmentCalendarFile(tenant, {
    id: row.rowKey, updatedAt: row.updatedAt,
    start: calendar.parseAppointment(row.start), end: calendar.parseAppointment(row.end)
  }, { name: asString(profile?.companyName), address: asString(profile?.companyAddress) });
  return file ? { filename: "appointment.ics", type: "text/calendar", disposition: "attachment", content: Buffer.from(file).toString("base64") } : null;
}

function inferContentTypeFromBlobName(blobName) {
  const lower = asString(blobName).toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".webp")) return "image/webp";
  return "application/octet-stream";
}

function parseBlobNamesFromHtml(html) {
  const source = asString(html);
  if (!source) return [];
  const names = new Set();
  const attrRegex = /(src|href)\s*=\s*(["'])([^"']+)\2/gi;
  let match;
  while ((match = attrRegex.exec(source))) {
    const raw = asString(match[3]);
    const blobName = extractBlobNameFromBrandingUrl(raw);
    if (!blobName) continue;
    names.add(blobName);
  }
  return Array.from(names);
}

function extractBlobNameFromBrandingUrl(rawValue) {
  const raw = asString(rawValue).replace(/&amp;/g, "&").trim();
  if (!raw) return "";
  try {
    const parsed = new URL(raw, "https://local");
    if (parsed.pathname === "/api/brandingUpload") {
      const blob = asString(parsed.searchParams.get("blob"));
      if (!blob) return "";
      return decodeURIComponent(blob).replace(/^\/+/, "");
    }
    const marker = `/${BRANDING_CONTAINER}/`;
    const markerIndex = parsed.pathname.indexOf(marker);
    if (markerIndex >= 0) {
      return decodeURIComponent(parsed.pathname.slice(markerIndex + marker.length)).replace(/^\/+/, "");
    }
  } catch (_) {
    return "";
  }
  if (!raw.startsWith("http://") && !raw.startsWith("https://") && !raw.startsWith("/")) {
    return raw.replace(/^\/+/, "");
  }
  return "";
}

function replaceBlobUrlsWithCid(html, blobNameToCid) {
  let out = asString(html);
  if (!out) return out;
  return out.replace(/(src|href)\s*=\s*(["'])([^"']+)\2/gi, (full, attr, quote, url) => {
    const blobName = extractBlobNameFromBrandingUrl(url);
    if (!blobName) return full;
    const cid = asString(blobNameToCid.get(blobName));
    if (!cid) return full;
    return `${attr}=${quote}cid:${cid}${quote}`;
  });
}

async function buildInlineBrandingAttachments(html) {
  const source = asString(html);
  if (!source) return { html: source, attachments: [] };
  const blobNames = parseBlobNamesFromHtml(source);
  if (!blobNames.length) return { html: source, attachments: [] };

  const conn = asString(process.env.STORAGE_CONNECTION_STRING);
  if (!conn) return { html: source, attachments: [] };

  const service = BlobServiceClient.fromConnectionString(conn);
  const container = service.getContainerClient(BRANDING_CONTAINER);
  const attachments = [];
  const nameToCid = new Map();

  for (const blobName of blobNames) {
    try {
      const blob = container.getBlobClient(blobName);
      const exists = await blob.exists();
      if (!exists) continue;
      const download = await blob.download();
      const chunks = [];
      for await (const chunk of download.readableStreamBody) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const contentBuffer = Buffer.concat(chunks);
      if (!contentBuffer.length) continue;
      const cid = `branding-${randomUUID()}`;
      attachments.push({
        content: contentBuffer.toString("base64"),
        filename: blobName.split("/").pop() || `logo-${attachments.length + 1}.bin`,
        type: asString(download.contentType) || inferContentTypeFromBlobName(blobName),
        disposition: "inline",
        content_id: cid
      });
      nameToCid.set(blobName, cid);
    } catch (_) {}
  }

  if (!attachments.length) return { html: source, attachments: [] };
  return {
    html: replaceBlobUrlsWithCid(source, nameToCid),
    attachments
  };
}

function parseUserLocationIds(userEntity) {
  const raw = asString(userEntity && userEntity.locationIdsJson);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map(value => sanitizeTenantId(value)).filter(Boolean);
  } catch {
    return [];
  }
}

function parseLegacyTenantIds(userEntity) {
  const raw = asString(userEntity && userEntity.tenants);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map(value => sanitizeTenantId(value)).filter(Boolean);
  } catch {
    return [];
  }
}

async function listActiveWorkspaceUsers(userClient, tenantId) {
  const out = [];
  const iter = userClient.listEntities({ queryOptions: { filter: `PartitionKey eq '${USERS_PARTITION}'` } });
  const safeTenantId = sanitizeTenantId(tenantId);
  for await (const entity of iter) {
    const email = normalizeEmail(entity.email || entity.rowKey);
    if (!email) continue;
    if (asBool(entity.accessRevoked) || asBool(entity.disabled)) continue;

    const hasGlobalAccess = asBool(entity.allLocations) || asBool(entity.isSuperAdmin);
    if (!hasGlobalAccess) {
      const locationIds = parseUserLocationIds(entity);
      const legacyTenantIds = parseLegacyTenantIds(entity);
      const allowed = locationIds.length ? locationIds : legacyTenantIds;
      if (allowed.length && !allowed.includes(safeTenantId)) continue;
    }

    out.push({
      userId: asString(entity.userId || email),
      email,
      displayName: asString(entity.displayName || email)
    });
  }
  return out;
}

async function createInboundEmailNotifications(notificationClient, userClient, tenantId, inbound) {
  const users = await listActiveWorkspaceUsers(userClient, tenantId);
  if (!users.length) return 0;
  const now = new Date().toISOString();
  let created = 0;
  for (const user of users) {
    const rowKey = randomUUID();
    await notificationClient.upsertEntity(
      {
        partitionKey: scopedTenantPartition(tenantId),
        tenantId,
        rowKey,
        type: "inboundEmail",
        title: "New Email Received",
        message: asString(inbound.customerName)
          ? `${asString(inbound.customerName)} sent a new email.`
          : "A customer sent a new email.",
        route: "/messages?channel=email",
        entityType: "email",
        entityId: asString(inbound.id),
        metadataJson: JSON.stringify({
          channel: "email",
          customerId: asString(inbound.customerId),
          from: asString(inbound.from),
          subject: asString(inbound.subject)
        }),
        targetUserId: user.userId,
        targetEmail: user.email,
        targetDisplayName: user.displayName,
        actorUserId: "",
        actorEmail: asString(inbound.from),
        actorDisplayName: asString(inbound.customerName || inbound.from),
        read: false,
        readAt: "",
        createdAt: now
      },
      "Merge"
    );
    created += 1;
  }
  return created;
}

module.exports = async function (context, req) {
  const method = asString(req.method || "GET").toUpperCase();
  const body = parseRequestBody(req);
  const tenantId = resolveTenantId(req, body);
  if (method === "OPTIONS") {
    context.res = { status: 204 };
    return;
  }
  const principal = await requirePrincipal(context, { ...req, body });
  if (!principal) return;

  try {
    if (method === "GET") {
      const scope = readQueryParam(req, "scope").toLowerCase();
      if (scope === "sender-domain") {
        if (!requireSenderAdmin(context, principal)) return;
        const domain = await readSenderDomain(senderDomainConfig(tenantId));
        context.res = json(200, { domain });
        return;
      }
      const templateClient = await getTableClient(EMAIL_TEMPLATE_TABLE);
      if (!scope) {
        const sender = await getOutboundSender(templateClient, await getTableClient(APP_SETTINGS_TABLE), tenantId);
        const config = getConfigStatus(sender);
        context.res = json(200, {
          ok: true,
          ...config
        });
        return;
      }

      if (scope === "sender") {
        const sender = await getSenderConfig(templateClient, tenantId);
        context.res = json(200, {
          ok: true,
          sender
        });
        return;
      }

      if (scope === "templates") {
        const data = await listTemplates(templateClient, tenantId);
        context.res = json(200, {
          ok: true,
          scope,
          templates: data.templates,
          signature: data.signature
        });
        return;
      }

      const messageClient = await getTableClient(EMAIL_TABLE);
      const all = await listAllMessages(messageClient, tenantId);
      const rawLimit = Number(readQueryParam(req, "limit"));
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : 0;

      if (scope === "inbox") {
        let items = all
          .filter(item => item.direction === "inbound" && !item.read)
          .sort(sortByCreatedDesc);
        if (limit > 0) items = items.slice(0, limit);
        context.res = json(200, { ok: true, scope, items });
        return;
      }

      if (scope === "customer") {
        const customerId = readQueryParam(req, "customerId");
        if (!customerId) {
          context.res = json(400, { error: "customerId is required for scope=customer." });
          return;
        }
        let items = all
          .filter(item => item.customerId === customerId)
          .sort(sortByCreatedAsc);
        if (limit > 0) items = items.slice(Math.max(0, items.length - limit));
        context.res = json(200, { ok: true, scope, customerId, items });
        return;
      }

      if (scope === "threads") {
        let items = toThreadSummaries(all);
        if (limit > 0) items = items.slice(0, limit);
        context.res = json(200, { ok: true, scope, items });
        return;
      }

      context.res = json(400, { error: "Unknown scope. Use `inbox`, `customer`, `threads`, `templates`, or `sender`." });
      return;
    }

    if (method !== "POST") {
      context.res = json(405, { error: "Method not allowed" });
      return;
    }

    const op = asString(body.op || body.operation || body.action).toLowerCase();

    if (op === "markread" || op === "mark-read") {
      const id = asString(body.id);
      if (!id) {
        context.res = json(400, { error: "id is required for markRead." });
        return;
      }

      const messageClient = await getTableClient(EMAIL_TABLE);
      const ok = await markRead(messageClient, tenantId, id);
      if (!ok) {
        context.res = json(404, { error: "Email message not found." });
        return;
      }

      context.res = json(200, { ok: true, id });
      return;
    }

    if (op === "markreadbatch" || op === "mark-read-batch") {
      const ids = Array.isArray(body.ids) ? body.ids.map(asString).filter(Boolean) : [];
      if (!ids.length) {
        context.res = json(400, { error: "ids is required for markReadBatch." });
        return;
      }

      const messageClient = await getTableClient(EMAIL_TABLE);
      let updated = 0;
      for (const id of ids) {
        try {
          const ok = await markRead(messageClient, tenantId, id);
          if (ok) updated += 1;
        } catch (_) {}
      }

      context.res = json(200, { ok: true, updated });
      return;
    }

    if (op === "upserttemplate" || op === "upsert-template") {
      const templateClient = await getTableClient(EMAIL_TEMPLATE_TABLE);
      const id = await upsertTemplate(templateClient, tenantId, body);
      const data = await listTemplates(templateClient, tenantId);
      context.res = json(200, {
        ok: true,
        id,
        templates: data.templates,
        signature: data.signature
      });
      return;
    }

    if (op === "deletetemplate" || op === "delete-template") {
      const id = asString(body.id);
      if (!id) {
        context.res = json(400, { error: "id is required for deleteTemplate." });
        return;
      }

      const templateClient = await getTableClient(EMAIL_TEMPLATE_TABLE);
      const ok = await deleteTemplate(templateClient, tenantId, id);
      if (!ok) {
        context.res = json(404, { error: "Template not found." });
        return;
      }

      const data = await listTemplates(templateClient, tenantId);
      context.res = json(200, {
        ok: true,
        templates: data.templates,
        signature: data.signature
      });
      return;
    }

    if (op === "setsignature" || op === "set-signature") {
      const signature = asString(body.signature);
      const templateClient = await getTableClient(EMAIL_TEMPLATE_TABLE);
      await setDefaultSignature(templateClient, tenantId, signature);
      const data = await listTemplates(templateClient, tenantId);
      context.res = json(200, {
        ok: true,
        templates: data.templates,
        signature: data.signature
      });
      return;
    }

    if (op === "check-sender-domain") {
      if (!requireSenderAdmin(context, principal)) return;
      const domain = await readSenderDomain(senderDomainConfig(tenantId), true);
      context.res = json(200, { domain });
      return;
    }

    if (op === "setsenderconfig" || op === "set-sender-config") {
      if (!requireSenderAdmin(context, principal)) return;
      const fromEmail = normalizeEmail(body.fromEmail);
      if (!isEmailAddress(fromEmail) || (body.replyTo && !isEmailAddress(body.replyTo))) {
        context.res = json(400, { error: "Enter a valid From and optional Reply-to address." });
        return;
      }
      if (getEmailMode() !== "mock") {
        const config = senderDomainConfig(tenantId);
        const verified = getEmailMode() === "sendgrid" && config?.domain === fromEmail.split("@").at(-1)
          && (await readSenderDomain(config))?.verified;
        if (!verified) {
          context.res = json(409, { error: "Verify the workspace email domain before saving an address on that domain." });
          return;
        }
      }
      const templateClient = await getTableClient(EMAIL_TEMPLATE_TABLE);
      await setSenderConfig(templateClient, tenantId, body);
      const sender = await getSenderConfig(templateClient, tenantId);
      context.res = json(200, {
        ok: true,
        sender
      });
      return;
    }

    if (op === "clearsenderconfig" || op === "clear-sender-config") {
      if (!requireSenderAdmin(context, principal)) return;
      const templateClient = await getTableClient(EMAIL_TEMPLATE_TABLE);
      await clearSenderConfig(templateClient, tenantId);
      const sender = await getSenderConfig(templateClient, tenantId);
      context.res = json(200, {
        ok: true,
        sender
      });
      return;
    }

    const requestedCustomerId = asString(body.customerId);
    const requestedCustomerName = asString(body.customerName);
    const requestSubject = asString(body.subject);
    const requestMessage = asString(body.message || body.text || body.body);
    const requestHtml = asString(body.html);
    const skipFooterTerms = asBool(body.skipFooterTerms) || asBool(body.omitFooterTerms);
    const requestFrom = normalizeEmail(body.from || body.sender || body.fromEmail || body.email);
    const requestFromName = asString(body.fromName || body.senderName || body.name || body.from);
    const requestTo = normalizeEmail(body.to || body.toEmail);

    const requestDirection = asString(body.direction).toLowerCase();
    const inboundHint = requestDirection === "inbound" || asBool(body.inbound);
    const inferredInbound = (!op || op === "receive") &&
      !!requestFrom &&
      (!!requestMessage || !!requestSubject || !!requestHtml || inboundHint);

    if (op === "logincoming" || op === "log-incoming" || op === "inbound" || inferredInbound) {
      if (!requestFrom && !requestedCustomerId) {
        context.res = json(400, { error: "from email or customerId is required for inbound email." });
        return;
      }
      if (!requestMessage && !requestHtml) {
        context.res = json(400, { error: "message or html content is required for inbound email." });
        return;
      }

      const customersClient = await getTableClient(CUSTOMERS_TABLE);
      const lanesClient = await getTableClient(LANES_TABLE);
      const workItemsClient = await getTableClient(WORKITEMS_TABLE);

      let resolvedCustomerId = requestedCustomerId;
      let resolvedCustomerName = requestedCustomerName;
      let customerCreated = false;
      let leadCreated = false;

      if (!resolvedCustomerId && requestFrom) {
        const existing = await findCustomerByEmail(customersClient, tenantId, requestFrom);
        if (existing) {
          resolvedCustomerId = existing.id;
          resolvedCustomerName = existing.name || resolvedCustomerName;
        } else {
          const created = await createCustomerFromInbound(customersClient, tenantId, requestFrom, requestFromName);
          if (created) {
            resolvedCustomerId = created.id;
            resolvedCustomerName = created.name;
            customerCreated = true;

            const leadsLane = await ensureLeadsLane(lanesClient, tenantId);
            await createLeadWorkItem(workItemsClient, tenantId, leadsLane.id, created, requestSubject);
            leadCreated = true;
          }
        }
      }

      const templateClient = await getTableClient(EMAIL_TEMPLATE_TABLE);
      const sender = await getSenderConfig(templateClient, tenantId);
      const settingsClient = await getTableClient(APP_SETTINGS_TABLE);
      const ordersInboxEmail = normalizeEmail(
        await getAppSettingValue(settingsClient, tenantId, ORDERS_INBOX_EMAIL_KEY)
      );
      const messageClient = await getTableClient(EMAIL_TABLE);
      const saved = await saveEmailMessage(messageClient, tenantId, {
        customerId: resolvedCustomerId,
        customerName: resolvedCustomerName,
        direction: "inbound",
        from: requestFrom,
        to: requestTo || ordersInboxEmail || sender.fromEmail || "",
        subject: requestSubject || "New email inquiry",
        message: requestMessage || "",
        html: requestHtml,
        read: false,
        readAt: "",
        simulated: true,
        provider: "inbound",
        providerMessageId: asString(body.providerMessageId || body.messageId)
      });

      try {
        const notificationClient = await getTableClient(NOTIFICATIONS_TABLE);
        const userClient = await getTableClient(USERS_TABLE);
        await createInboundEmailNotifications(notificationClient, userClient, tenantId, {
          id: saved.id,
          customerId: resolvedCustomerId,
          customerName: resolvedCustomerName,
          from: requestFrom,
          subject: requestSubject
        });
      } catch (_) {}

      context.res = json(200, {
        ok: true,
        direction: "inbound",
        id: saved.id,
        createdAt: saved.createdAt,
        customerId: resolvedCustomerId || null,
        customerName: resolvedCustomerName || null,
        customerCreated,
        leadCreated
      });
      return;
    }

    if (!requestTo || !requestSubject || !requestMessage) {
      context.res = json(400, { error: "`to`, `subject`, and `message` are required." });
      return;
    }
    if (!isEmailAddress(requestTo)) {
      context.res = json(400, { error: "`to` must be a valid email address." });
      return;
    }

    const calendarAttachment = body.calendarAppointment === undefined
      ? undefined : await calendarAttachmentFor(tenantId, requestedCustomerId, body.calendarAppointment);
    if (calendarAttachment === null) {
      context.res = json(409, { error: "The appointment details changed. Reload the appointment before sending its calendar file." });
      return;
    }
    const sent = await sendOutboundEmail(context, tenantId, {
      to: requestTo, subject: requestSubject, message: requestMessage, html: requestHtml,
      customerId: requestedCustomerId, customerName: requestedCustomerName, skipFooterTerms, calendarAttachment
    });
    context.res = json(200, sent);
  } catch (err) {
    if (context.log && typeof context.log.error === "function") context.log.error(err);
    context.res = json(500, {
      error: "Server error",
      detail: String((err && err.message) || err)
    });
  }
};


async function sendOutboundEmail(context, tenantId, payload, { mockMessageId } = {}) {
  const { to, subject, message, html, customerId, customerName, skipFooterTerms, disableClickTracking, calendarAttachment } = payload;
  const [templateClient, settingsClient] = await Promise.all([
    getTableClient(EMAIL_TEMPLATE_TABLE), getTableClient(APP_SETTINGS_TABLE)
  ]);
  const sender = await getOutboundSender(templateClient, settingsClient, tenantId);
  const config = mockMessageId ? { mode: "mock", provider: "mock" } : getConfigStatus(sender);
  const composed = skipFooterTerms
    ? { message, html: html || "" }
    : appendGlobalFooter(message, html, await getEmailFooterTerms(settingsClient, tenantId));
  let simulated = true;
  let provider = config.provider;
  let providerMessageId = "";

  if (config.mode === "sendgrid" || config.mode === "azure") {
    if (!config.readyForLive) throw new Error(config.mode === "azure"
      ? "EMAIL_MODE is azure but ACS_EMAIL_CONNECTION_STRING (or COMMUNICATION_SERVICES_CONNECTION_STRING) or EMAIL_FROM is missing."
      : "EMAIL_MODE is sendgrid but SENDGRID_API_KEY or EMAIL_FROM is missing.");
    const sent = config.mode === "azure"
      ? await sendViaAzureEmail(to, subject, composed.message, sender, composed.html, calendarAttachment)
      : await sendViaSendgrid(to, subject, composed.message, sender, composed.html, disableClickTracking === true, calendarAttachment);
    simulated = false;
    provider = sent.provider;
    providerMessageId = sent.providerMessageId;
  } else if (!mockMessageId && typeof context.log === "function") {
    context.log("[email][mock] to=%s subject=%s", to, subject);
  }

  const saved = await saveEmailMessage(await getTableClient(EMAIL_TABLE), tenantId, {
    customerId, customerName, direction: "outbound",
    from: sender.fromEmail || config.fromEmail || "", to, subject,
    message: composed.message, html: composed.html, read: true, readAt: new Date().toISOString(),
    simulated, provider, providerMessageId
  }, mockMessageId);
  return { ok: true, mode: config.mode, provider, simulated, id: saved.id, createdAt: saved.createdAt,
    to, customerId: customerId || null, messageId: providerMessageId || null };
}

module.exports.sendOutboundEmail = sendOutboundEmail;
