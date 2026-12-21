const {
  TableClient,
  isSqlBackendEnabled,
  ensureTenantSqlDatabase,
  listTenantSqlDatabases
} = require("../_shared/table-client");
const { getAccountSender } = require("../_shared/workspace-email");
const { EmailClient } = require("@azure/communication-email");
const { randomUUID } = require("crypto");
const {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse
} = require("@simplewebauthn/server");
const { sanitizeTenantId } = require("../_shared/tenant");
const { issuePasswordReset, issuePasswordSetupInvitation, claimPasswordReset } = require("../_shared/password-reset");
const { STAFF_TABLE, listStaff, setTechnician, workspaceMember } = require("../_shared/parts-request-access");
const {
  hashPassword,
  verifyPassword,
  workspaceRoles: parseUserRoles,
  resolvePrincipal: resolveAuthPrincipal,
  issueSession,
  revokeSession,
  isDevelopmentRuntime,
  isLocalDevelopmentRequest,
  SessionStorageUnavailableError,
  createSessionCookie,
  clearSessionCookie
} = require("../_shared/auth");

const USERS_TABLE = "useraccess";
const TENANTS_TABLE = "tenants";
const EMAIL_VERIFICATIONS_TABLE = "emailverifications";
const LOCAL_ACCOUNTS_TABLE = "authlocalaccounts";
const PASSKEYS_TABLE = "authpasskeys";
const PASSKEY_CHALLENGES_TABLE = "authchallenges";
const USERS_PARTITION = "v1";
const TENANTS_PARTITION = "v1";
const EMAIL_VERIFICATIONS_PARTITION = "v1";
const LOCAL_ACCOUNTS_PARTITION = "v1";
const PASSKEY_REGISTRATION_PARTITION = "registration";
const PASSKEY_AUTHENTICATION_PARTITION = "authentication";
const VERIFY_TOKEN_MAX_AGE_MS = 1000 * 60 * 60 * 24 * 7;
const PASSKEY_CHALLENGE_MAX_AGE_MS = 1000 * 60 * 5;
const APP_ACCESS_AREAS = [
  "dashboard",
  "inventory",
  "jobs",
  "purchase-orders",
  "tasks",
  "quotes",
  "invoices",
  "customers",
  "reports",
  "settings-admin"
];

function asString(value) {
  return value == null ? "" : String(value).trim();
}

function asObject(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  return {};
}

function asBool(value) {
  if (typeof value === "boolean") return value;
  const lowered = asString(value).toLowerCase();
  return lowered === "true" || lowered === "1" || lowered === "yes";
}

function parseJson(value, fallback) {
  const raw = asString(value);
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function readHeader(headers, key) {
  if (!headers || typeof headers !== "object") return "";
  const direct = headers[key];
  if (direct != null) return asString(direct);
  const normalized = key.toLowerCase();
  for (const [name, value] of Object.entries(headers)) {
    if (String(name || "").toLowerCase() !== normalized) continue;
    return asString(value);
  }
  return "";
}

function requestHost(req) {
  const forwardedHost = readHeader(req && req.headers, "x-forwarded-host");
  if (forwardedHost) return asString(forwardedHost).split(",")[0].trim().toLowerCase();
  const host = readHeader(req && req.headers, "host");
  return asString(host).split(",")[0].trim().toLowerCase();
}

function normalizeHost(rawHost) {
  const first = asString(rawHost).split(",")[0].trim().toLowerCase();
  if (!first) return "";
  if (first.startsWith("http://") || first.startsWith("https://")) {
    try {
      return asString(new URL(first).host).toLowerCase();
    } catch {
      return "";
    }
  }
  return first;
}

function isLoopbackHost(rawHost) {
  const host = normalizeHost(rawHost);
  if (!host) return false;
  const hostname = host.split(":")[0].toLowerCase();
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname.endsWith(".localhost")
  );
}

function isLocalRequest(req) {
  const host = requestHost(req);
  return isLoopbackHost(host);
}

function isLocalRuntime() {
  const websiteHost = asString(process.env.WEBSITE_HOSTNAME);
  if (!websiteHost) return true;
  return isLoopbackHost(websiteHost);
}

function normalizeBaseUrl(rawValue, fallbackProto = "https") {
  const raw = asString(rawValue);
  if (!raw) return "";
  if (raw.startsWith("http://") || raw.startsWith("https://")) {
    try {
      const parsed = new URL(raw);
      return `${parsed.protocol}//${parsed.host}`.replace(/\/+$/, "");
    } catch {
      return "";
    }
  }
  const host = normalizeHost(raw);
  if (!host) return "";
  const scheme = isLoopbackHost(host) ? "http" : fallbackProto;
  return `${scheme}://${host}`.replace(/\/+$/, "");
}

function readQueryParam(req, key) {
  if (req && req.query && typeof req.query === "object") {
    if (req.query[key] != null) return asString(req.query[key]);
    const normalized = asString(key).toLowerCase();
    for (const [name, value] of Object.entries(req.query)) {
      if (asString(name).toLowerCase() !== normalized) continue;
      return asString(value);
    }
  }
  const rawUrl = asString(req && req.url);
  if (!rawUrl || !rawUrl.includes("?")) return "";
  try {
    const parsed = new URL(rawUrl, "http://localhost");
    return asString(parsed.searchParams.get(key));
  } catch {
    return "";
  }
}

function escapedFilterValue(value) {
  return asString(value).replace(/'/g, "''");
}

function requestOrigin(req) {
  const configured = normalizeBaseUrl(process.env.PUBLIC_APP_BASE_URL || process.env.APP_BASE_URL);
  if (configured) return configured;
  const protoHeader = readHeader(req && req.headers, "x-forwarded-proto");
  const proto = asString(protoHeader).split(",")[0].trim().toLowerCase() || (isLocalRequest(req) ? "http" : "https");
  const host = requestHost(req);
  if (!host) return "";
  return `${proto}://${host}`.replace(/\/+$/, "");
}

function passkeyRpId(req) {
  const configured = normalizeHost(process.env.PASSKEY_RP_ID || process.env.WEBAUTHN_RP_ID);
  if (configured) return configured.split(":")[0];
  const origin = requestOrigin(req);
  try {
    return asString(new URL(origin).hostname).toLowerCase();
  } catch {
    return normalizeHost(requestHost(req)).split(":")[0];
  }
}

function passkeyRpName() {
  return asString(process.env.PASSKEY_RP_NAME || process.env.WEBAUTHN_RP_NAME || "Pathflow") || "Pathflow";
}

function bytesToBase64Url(bytes) {
  return Buffer.from(bytes || new Uint8Array()).toString("base64url");
}

function base64UrlToBytes(value) {
  return new Uint8Array(Buffer.from(asString(value), "base64url"));
}

function normalizeEmail(value) {
  return asString(value).toLowerCase();
}

function isValidEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizeEmail(value));
}

function normalizePhone(value) {
  const digits = asString(value).replace(/\D+/g, "");
  if (!digits) return "";
  if (digits.length === 11 && digits.startsWith("1")) return digits.slice(1);
  if (digits.length > 10) return digits.slice(-10);
  return digits;
}

function normalizeRole(value) {
  return asString(value).toLowerCase();
}

function normalizeRoleList(values) {
  const out = new Set();
  for (const value of Array.isArray(values) ? values : []) {
    const normalized = normalizeRole(value);
    if (!normalized) continue;
    out.add(normalized);
  }
  if (!out.has("authenticated")) out.add("authenticated");
  return Array.from(out);
}

function normalizeProvider(value) {
  return asString(value).toLowerCase();
}

function parseProviderList(value) {
  return asString(value)
    .split(",")
    .map(item => normalizeProvider(item))
    .filter(Boolean);
}

function readAuthEnvBool(...keys) {
  for (const key of keys) {
    const raw = asString(process.env[key]);
    if (!raw) continue;
    return asBool(raw);
  }
  return false;
}

function getAuthRuntimeConfig() {
  const primaryProvider = normalizeProvider(process.env.AUTH_PRIMARY_PROVIDER || "local") || "local";
  const providersFromEnv = parseProviderList(process.env.AUTH_PROVIDERS);
  const providers = new Set(providersFromEnv.length ? providersFromEnv : [primaryProvider]);
  providers.add(primaryProvider);

  if (readAuthEnvBool("AUTH_GOOGLE_ENABLED")) {
    providers.add("google");
  }

  const hostedEmailEnabled = readAuthEnvBool("AUTH_HOSTED_EMAIL_ENABLED", "HOSTED_EMAIL_ENABLED");
  const hostedEmailProvider = normalizeProvider(process.env.AUTH_HOSTED_EMAIL_PROVIDER || process.env.HOSTED_EMAIL_PROVIDER);
  if (hostedEmailEnabled && hostedEmailProvider) {
    providers.add(hostedEmailProvider);
  }

  return {
    primaryProvider,
    subscriptionBillingEnabled: asBool(process.env.SUBSCRIPTION_BILLING_ENABLED),
    providers: Array.from(providers),
    hostedEmailEnabled: hostedEmailEnabled && !!hostedEmailProvider,
    hostedEmailProvider: hostedEmailEnabled && hostedEmailProvider ? hostedEmailProvider : "",
    localPasswordEnabled: readAuthEnvBool("AUTH_LOCAL_PASSWORD_ENABLED", "LOCAL_PASSWORD_ENABLED") || primaryProvider === "local"
  };
}

function configuredSuperAdminEmails() {
  const raw = asString(process.env.SUPERADMIN_EMAILS);
  if (!raw) return [];
  return raw
    .split(",")
    .map(value => normalizeEmail(value))
    .filter(Boolean);
}

function principalIsConfiguredSuperAdmin(principal) {
  const email = normalizeEmail(principal && principal.email);
  if (!email) return false;
  const configured = configuredSuperAdminEmails();
  return configured.includes(email);
}

function humanizeTenantId(tenantId) {
  const value = asString(tenantId).replace(/[-_]+/g, " ").trim();
  if (!value) return "Location";
  return value
    .split(/\s+/)
    .filter(Boolean)
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function ensureUniqueTenantId(baseId, existingIds) {
  const taken = existingIds instanceof Set ? existingIds : new Set();
  const base = sanitizeTenantId(asString(baseId)) || "location";
  if (!taken.has(base)) return base;

  let suffix = 2;
  while (suffix < 5000) {
    const candidate = sanitizeTenantId(`${base}-${suffix}`);
    if (candidate && !taken.has(candidate)) return candidate;
    suffix += 1;
  }

  return sanitizeTenantId(`${base}-${randomUUID().slice(0, 8)}`) || `${base}-${Date.now()}`;
}

function digitsOnly(value) {
  return asString(value).replace(/\D+/g, "");
}

function isAllNines(value) {
  const digits = digitsOnly(value);
  return !!digits && /^9+$/.test(digits);
}

function normalizeBillingPayload(rawBilling, req) {
  if (!isLocalDevelopmentRequest(req)) {
    return {
      ok: false,
      status: 503,
      error: "Online subscription billing is being configured. Contact Pathflow support to activate a paid plan."
    };
  }
  const billing = asObject(rawBilling);
  const cardNumber = digitsOnly(billing.cardNumber || billing.number);
  if (isAllNines(cardNumber) && cardNumber.length >= 5) {
    return { ok: true, mode: "sandbox", last4: "9999" };
  }
  return { ok: false, error: "Use the all-9 test card for local subscription testing." };
}

function normalizePlanCycle(value) {
  return asString(value).toLowerCase() === "annual" ? "annual" : "monthly";
}

function normalizeBillingStatus(value) {
  const normalized = asString(value).toLowerCase();
  if (!normalized) return "trial";
  return normalized;
}

function billingStatusAllowsAccess(status) {
  const normalized = normalizeBillingStatus(status);
  return normalized === "active" || normalized === "sandbox" && isDevelopmentRuntime();
}

function getEmailMode() {
  const mode = asString(process.env.EMAIL_MODE).toLowerCase();
  if (mode === "sendgrid") return "sendgrid";
  if (mode === "azure") return "azure";
  return "mock";
}

function getAzureEmailConnectionString() {
  return asString(process.env.ACS_EMAIL_CONNECTION_STRING || process.env.COMMUNICATION_SERVICES_CONNECTION_STRING);
}

async function sendViaSendgrid(to, subject, text, html, sender) {
  const key = asString(process.env.SENDGRID_API_KEY);
  const from = sender.fromEmail;
  if (!key || !from) {
    throw new Error("EMAIL_MODE is sendgrid but SENDGRID_API_KEY or EMAIL_FROM is missing.");
  }

  const content = [{ type: "text/plain", value: asString(text) }];
  if (asString(html)) {
    content.push({ type: "text/html", value: asString(html) });
  }

  const response = await fetch("https://api.sendgrid.com/v3/mail/send", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      personalizations: [{ to: [{ email: to }] }],
      from: { email: from, ...(sender.fromName ? { name: sender.fromName } : {}) },
      ...(sender.replyTo ? { reply_to: { email: sender.replyTo } } : {}),
      subject: asString(subject),
      content
    })
  });

  if (!response.ok) {
    const detail = asString(await response.text());
    throw new Error(`SendGrid rejected message (${response.status}): ${detail || "Unknown provider error."}`);
  }
}

async function sendViaAzureEmail(to, subject, text, html, sender) {
  const conn = getAzureEmailConnectionString();
  const from = sender.fromEmail;
  if (!conn || !from) {
    throw new Error("EMAIL_MODE is azure but ACS_EMAIL_CONNECTION_STRING (or COMMUNICATION_SERVICES_CONNECTION_STRING) or EMAIL_FROM is missing.");
  }
  const client = new EmailClient(conn);
  const payload = {
    senderAddress: from,
    ...(sender.replyTo ? { replyTo: [{ address: sender.replyTo }] } : {}),
    content: {
      subject: asString(subject),
      plainText: asString(text)
    },
    recipients: {
      to: [{ address: asString(to) }]
    }
  };
  const htmlValue = asString(html);
  if (htmlValue) payload.content.html = htmlValue;
  const poller = await client.beginSend(payload);
  const result = await poller.pollUntilDone();
  const status = asString(result && result.status).toLowerCase();
  if (status && status !== "succeeded") {
    throw new Error(`Azure Email rejected message (${status}).`);
  }
}

async function sendTransactionalEmail(context, payload) {
  const to = normalizeEmail(payload && payload.to);
  if (!to) return false;
  const subject = asString(payload && payload.subject);
  const text = asString(payload && payload.text);
  const html = asString(payload && payload.html);

  const mode = getEmailMode();
  if (mode === "sendgrid" || mode === "azure") {
    try {
      const sender = await getAccountSender(payload.tenantId);
      if (mode === "azure") {
        await sendViaAzureEmail(to, subject, text, html, sender);
      } else {
        await sendViaSendgrid(to, subject, text, html, sender);
      }
      return true;
    } catch (err) {
      context.log.warn(`[access] transactional email failed: ${String((err && err.message) || err)}`);
      return false;
    }
  }

  context.log(`[access] mock email -> ${to} | ${subject}`);
  return true;
}

function buildVerifyBaseUrl(req) {
  const isLocal = isLocalRequest(req) || isLocalRuntime();
  const requestedProto = asString(readHeader(req && req.headers, "x-forwarded-proto")).toLowerCase();
  const proto = requestedProto === "http" || requestedProto === "https"
    ? requestedProto
    : (isLocal ? "http" : "https");

  const explicit = normalizeBaseUrl(asString(process.env.APP_BASE_URL || process.env.PUBLIC_APP_BASE_URL), proto);
  if (explicit) {
    if (!isLocal && isLoopbackHost(explicit)) {
      throw new Error("APP_BASE_URL/PUBLIC_APP_BASE_URL cannot point to localhost in production.");
    }
    return explicit;
  }

  const forwardedBase = normalizeBaseUrl(asString(readHeader(req && req.headers, "x-forwarded-host")), proto);
  if (forwardedBase) {
    if (!isLocal && isLoopbackHost(forwardedBase)) {
      throw new Error("x-forwarded-host resolved to localhost in production.");
    }
    return forwardedBase;
  }

  const hostBase = normalizeBaseUrl(asString(readHeader(req && req.headers, "host")), proto);
  if (hostBase) {
    if (!isLocal && isLoopbackHost(hostBase)) {
      throw new Error("host resolved to localhost in production.");
    }
    return hostBase;
  }

  const websiteBase = normalizeBaseUrl(asString(process.env.WEBSITE_HOSTNAME), proto);
  if (websiteBase) {
    if (!isLocal && isLoopbackHost(websiteBase)) {
      throw new Error("WEBSITE_HOSTNAME resolved to localhost in production.");
    }
    return websiteBase;
  }

  if (isLocal) return "http://localhost:4200";
  throw new Error("Unable to resolve public app base URL. Set APP_BASE_URL in production.");
}

function html(status, markup) {
  return {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store"
    },
    body: markup
  };
}

function renderVerifyPage(title, body, status = "ok") {
  const palette = status === "ok" ? "#1fb66f" : status === "warn" ? "#d97706" : "#d14343";
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${title}</title>
  <style>
    body { margin: 0; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; background: #0f1728; color: #e5e7eb; display: grid; min-height: 100vh; place-items: center; }
    .card { width: min(560px, calc(100vw - 32px)); background: #1d2738; border: 1px solid #334155; border-radius: 16px; padding: 24px; box-shadow: 0 12px 30px rgba(0,0,0,.35); }
    .status { color: ${palette}; font-weight: 700; letter-spacing: .02em; font-size: 12px; text-transform: uppercase; margin: 0 0 8px; }
    h1 { margin: 0 0 10px; font-size: 26px; line-height: 1.15; }
    p { margin: 0; color: #cbd5e1; line-height: 1.6; }
  </style>
</head>
<body>
  <main class="card">
    <p class="status">${status === "ok" ? "Verified" : status === "warn" ? "Already Verified" : "Verification Error"}</p>
    <h1>${title}</h1>
    <p>${body}</p>
  </main>
</body>
</html>`;
}

function parsePrincipal(req) {
  const encoded = readHeader(req && req.headers, "x-ms-client-principal");
  if (!encoded) return null;

  try {
    const decoded = Buffer.from(encoded, "base64").toString("utf8");
    const raw = parseJson(decoded, {});
    const claims = Array.isArray(raw.claims) ? raw.claims : [];

    const claimEmail = claims.find(item => asString(item && item.typ).toLowerCase() === "emails")?.val ||
      claims.find(item => asString(item && item.typ).toLowerCase() === "email")?.val ||
      claims.find(item => asString(item && item.typ).toLowerCase() === "preferred_username")?.val;

    const userDetails = asString(raw.userDetails);
    const email = normalizeEmail(claimEmail || (userDetails.includes("@") ? userDetails : ""));
    if (!email) return null;

    return {
      userId: asString(raw.userId || email),
      email,
      displayName: userDetails || email,
      identityProvider: asString(raw.identityProvider || "unknown"),
      userRoles: normalizeRoleList(raw.userRoles || [])
    };
  } catch {
    return null;
  }
}

function parseDevPrincipal(req) {
  if (!isLocalRequest(req)) return null;
  const email = normalizeEmail(readHeader(req && req.headers, "x-dev-user-email"));
  if (!email) return null;
  const displayName = asString(readHeader(req && req.headers, "x-dev-user-name")) || email;
  const userId = asString(readHeader(req && req.headers, "x-dev-user-id")) || email;
  const rolesHeader = asString(readHeader(req && req.headers, "x-dev-user-roles"));
  const roles = normalizeRoleList(
    rolesHeader
      .split(",")
      .map(item => asString(item).toLowerCase())
      .filter(Boolean)
  );
  return {
    userId,
    email,
    displayName,
    identityProvider: "dev-local",
    userRoles: roles
  };
}

function resolvePrincipal(req) {
  return parsePrincipal(req) || parseDevPrincipal(req);
}

async function getTableClient(connectionString, tableName) {
  const client = TableClient.fromConnectionString(connectionString, tableName);
  try {
    await client.createTable();
  } catch (error) {
    if (error?.statusCode !== 409) throw error;
  }
  return client;
}

async function listTenants(tenantClient) {
  const out = [];
  let tenantDbById = new Map();
  if (isSqlBackendEnabled()) {
    try {
      const mappings = await listTenantSqlDatabases();
      tenantDbById = new Map(
        (Array.isArray(mappings) ? mappings : [])
          .map((item) => [sanitizeTenantId(item && item.tenantId), asString(item && item.databaseName)])
          .filter((item) => !!item[0] && !!item[1])
      );
    } catch (_) {}
  }
  const filter = `PartitionKey eq '${escapedFilterValue(TENANTS_PARTITION)}'`;
  const iter = tenantClient.listEntities({ queryOptions: { filter } });
  for await (const entity of iter) {
    const id = sanitizeTenantId(asString(entity.rowKey));
    if (!id) continue;
    const name = asString(entity.name) || humanizeTenantId(id);
    out.push({
      id,
      name,
      status: asString(entity.status || "active") || "active",
      billingStatus: normalizeBillingStatus(entity.billingStatus),
      billingLast4: asString(entity.billingLast4),
      billingUpdatedAt: asString(entity.billingUpdatedAt),
      trialStartsAt: asString(entity.trialStartsAt),
      trialEndsAt: asString(entity.trialEndsAt),
      planCycle: normalizePlanCycle(entity.planCycle),
      sqlDatabaseName: asString(entity.sqlDatabaseName) || asString(tenantDbById.get(id)),
      sqlDatabaseProvisionedAt: asString(entity.sqlDatabaseProvisionedAt)
    });
  }
  out.sort((a, b) => String(a.name).localeCompare(String(b.name)) || String(a.id).localeCompare(String(b.id)));
  return out;
}

async function getUserEntity(userClient, email) {
  const rowKey = normalizeEmail(email);
  if (!rowKey) return null;
  try {
    return await userClient.getEntity(USERS_PARTITION, rowKey);
  } catch (error) {
    if (error?.statusCode === 404) return null;
    throw error;
  }
}

async function getLocalAccountEntity(localAccountClient, email) {
  const rowKey = normalizeEmail(email);
  if (!rowKey) return null;
  try {
    return await localAccountClient.getEntity(LOCAL_ACCOUNTS_PARTITION, rowKey);
  } catch (error) {
    if (error?.statusCode === 404) return null;
    throw error;
  }
}

async function upsertLocalAccount(localAccountClient, account) {
  const email = normalizeEmail(account && account.email);
  if (!email) throw new Error("Email is required.");
  const now = new Date().toISOString();
  const existing = await getLocalAccountEntity(localAccountClient, email);
  const displayName = asString(account && account.displayName);
  const phone = normalizePhone(account && account.phone);
  const password = asString(account && account.password);
  if (password.length < 8) {
    throw new Error("Password must be at least 8 characters.");
  }
  const hashed = hashPassword(password);
  await localAccountClient.upsertEntity(
    {
      partitionKey: LOCAL_ACCOUNTS_PARTITION,
      rowKey: email,
      email,
      displayName: displayName || email,
      phone,
      passwordHash: hashed.hash,
      passwordSalt: hashed.salt,
      passwordIterations: hashed.iterations,
      passwordDigest: hashed.digest,
      status: "active",
      updatedAt: now,
      createdAt: asString(existing && existing.createdAt) || now
    },
    "Merge"
  );
  return getLocalAccountEntity(localAccountClient, email);
}

async function updateLocalAccountPassword(localAccountClient, emailInput, passwordInput) {
  const email = normalizeEmail(emailInput);
  const password = asString(passwordInput);
  if (!email) throw new Error("Email is required.");
  if (password.length < 8) throw new Error("New password must be at least 8 characters.");
  const existing = await getLocalAccountEntity(localAccountClient, email);
  if (!existing) return null;
  const hashed = hashPassword(password);
  await localAccountClient.upsertEntity(
    {
      partitionKey: LOCAL_ACCOUNTS_PARTITION,
      rowKey: email,
      passwordHash: hashed.hash,
      passwordSalt: hashed.salt,
      passwordIterations: hashed.iterations,
      passwordDigest: hashed.digest,
      updatedAt: new Date().toISOString()
    },
    "Merge"
  );
  return getLocalAccountEntity(localAccountClient, email);
}

async function listPasskeysForEmail(passkeyClient, emailInput) {
  const email = normalizeEmail(emailInput);
  if (!email) return [];
  const filter = `PartitionKey eq '${escapedFilterValue(email)}'`;
  const out = [];
  const iter = passkeyClient.listEntities({ queryOptions: { filter } });
  for await (const entity of iter) {
    const credentialId = asString(entity.credentialId || entity.rowKey);
    const publicKey = asString(entity.publicKey);
    if (!credentialId || !publicKey) continue;
    out.push(entity);
  }
  return out;
}

async function getPasskeyByCredentialId(passkeyClient, credentialIdInput) {
  const credentialId = asString(credentialIdInput);
  if (!credentialId) return null;
  const iter = passkeyClient.listEntities();
  for await (const entity of iter) {
    if (asString(entity.credentialId || entity.rowKey) === credentialId) return entity;
  }
  return null;
}

function passkeyEntityToCredential(entity) {
  return {
    id: asString(entity && (entity.credentialId || entity.rowKey)),
    publicKey: base64UrlToBytes(entity && entity.publicKey),
    counter: Number(entity && entity.counter) || 0,
    transports: parseJson(entity && entity.transportsJson, undefined)
  };
}

async function savePasskeyChallenge(challengeClient, partitionKey, emailInput, challenge, extra = {}) {
  const email = normalizeEmail(emailInput);
  if (!email) throw new Error("Email is required.");
  const now = new Date();
  await challengeClient.upsertEntity(
    {
      partitionKey,
      rowKey: email,
      email,
      challenge: asString(challenge),
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + PASSKEY_CHALLENGE_MAX_AGE_MS).toISOString(),
      ...extra
    },
    "Merge"
  );
}

async function consumePasskeyChallenge(challengeClient, partitionKey, emailInput) {
  const email = normalizeEmail(emailInput);
  if (!email) return null;
  let entity = null;
  try {
    entity = await challengeClient.getEntity(partitionKey, email);
  } catch {
    return null;
  }
  try {
    await challengeClient.deleteEntity(partitionKey, email);
  } catch {}
  const expiresAtMs = Date.parse(asString(entity.expiresAt));
  const createdAtMs = Date.parse(asString(entity.createdAt));
  const expired = Number.isFinite(expiresAtMs)
    ? Date.now() > expiresAtMs
    : Number.isFinite(createdAtMs)
      ? Date.now() - createdAtMs > PASSKEY_CHALLENGE_MAX_AGE_MS
      : true;
  if (expired) return null;
  return entity;
}

function parseUserLocationIds(userEntity) {
  const parsed = parseJson(userEntity && userEntity.locationIdsJson, []);
  const out = [];
  const seen = new Set();
  for (const value of Array.isArray(parsed) ? parsed : []) {
    const id = sanitizeTenantId(asString(value));
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

// Public password resets must use stored membership, never an anonymous tenant hint.
function accountMailTenant(user) {
  if (!user || asBool(user.isSuperAdmin) || asBool(user.allLocations)) return "";
  const locations = parseUserLocationIds(user);
  const preferred = asString(user.defaultLocationId);
  if (preferred && (!locations.length || locations.includes(preferred))) return preferred;
  return locations.length === 1 ? locations[0] : "";
}

const WORKSPACE_ROLES = new Map([["user", "User"], ["admin", "Admin"], ["technician", "Technician"]]);

function workspaceRole(user) {
  const roles = parseUserRoles(user);
  if (roles.includes("technician")) return "technician";
  return roles.includes("admin") || asBool(user?.isSuperAdmin) ? "admin" : "user";
}

function roleAssignment(user, role, tenantId) {
  if (role === "technician") {
    // Pin portal access to this shop even if the account previously held wider grants.
    return {
      rolesJson: JSON.stringify(["authenticated", "technician"]),
      defaultLocationId: tenantId,
      ...(asBool(user?.allLocations) ? { allLocations: false, locationIdsJson: JSON.stringify([tenantId]) } : {})
    };
  }
  const roles = parseUserRoles(user).filter(value => value !== "admin" && value !== "technician");
  if (role === "admin") roles.push("admin");
  return { rolesJson: JSON.stringify(roles) };
}

function normalizeAreaAccessMap(value) {
  const parsed = typeof value === "string" ? parseJson(value, {}) : asObject(value);
  const out = {};
  for (const area of APP_ACCESS_AREAS) {
    if (!Object.prototype.hasOwnProperty.call(parsed, area)) continue;
    out[area] = parsed[area] !== false;
  }
  return out;
}

function parseUserAreaAccess(userEntity) {
  return normalizeAreaAccessMap(userEntity && userEntity.areaAccessJson);
}

function userIsRevoked(userEntity) {
  if (!userEntity || typeof userEntity !== "object") return false;
  if ([userEntity.accessRevoked, userEntity.disabled, userEntity.revoked].some(asBool)) return true;
  const status = asString(userEntity.status).toLowerCase();
  return status === "disabled" || status === "revoked";
}

function userCanManageTenant(userEntity, tenantId) {
  const normalizedTenantId = sanitizeTenantId(tenantId);
  if (!userEntity || !normalizedTenantId || userIsRevoked(userEntity) || workspaceRole(userEntity) !== "admin") return false;
  if (asBool(userEntity.isSuperAdmin) || asBool(userEntity.allLocations)) return true;
  return parseUserLocationIds(userEntity).includes(normalizedTenantId);
}

function userCanBeSeenInTenant(userEntity, tenantId) {
  const normalizedTenantId = sanitizeTenantId(tenantId);
  if (!normalizedTenantId) return false;
  if (asBool(userEntity && userEntity.allLocations)) return true;
  const locationIds = parseUserLocationIds(userEntity);
  if (!locationIds.length) return false;
  return locationIds.includes(normalizedTenantId);
}

function accountRestriction(actor, actorEmail, target, targetEmail) {
  if (actorEmail === targetEmail) return "self";
  if (asBool(target.isSuperAdmin)) return "super-admin";
  if (asBool(actor.isSuperAdmin) || asBool(actor.allLocations)) return "";
  const actorLocations = new Set(parseUserLocationIds(actor));
  if (asBool(target.allLocations) || parseUserLocationIds(target).some(id => !actorLocations.has(id))) return "other-locations";
  return "";
}

async function revokeUserSessions(connectionString, email) {
  const sessions = await getTableClient(connectionString, "authsessions");
  for await (const row of sessions.listEntities({ queryOptions: {
    filter: `PartitionKey eq 'v1' and email eq '${escapedFilterValue(email)}'`
  } })) {
    if (normalizeEmail(row.email) !== email) continue;
    try { await sessions.deleteEntity("v1", row.rowKey); }
    catch (error) { if (error.statusCode !== 404) throw error; }
  }
}

function buildDevUserEntity(principal, tenantIdHint) {
  const safeTenant = sanitizeTenantId(asString(tenantIdHint)) || "primary-location";
  const roles = normalizeRoleList(principal && principal.userRoles);
  const isAdmin = roles.includes("admin");
  return {
    email: normalizeEmail(principal && principal.email),
    displayName: asString(principal && principal.displayName) || normalizeEmail(principal && principal.email),
    isSuperAdmin: isAdmin,
    allLocations: isAdmin,
    rolesJson: JSON.stringify(roles),
    locationIdsJson: JSON.stringify([safeTenant]),
    defaultLocationId: safeTenant,
    emailVerified: true,
    status: "active",
    createdAt: new Date().toISOString()
  };
}

function buildConfiguredSuperAdminEntity(principal, allTenants) {
  const now = new Date().toISOString();
  const tenantList = Array.isArray(allTenants) ? allTenants : [];
  const locationIds = tenantList.map(item => sanitizeTenantId(item && item.id)).filter(Boolean);
  const defaultLocationId = locationIds[0] || "primary-location";
  return {
    partitionKey: USERS_PARTITION,
    rowKey: normalizeEmail(principal && principal.email),
    userId: asString((principal && principal.userId) || (principal && principal.email)),
    email: normalizeEmail(principal && principal.email),
    displayName: asString((principal && principal.displayName) || (principal && principal.email)),
    identityProvider: asString((principal && principal.identityProvider) || "unknown"),
    rolesJson: JSON.stringify(normalizeRoleList(["authenticated", "admin"])),
    isSuperAdmin: true,
    allLocations: true,
    defaultLocationId,
    locationIdsJson: JSON.stringify(locationIds.length ? locationIds : [defaultLocationId]),
    status: "active",
    accessRevoked: false,
    disabled: false,
    emailVerified: true,
    emailVerifiedAt: now,
    updatedAt: now,
    createdAt: now
  };
}

async function ensureConfiguredSuperAdminUser(userClient, principal, userEntity, allTenants) {
  if (!principalIsConfiguredSuperAdmin(principal)) return userEntity;
  const base = buildConfiguredSuperAdminEntity(principal, allTenants);
  const existing = userEntity && typeof userEntity === "object" ? userEntity : {};
  await userClient.upsertEntity(
    {
      ...base,
      createdAt: asString(existing.createdAt) || base.createdAt
    },
    "Merge"
  );
  return getUserEntity(userClient, principal.email);
}

function normalizeUserStatus(value) {
  const status = asString(value).toLowerCase();
  if (status === "active" || status === "invited" || status === "disabled") return status;
  return "active";
}

function buildUserLocations(userEntity, tenants) {
  const tenantList = Array.isArray(tenants) ? tenants : [];
  const allLocations = asBool(userEntity && userEntity.allLocations) || asBool(userEntity && userEntity.isSuperAdmin);
  const allowedIds = parseUserLocationIds(userEntity);
  const toLocation = item => ({ id: item.id, name: item.name });

  if (allLocations || !allowedIds.length) {
    return tenantList.map(toLocation);
  }

  const byId = new Map(tenantList.map(item => [item.id, item]));
  return allowedIds.map(id => {
    const item = byId.get(id);
    if (item) return toLocation(item);
    return { id, name: humanizeTenantId(id) };
  });
}

function pickDefaultLocation(userEntity, locations) {
  const normalized = sanitizeTenantId(asString(userEntity && userEntity.defaultLocationId));
  if (normalized && locations.some(item => item.id === normalized)) return normalized;
  return locations[0]?.id || "";
}

function pickBillingTenant(userEntity, allTenants, defaultLocationId, locations) {
  const tenantList = Array.isArray(allTenants) ? allTenants : [];
  if (!tenantList.length) return null;

  const byId = new Map(tenantList.map(item => [item.id, item]));
  if (defaultLocationId && byId.has(defaultLocationId)) return byId.get(defaultLocationId);

  const allLocations = asBool(userEntity && userEntity.allLocations) || asBool(userEntity && userEntity.isSuperAdmin);
  if (!allLocations) {
    const allowed = parseUserLocationIds(userEntity);
    for (const id of allowed) {
      if (byId.has(id)) return byId.get(id);
    }
  }

  const firstLocationId = Array.isArray(locations) ? asString(locations[0] && locations[0].id) : "";
  if (firstLocationId && byId.has(firstLocationId)) return byId.get(firstLocationId);
  return tenantList[0] || null;
}

function buildBillingProfileFromTenant(tenant, userEntity) {
  if (!getAuthRuntimeConfig().subscriptionBillingEnabled) {
    return { billingStatus: "complimentary", trialStartsAt: "", trialEndsAt: "",
      accessLocked: false, accessLockReason: "", planCycle: normalizePlanCycle(tenant?.planCycle) };
  }
  const billingStatus = normalizeBillingStatus(
    (tenant && tenant.billingStatus) || (userEntity && userEntity.billingStatus)
  );
  let trialStartsAt = asString(tenant && tenant.trialStartsAt) || asString(userEntity && userEntity.trialStartsAt);
  let trialEndsAt = asString(tenant && tenant.trialEndsAt) || asString(userEntity && userEntity.trialEndsAt);
  const planCycle = normalizePlanCycle(tenant && tenant.planCycle);

  if (!trialEndsAt && billingStatus === "trial") {
    const createdAtMs = Date.parse(asString(userEntity && userEntity.createdAt));
    if (Number.isFinite(createdAtMs)) {
      if (!trialStartsAt) trialStartsAt = new Date(createdAtMs).toISOString();
      trialEndsAt = new Date(createdAtMs + (7 * 24 * 60 * 60 * 1000)).toISOString();
    }
  }

  const trialEndsMs = Date.parse(trialEndsAt);
  const trialExpired = Number.isFinite(trialEndsMs) ? Date.now() > trialEndsMs : false;
  const accessLocked = !billingStatusAllowsAccess(billingStatus) && trialExpired;
  const accessLockReason = accessLocked
    ? `Trial expired on ${new Date(trialEndsMs).toISOString().slice(0, 10)}. Add billing to continue.`
    : "";

  return {
    billingStatus,
    trialStartsAt,
    trialEndsAt,
    accessLocked,
    accessLockReason,
    planCycle
  };
}

function buildMeResponse(principal, userEntity, allTenants, canBootstrap) {
  if (!userEntity) {
    if (principalIsConfiguredSuperAdmin(principal)) {
      const locations = (Array.isArray(allTenants) ? allTenants : []).map(item => ({ id: item.id, name: item.name }));
      return {
        ok: true,
        canBootstrap: false,
        profile: {
          email: asString(principal && principal.email),
          displayName: asString(principal && principal.displayName || principal && principal.email),
          isSuperAdmin: true,
          roles: normalizeRoleList(["authenticated", "admin"]),
          defaultLocationId: locations[0]?.id || "",
          locations,
          emailVerified: true,
          billingStatus: "active",
          trialStartsAt: "",
          trialEndsAt: "",
          accessLocked: false,
          accessLockReason: "",
          planCycle: "monthly"
        },
        locations: allTenants,
        principal: {
          userId: asString(principal && principal.userId),
          email: asString(principal && principal.email),
          displayName: asString(principal && principal.displayName),
          identityProvider: asString(principal && principal.identityProvider)
        }
      };
    }

    return {
      ok: true,
      canBootstrap: !!canBootstrap,
      profile: null,
      locations: allTenants,
      principal: {
        userId: asString(principal && principal.userId),
        email: asString(principal && principal.email),
        displayName: asString(principal && principal.displayName),
        identityProvider: asString(principal && principal.identityProvider)
      }
    };
  }

  const technician = workspaceRole(userEntity) === "technician";
  const isSuperAdmin = !technician && (asBool(userEntity.isSuperAdmin) || principalIsConfiguredSuperAdmin(principal));
  const effectiveUserEntity = isSuperAdmin
    ? { ...userEntity, isSuperAdmin: true, allLocations: true }
    : userEntity;
  const roles = parseUserRoles(effectiveUserEntity);
  const locations = buildUserLocations(effectiveUserEntity, allTenants)
    .filter(item => !technician || item.id === userEntity.defaultLocationId);
  const defaultLocationId = pickDefaultLocation(effectiveUserEntity, locations);
  const billingTenant = pickBillingTenant(effectiveUserEntity, allTenants, defaultLocationId, locations);
  const billingProfile = isSuperAdmin
    ? {
        billingStatus: "active",
        trialStartsAt: "",
        trialEndsAt: "",
        accessLocked: false,
        accessLockReason: "",
        planCycle: "monthly"
      }
    : buildBillingProfileFromTenant(billingTenant, effectiveUserEntity);
  const accessRevoked = userIsRevoked(effectiveUserEntity) ||
    (technician && !parseUserLocationIds(userEntity).includes(defaultLocationId));
  const accessLockReason = accessRevoked
    ? "Your account access has been removed. Contact your workspace admin."
    : billingProfile.accessLockReason;

  return {
    ok: true,
    canBootstrap: !!canBootstrap,
    profile: {
      email: normalizeEmail(userEntity.email || principal.email),
      displayName: asString(userEntity.displayName || principal.displayName || principal.email),
      isSuperAdmin,
      roles: isSuperAdmin ? normalizeRoleList([...roles, "admin"]) : roles,
      areaAccess: technician ? Object.fromEntries(APP_ACCESS_AREAS.map(area => [area, false]))
        : isSuperAdmin || roles.includes("admin") ? {} : parseUserAreaAccess(effectiveUserEntity),
      defaultLocationId,
      locations,
      emailVerified: asBool(userEntity.emailVerified) || !!asString(userEntity.emailVerifiedAt),
      billingStatus: billingProfile.billingStatus,
      trialStartsAt: billingProfile.trialStartsAt,
      trialEndsAt: billingProfile.trialEndsAt,
      accessLocked: accessRevoked || billingProfile.accessLocked,
      accessLockReason,
      planCycle: billingProfile.planCycle
    },
    locations: technician ? locations : allTenants,
    principal: {
      userId: asString(principal && principal.userId),
      email: asString(principal && principal.email),
      displayName: asString(principal && principal.displayName),
      identityProvider: asString(principal && principal.identityProvider)
    }
  };
}

function json(status, body) {
  return {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "private, no-store"
    },
    body
  };
}

function jsonWithHeaders(status, body, extraHeaders) {
  return {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "private, no-store",
      ...(extraHeaders || {})
    },
    body
  };
}

async function issueEmailVerificationToken(tokenClient, payload) {
  const token = randomUUID().replace(/-/g, "");
  const now = new Date();
  const expiresAt = new Date(now.getTime() + VERIFY_TOKEN_MAX_AGE_MS);
  await tokenClient.upsertEntity(
    {
      partitionKey: EMAIL_VERIFICATIONS_PARTITION,
      rowKey: token,
      email: normalizeEmail(payload.email),
      userId: asString(payload.userId),
      locationId: sanitizeTenantId(asString(payload.locationId)),
      locationName: asString(payload.locationName),
      createdAt: now.toISOString(),
      expiresAt: expiresAt.toISOString(),
      consumedAt: ""
    },
    "Merge"
  );
  return token;
}

async function sendVerificationEmail(context, payload) {
  const display = asString(payload.displayName || payload.email);
  const firstName = display.split(/\s+/).filter(Boolean)[0] || "there";
  const subject = `Verify your Pathflow email for ${asString(payload.locationName || "your workspace")}`;
  const text = [
    `Hi ${firstName},`,
    "",
    "Please verify your email address to activate your Pathflow account.",
    payload.verifyUrl,
    "",
    "If you did not request this setup, you can ignore this message."
  ].join("\n");
  const htmlMarkup = [
    `<p>Hi ${firstName},</p>`,
    `<p>Please verify your email address to activate your Pathflow account.</p>`,
    `<p><a href="${payload.verifyUrl}">Verify email</a></p>`,
    `<p>If you did not request this setup, you can ignore this message.</p>`
  ].join("");
  await sendTransactionalEmail(context, {
    tenantId: payload.tenantId,
    to: payload.email,
    subject,
    text,
    html: htmlMarkup
  });
}

async function sendWelcomeEmail(context, payload) {
  const display = asString(payload.displayName || payload.email);
  const firstName = display.split(/\s+/).filter(Boolean)[0] || "there";
  const workspaceName = asString(payload.locationName || "your workspace");
  const subject = `Welcome to Pathflow - ${workspaceName}`;
  const text = [
    `Hi ${firstName},`,
    "",
    `Welcome to Pathflow. ${workspaceName} is ready to use.`,
    "",
    "You can now sign in and start managing leads, scheduling, and communication."
  ].join("\n");
  const htmlMarkup = [
    `<p>Hi ${firstName},</p>`,
    `<p>Welcome to Pathflow. <strong>${workspaceName}</strong> is ready to use.</p>`,
    `<p>You can now sign in and start managing leads, scheduling, and communication.</p>`
  ].join("");
  await sendTransactionalEmail(context, {
    tenantId: payload.tenantId,
    to: payload.email,
    subject,
    text,
    html: htmlMarkup
  });
}

function buildPasswordResetUrl(req, token) {
  const base = buildVerifyBaseUrl(req);
  const login = new URL("/login", `${base}/`);
  login.hash = `reset_${token}`;
  return login.toString();
}

function buildInviteLoginUrl(req, payload) {
  const base = buildVerifyBaseUrl(req);
  const tenantId = sanitizeTenantId(asString(payload && payload.tenantId));
  const email = normalizeEmail(payload && payload.email);
  const redirectTarget = payload.role === "technician"
    ? `/job-portal?shop=${encodeURIComponent(tenantId)}`
    : tenantId ? `/register?tenantId=${encodeURIComponent(tenantId)}&invited=1` : "/register?invited=1";
  const login = new URL("/login", `${base}/`);
  login.searchParams.set("redirect", redirectTarget);
  if (email) login.searchParams.set("email", email);
  return login.toString();
}

function buildInviteSignupUrl(req, payload) {
  const base = buildVerifyBaseUrl(req);
  const tenantId = sanitizeTenantId(asString(payload && payload.tenantId));
  const email = normalizeEmail(payload && payload.email);
  const signup = new URL("/signup", `${base}/`);
  signup.searchParams.set("redirect", "/dashboard");
  signup.searchParams.set("invited", "1");
  if (tenantId) signup.searchParams.set("tenantId", tenantId);
  if (email) signup.searchParams.set("email", email);
  return signup.toString();
}

function inviteEmailMarkup(payload) {
  const workspaceName = asString(payload.workspaceName || payload.tenantId || "your workspace");
  const role = asString(payload.role || "user");
  const loginUrl = asString(payload.loginUrl);
  const signupUrl = asString(payload.signupUrl);
  const firstName = asString(payload.firstName || "there");
  const lines = [
    `Hi ${firstName},`,
    "",
    `You were invited to join Pathflow for ${workspaceName} as ${role}.`,
    "",
    `Set password + join: ${signupUrl}`,
    "This link works once and expires in 72 hours (3 days).",
    `Already set up? Sign in: ${loginUrl}`,
    "",
    "If your workspace uses Microsoft or Google sign-in, use that option on the login screen.",
    "If your workspace uses email/password, set your password first, then sign in."
  ];

  const html = [
    `<p>Hi ${firstName},</p>`,
    `<p>You were invited to join <strong>Pathflow</strong> for <strong>${workspaceName}</strong> as <strong>${role}</strong>.</p>`,
    `<p><a href="${signupUrl}" style="display:inline-block;background:#1d4ed8;color:#fff;text-decoration:none;padding:10px 14px;border-radius:6px;font-weight:600;">Set password & join</a></p>`,
    `<p>This link works once and expires in 72 hours (3 days).</p>`,
    `<p><a href="${loginUrl}" style="display:inline-block;background:#0f172a;color:#fff;text-decoration:none;padding:10px 14px;border-radius:6px;font-weight:600;border:1px solid #334155;">Already set up? Sign in</a></p>`,
    `<p style="color:#64748b;">If your workspace uses Microsoft or Google sign-in, use that option on the login screen.<br/>If your workspace uses email/password, set your password first, then sign in.</p>`
  ].join("");

  return {
    text: lines.join("\n"),
    html
  };
}

async function sendPasswordResetEmail(context, req, payload) {
  const email = normalizeEmail(payload && payload.email);
  if (!email) return false;
  const token = payload.token || await issuePasswordReset(
    await getTableClient(asString(process.env.STORAGE_CONNECTION_STRING), "authpasswordresets"), email
  );
  const resetUrl = buildPasswordResetUrl(req, token);
  const display = asString(payload && payload.displayName || email);
  const firstName = display.split(/\s+/).filter(Boolean)[0] || "there";
  const workspaceName = asString(payload && payload.workspaceName || "your Pathflow workspace");
  const subject = `Pathflow password reset for ${workspaceName}`;
  const text = [
    `Hi ${firstName},`,
    "",
    `A password reset was requested for your ${workspaceName} account.`,
    `Reset your password here: ${resetUrl}`,
    "",
    "If you did not request this, you can ignore this email."
  ].join("\n");
  const htmlMarkup = [
    `<p>Hi ${firstName},</p>`,
    `<p>A password reset was requested for your <strong>${workspaceName}</strong> account.</p>`,
    `<p><a href="${resetUrl}">Reset password</a></p>`,
    `<p>If you did not request this, you can ignore this email.</p>`
  ].join("");
  return sendTransactionalEmail(context, {
    tenantId: payload.tenantId,
    to: email,
    subject,
    text,
    html: htmlMarkup
  });
}

async function listWorkspaceUsers(userClient, tenantId, connectionString, actor, actorEmail) {
  const out = [];
  const grants = await listStaff(await getTableClient(connectionString, STAFF_TABLE), tenantId);
  const filter = `PartitionKey eq '${escapedFilterValue(USERS_PARTITION)}'`;
  const iter = userClient.listEntities({ queryOptions: { filter } });
  for await (const entity of iter) {
    if (!userCanBeSeenInTenant(entity, tenantId)) continue;
    const email = normalizeEmail(entity.email || entity.rowKey);
    if (!email) continue;
    const grant = grants.get(email);
    const role = workspaceRole(entity);
    out.push({
      id: email,
      name: asString(entity.displayName || email),
      email,
      role,
      status: userIsRevoked(entity) ? "disabled" : normalizeUserStatus(entity.status),
      areaAccess: parseUserAreaAccess(entity),
      accountRestriction: accountRestriction(actor, actorEmail, entity, email),
      ...(grant?.active === true ? { technician: grant.role === "tech", foreman: grant.role === "foreman" } : {})
    });
  }
  out.sort((a, b) => a.name.localeCompare(b.name) || a.email.localeCompare(b.email));
  return out;
}

async function handleVerifyEmailRequest(context, req, clients) {
  const token = asString(readQueryParam(req, "token"));
  if (!token) {
    context.res = html(400, renderVerifyPage("Missing token", "This verification link is missing a token.", "error"));
    return;
  }

  let tokenEntity = null;
  try {
    tokenEntity = await clients.tokenClient.getEntity(EMAIL_VERIFICATIONS_PARTITION, token);
  } catch {
    tokenEntity = null;
  }
  if (!tokenEntity) {
    context.res = html(400, renderVerifyPage("Invalid link", "The verification link is invalid or no longer available.", "error"));
    return;
  }

  const email = normalizeEmail(tokenEntity.email);
  if (!email) {
    context.res = html(400, renderVerifyPage("Invalid link", "The verification token is missing email details.", "error"));
    return;
  }

  const now = Date.now();
  const expiresAtMs = Date.parse(asString(tokenEntity.expiresAt));
  const createdAtMs = Date.parse(asString(tokenEntity.createdAt));
  const isExpired = Number.isFinite(expiresAtMs)
    ? now > expiresAtMs
    : Number.isFinite(createdAtMs)
      ? now - createdAtMs > VERIFY_TOKEN_MAX_AGE_MS
      : false;
  if (isExpired) {
    context.res = html(410, renderVerifyPage("Link expired", "This verification link has expired. Request a new verification email.", "error"));
    return;
  }

  const userEntity = await getUserEntity(clients.userClient, email);
  if (!userEntity) {
    context.res = html(404, renderVerifyPage("User not found", "The account associated with this link was not found.", "error"));
    return;
  }

  const consumedAt = asString(tokenEntity.consumedAt);
  const alreadyVerified = asBool(userEntity.emailVerified) || !!asString(userEntity.emailVerifiedAt);
  const nowIso = new Date().toISOString();

  if (!consumedAt) {
    await clients.tokenClient.upsertEntity(
      {
        partitionKey: EMAIL_VERIFICATIONS_PARTITION,
        rowKey: token,
        consumedAt: nowIso,
        updatedAt: nowIso
      },
      "Merge"
    );
  }

  if (!alreadyVerified) {
    await clients.userClient.upsertEntity(
      {
        partitionKey: USERS_PARTITION,
        rowKey: email,
        emailVerified: true,
        emailVerifiedAt: nowIso,
        updatedAt: nowIso
      },
      "Merge"
    );

    await sendWelcomeEmail(context, {
      tenantId: tokenEntity.locationId,
      email,
      displayName: asString(userEntity.displayName || email),
      locationName: asString(tokenEntity.locationName || humanizeTenantId(tokenEntity.locationId))
    });
  }

  if (alreadyVerified || consumedAt) {
    context.res = html(200, renderVerifyPage("Email already verified", "Your email was already verified. You can return to the app and continue.", "warn"));
    return;
  }

  context.res = html(200, renderVerifyPage("Email verified", "Thanks - your email has been verified. You can return to the app now.", "ok"));
}

module.exports = async function (context, req) {
  const method = asString(req && req.method).toUpperCase() || "GET";
  const opFromQuery = asString(readQueryParam(req, "op")).toLowerCase();
  const scopeFromQuery = asString(readQueryParam(req, "scope")).toLowerCase();
  if (method === "OPTIONS") {
    context.res = { status: 204 };
    return;
  }

  if (method === "GET" && opFromQuery === "auth-config") {
    context.res = json(200, {
      ok: true,
      config: getAuthRuntimeConfig()
    });
    return;
  }

  try {
    const connectionString = asString(process.env.STORAGE_CONNECTION_STRING);
    if (!connectionString && !isSqlBackendEnabled()) {
      context.res = json(503, { ok: false, error: "Sign-in storage is temporarily unavailable." });
      return;
    }

    if (method === "GET" && opFromQuery === "verify-email") {
      const userClient = await getTableClient(connectionString, USERS_TABLE);
      const tokenClient = await getTableClient(connectionString, EMAIL_VERIFICATIONS_TABLE);
      await handleVerifyEmailRequest(context, req, { userClient, tokenClient });
      return;
    }

    if (method === "POST") {
      const anonymousBody = asObject(req && req.body);
      const anonymousOp = asString(anonymousBody.op).toLowerCase();

      if (anonymousOp === "passkey-authentication-options") {
        const authConfig = getAuthRuntimeConfig();
        if (!authConfig.localPasswordEnabled && !isLocalDevelopmentRequest(req)) {
          context.res = json(403, { ok: false, error: "Email/password authentication is disabled." });
          return;
        }
        const email = normalizeEmail(anonymousBody.email);
        if (!isValidEmail(email)) {
          context.res = json(400, { ok: false, error: "Enter a valid email address." });
          return;
        }

        const passkeyClient = await getTableClient(connectionString, PASSKEYS_TABLE);
        const challengeClient = await getTableClient(connectionString, PASSKEY_CHALLENGES_TABLE);
        const passkeys = await listPasskeysForEmail(passkeyClient, email);
        if (!passkeys.length) {
          context.res = json(404, { ok: false, error: "No passkey is set for this account yet." });
          return;
        }

        const options = await generateAuthenticationOptions({
          rpID: passkeyRpId(req),
          allowCredentials: passkeys.map(item => ({
            id: asString(item.credentialId || item.rowKey),
            transports: parseJson(item.transportsJson, undefined)
          })),
          userVerification: "required",
          timeout: 60000
        });
        await savePasskeyChallenge(challengeClient, PASSKEY_AUTHENTICATION_PARTITION, email, options.challenge);
        context.res = json(200, { ok: true, options });
        return;
      }

      if (anonymousOp === "passkey-authentication-verify") {
        const authConfig = getAuthRuntimeConfig();
        if (!authConfig.localPasswordEnabled && !isLocalDevelopmentRequest(req)) {
          context.res = json(403, { ok: false, error: "Email/password authentication is disabled." });
          return;
        }
        const email = normalizeEmail(anonymousBody.email);
        const response = asObject(anonymousBody.response);
        const responseCredentialId = asString(response.id || response.rawId);
        if (!isValidEmail(email) || !responseCredentialId) {
          context.res = json(400, { ok: false, error: "Email and passkey response are required." });
          return;
        }

        const passkeyClient = await getTableClient(connectionString, PASSKEYS_TABLE);
        const challengeClient = await getTableClient(connectionString, PASSKEY_CHALLENGES_TABLE);
        const passkey = await getPasskeyByCredentialId(passkeyClient, responseCredentialId);
        if (!passkey || normalizeEmail(passkey.email) !== email) {
          context.res = json(401, { ok: false, error: "Passkey verification failed." });
          return;
        }
        const challenge = await consumePasskeyChallenge(challengeClient, PASSKEY_AUTHENTICATION_PARTITION, email);
        if (!challenge) {
          context.res = json(400, { ok: false, error: "Passkey challenge expired. Try again." });
          return;
        }

        let verification;
        try {
          verification = await verifyAuthenticationResponse({
            response,
            expectedChallenge: asString(challenge.challenge),
            expectedOrigin: requestOrigin(req),
            expectedRPID: passkeyRpId(req),
            credential: passkeyEntityToCredential(passkey),
            requireUserVerification: true
          });
        } catch (err) {
          context.log.warn("Passkey authentication verification failed", String((err && err.message) || err));
          context.res = json(401, { ok: false, error: "Passkey verification failed." });
          return;
        }
        if (!verification || !verification.verified) {
          context.res = json(401, { ok: false, error: "Passkey verification failed." });
          return;
        }

        const now = new Date().toISOString();
        await passkeyClient.upsertEntity(
          {
            partitionKey: normalizeEmail(passkey.email),
            rowKey: asString(passkey.credentialId || passkey.rowKey),
            counter: Number(verification.authenticationInfo && verification.authenticationInfo.newCounter) || Number(passkey.counter) || 0,
            lastUsedAt: now,
            updatedAt: now
          },
          "Merge"
        );

        const userClient = await getTableClient(connectionString, USERS_TABLE);
        const userEntity = await getUserEntity(userClient, email);
        if (userIsRevoked(userEntity)) {
          context.res = json(403, { ok: false, error: "Your account access has been removed. Contact your workspace admin." });
          return;
        }
        const roles = userEntity ? parseUserRoles(userEntity) : normalizeRoleList(["authenticated"]);
        if (userEntity?.status === "invited") await userClient.upsertEntity({
          partitionKey: USERS_PARTITION, rowKey: email, status: "active", updatedAt: new Date().toISOString()
        }, "Merge");
        const session = await issueSession({
          userId: asString((userEntity && userEntity.userId) || email),
          email,
          displayName: asString((userEntity && userEntity.displayName) || passkey.displayName || email),
          identityProvider: "app-passkey",
          userRoles: roles
        });
        context.res = jsonWithHeaders(200, {
          ok: true,
          session: {
            expiresAt: session.expiresAt,
            identityProvider: "app-passkey"
          }
        }, {
          "set-cookie": createSessionCookie(session.token)
        });
        return;
      }

      if (anonymousOp === "password-signup") {
        if (readAuthEnvBool("AUTH_PASSWORD_SIGNUP_DISABLED")) {
          context.res = json(403, { ok: false, error: "This workspace uses provisioned accounts." });
          return;
        }
        const authConfig = getAuthRuntimeConfig();
        if (!authConfig.localPasswordEnabled && !isLocalDevelopmentRequest(req)) {
          context.res = json(403, { ok: false, error: "Email/password authentication is disabled." });
          return;
        }
        const email = normalizeEmail(anonymousBody.email);
        const password = asString(anonymousBody.password);
        const displayName = asString(anonymousBody.displayName);
        const phone = normalizePhone(anonymousBody.phone);
        if (!isValidEmail(email)) {
          context.res = json(400, { ok: false, error: "Enter a valid email address." });
          return;
        }
        if (displayName.length < 2) {
          context.res = json(400, { ok: false, error: "Enter your full name." });
          return;
        }
        if (phone.length < 10) {
          context.res = json(400, { ok: false, error: "Enter a valid phone number." });
          return;
        }
        if (password.length < 8) {
          context.res = json(400, { ok: false, error: "Password must be at least 8 characters." });
          return;
        }

        const userClient = await getTableClient(connectionString, USERS_TABLE);
        const localAccountClient = await getTableClient(connectionString, LOCAL_ACCOUNTS_TABLE);
        const existingAccount = await getLocalAccountEntity(localAccountClient, email);
        const userEntity = await getUserEntity(userClient, email);
        if (existingAccount || userEntity) {
          context.res = json(409, { ok: false, error: "An account with this email already exists. Sign in or use the password reset link." });
          return;
        }

        await upsertLocalAccount(localAccountClient, {
          email,
          password,
          displayName,
          phone
        });

        if (userIsRevoked(userEntity)) {
          context.res = json(403, { ok: false, error: "Your account access has been removed. Contact your workspace admin." });
          return;
        }
        const roles = userEntity ? parseUserRoles(userEntity) : normalizeRoleList(["authenticated"]);
        const session = await issueSession({
          userId: asString((userEntity && userEntity.userId) || email),
          email,
          displayName: displayName || email,
          identityProvider: "app-password",
          userRoles: roles
        });
        context.res = jsonWithHeaders(200, {
          ok: true,
          session: {
            expiresAt: session.expiresAt,
            identityProvider: "app-password"
          }
        }, {
          "set-cookie": createSessionCookie(session.token)
        });
        return;
      }

      if (anonymousOp === "password-login") {
        const authConfig = getAuthRuntimeConfig();
        if (!authConfig.localPasswordEnabled && !isLocalDevelopmentRequest(req)) {
          context.res = json(403, { ok: false, error: "Email/password authentication is disabled." });
          return;
        }
        const email = normalizeEmail(anonymousBody.email);
        const password = asString(anonymousBody.password);
        if (!isValidEmail(email) || !password) {
          context.res = json(400, { ok: false, error: "Email and password are required." });
          return;
        }
        const localAccountClient = await getTableClient(connectionString, LOCAL_ACCOUNTS_TABLE);
        const account = await getLocalAccountEntity(localAccountClient, email);
        if (!account || !verifyPassword(password, account)) {
          context.res = json(401, { ok: false, error: "Invalid email or password." });
          return;
        }
        if (asString(account.status).toLowerCase() === "disabled") {
          context.res = json(403, { ok: false, error: "This account has been disabled." });
          return;
        }

        const userClient = await getTableClient(connectionString, USERS_TABLE);
        const userEntity = await getUserEntity(userClient, email);
        if (userIsRevoked(userEntity)) {
          context.res = json(403, { ok: false, error: "Your account access has been removed. Contact your workspace admin." });
          return;
        }
        const roles = userEntity ? parseUserRoles(userEntity) : normalizeRoleList(["authenticated"]);
        const session = await issueSession({
          userId: asString((userEntity && userEntity.userId) || email),
          email,
          displayName: asString((account && account.displayName) || email),
          identityProvider: "app-password",
          userRoles: roles
        });
        context.res = jsonWithHeaders(200, {
          ok: true,
          session: {
            expiresAt: session.expiresAt,
            identityProvider: "app-password"
          }
        }, {
          "set-cookie": createSessionCookie(session.token)
        });
        return;
      }

      if (anonymousOp === "logout") {
        await revokeSession(req);
        context.res = jsonWithHeaders(200, { ok: true }, {
          "set-cookie": clearSessionCookie()
        });
        return;
      }

      if (anonymousOp === "reset-password") {
        if (!getAuthRuntimeConfig().localPasswordEnabled && !isLocalDevelopmentRequest(req)) {
          context.res = json(403, { ok: false, error: "Email/password authentication is disabled." });
          return;
        }
        const password = asString(anonymousBody.password);
        if (password.length < 8 || password.length > 1024) {
          context.res = json(400, { ok: false, error: "Use a password between 8 and 1024 characters." });
          return;
        }
        const email = await claimPasswordReset(await getTableClient(connectionString, "authpasswordresets"), asString(anonymousBody.token));
        if (!email) {
          context.res = json(400, { ok: false, error: "This password reset link is invalid or expired. Request a new link." });
          return;
        }
        const users = await getTableClient(connectionString, USERS_TABLE);
        const user = await getUserEntity(users, email);
        if (userIsRevoked(user)) {
          context.res = json(403, { ok: false, error: "Your account access has been removed. Contact your workspace admin." });
          return;
        }
        const accounts = await getTableClient(connectionString, LOCAL_ACCOUNTS_TABLE);
        const account = await getLocalAccountEntity(accounts, email);
        if (asString(account?.status).toLowerCase() === "disabled" || (!account && !user)) {
          context.res = json(403, { ok: false, error: "Contact your workspace admin to restore this account." });
          return;
        }
        const sessions = await getTableClient(connectionString, "authsessions");
        // Revoke prior sessions before changing the credential, so a partial
        // storage failure cannot leave an earlier session authorized.
        for await (const session of sessions.listEntities({ queryOptions: {
          filter: `PartitionKey eq 'v1' and email eq '${escapedFilterValue(email)}'`
        } })) await sessions.deleteEntity("v1", session.rowKey);
        await upsertLocalAccount(accounts, {
          email, password, displayName: account?.displayName || user?.displayName || email, phone: account?.phone || user?.phone
        });
        if (user?.status === "invited") await users.upsertEntity({
          partitionKey: USERS_PARTITION, rowKey: email, status: "active", emailVerified: true,
          emailVerifiedAt: new Date().toISOString()
        }, "Merge");
        context.res = jsonWithHeaders(200, { ok: true, message: "Password saved. Sign in with your new password." }, {
          "set-cookie": clearSessionCookie()
        });
        return;
      }

      if (anonymousOp === "request-password-reset") {
        const userClient = await getTableClient(connectionString, USERS_TABLE);
        const tenantClient = await getTableClient(connectionString, TENANTS_TABLE);
        const localAccountClient = await getTableClient(connectionString, LOCAL_ACCOUNTS_TABLE);
        const targetEmail = normalizeEmail(anonymousBody.email);
        if (targetEmail) {
          const targetUser = await getUserEntity(userClient, targetEmail);
          const localAccount = targetUser ? null : await getLocalAccountEntity(localAccountClient, targetEmail);
          if (targetUser || localAccount) {
            const token = await issuePasswordReset(await getTableClient(connectionString, "authpasswordresets"), targetEmail);
            const targetTenantId = accountMailTenant(targetUser);
            let workspaceName = "your Pathflow workspace";
            if (targetTenantId) {
              try {
                const tenant = await tenantClient.getEntity(TENANTS_PARTITION, targetTenantId);
                workspaceName = asString(tenant.name || workspaceName);
              } catch {}
            }
            await sendPasswordResetEmail(context, req, {
              tenantId: targetTenantId,
              token,
              email: targetEmail,
              displayName: asString((targetUser && targetUser.displayName) || (localAccount && localAccount.displayName) || targetEmail),
              workspaceName
            });
          }
        }
        context.res = json(200, {
          ok: true,
          message: "If that account exists, a password reset email has been sent."
        });
        return;
      }
    }

    const principal = await resolveAuthPrincipal(req);
    if (!principal) {
      const allowAnonymousProfileProbe = method === "GET" && (
        scopeFromQuery === "me" ||
        (isLocalRequest(req) && !scopeFromQuery)
      );
      if (allowAnonymousProfileProbe) {
        context.res = json(200, {
          ok: false,
          error: "Not authenticated.",
          principal: null,
          profile: null,
          roles: [],
          canBootstrap: false
        });
        return;
      }
      context.res = json(401, { ok: false, error: "Not authenticated." });
      return;
    }

    const userClient = await getTableClient(connectionString, USERS_TABLE);
    const tenantClient = await getTableClient(connectionString, TENANTS_TABLE);

    if (method === "GET") {
      const scope = asString(readQueryParam(req, "scope")).toLowerCase();
      const tenantHint = sanitizeTenantId(readHeader(req && req.headers, "x-tenant-id")) ||
        sanitizeTenantId(asString(readQueryParam(req, "tenantId")));
      const storedUserEntity = await getUserEntity(userClient, principal.email);
      const allTenants = await listTenants(tenantClient);
      let userEntity = await ensureConfiguredSuperAdminUser(userClient, principal, storedUserEntity, allTenants);
      const isDevPrincipal = asString(principal.identityProvider).toLowerCase() === "dev-local";
      if (!userEntity && isDevPrincipal) {
        userEntity = buildDevUserEntity(principal, tenantHint);
      }
      if (userEntity?.status === "invited") {
        // Only activate the invitation. A concurrent access change must keep its role.
        const activation = { partitionKey: USERS_PARTITION, rowKey: principal.email,
          status: "active", updatedAt: new Date().toISOString() };
        await userClient.upsertEntity(activation, "Merge");
        userEntity = { ...userEntity, ...activation };
      }
      const canBootstrap = !storedUserEntity && !principalIsConfiguredSuperAdmin(principal);

      if (scope === "users") {
        if (!userEntity) {
          context.res = json(403, { ok: false, error: "Admin access is required." });
          return;
        }
        const tenantId = sanitizeTenantId(readHeader(req && req.headers, "x-tenant-id")) ||
          sanitizeTenantId(asString(readQueryParam(req, "tenantId"))) ||
          pickDefaultLocation(userEntity, buildUserLocations(userEntity, allTenants));
        if (!tenantId) {
          context.res = json(400, { ok: false, error: "A tenant id is required." });
          return;
        }
        if (!userCanManageTenant(userEntity, tenantId)) {
          context.res = json(403, { ok: false, error: "You do not have access to manage users for this location." });
          return;
        }
        const users = await listWorkspaceUsers(userClient, tenantId, connectionString, userEntity, normalizeEmail(principal.email));
        context.res = json(200, { ok: true, items: users, tenantId });
        return;
      }

      const profile = buildMeResponse(principal, userEntity, allTenants, canBootstrap);
      if (principal.source === "swa" && !userIsRevoked(userEntity)) {
        const session = await issueSession({ ...principal, userRoles: profile.profile?.roles || ["authenticated"] });
        context.res = jsonWithHeaders(200, profile, { "set-cookie": createSessionCookie(session.token) });
      } else {
        context.res = json(200, profile);
      }
      return;
    }

    if (method !== "POST") {
      context.res = json(405, { ok: false, error: "Method not allowed." });
      return;
    }

    const body = asObject(req && req.body);
    const op = asString(body.op).toLowerCase();
    const supportedOps = new Set([
      "bootstrap",
      "update-billing",
      "passkey-registration-options",
      "passkey-registration-verify",
      "invite-user",
      "update-user-access",
      "set-user-status",
      "remove-user-access",
      "delete-user",
      "reset-user-password",
      "change-my-password"
    ]);
    if (!supportedOps.has(op)) {
      context.res = json(400, { ok: false, error: "Unsupported operation." });
      return;
    }

    const tenantHint = sanitizeTenantId(readHeader(req && req.headers, "x-tenant-id")) ||
      sanitizeTenantId(asString(body.tenantId));
    const storedUserEntity = await getUserEntity(userClient, principal.email);
    const allTenants = await listTenants(tenantClient);
    let userEntity = await ensureConfiguredSuperAdminUser(userClient, principal, storedUserEntity, allTenants);
    const isDevPrincipal = asString(principal.identityProvider).toLowerCase() === "dev-local";
    if (!userEntity && isDevPrincipal) {
      userEntity = buildDevUserEntity(principal, tenantHint);
    }

    if (workspaceRole(userEntity) === "technician" &&
        !["change-my-password", "passkey-registration-options", "passkey-registration-verify"].includes(op)) {
      context.res = json(403, { ok: false, error: "Technician access is limited to the Job Portal." });
      return;
    }

    if (op === "passkey-registration-options") {
      const authConfig = getAuthRuntimeConfig();
      if (!authConfig.localPasswordEnabled && !isLocalDevelopmentRequest(req)) {
        context.res = json(403, { ok: false, error: "Email/password authentication is disabled." });
        return;
      }
      const email = normalizeEmail(principal.email);
      const passkeyClient = await getTableClient(connectionString, PASSKEYS_TABLE);
      const challengeClient = await getTableClient(connectionString, PASSKEY_CHALLENGES_TABLE);
      const existing = await listPasskeysForEmail(passkeyClient, email);
      const options = await generateRegistrationOptions({
        rpName: passkeyRpName(),
        rpID: passkeyRpId(req),
        userName: email,
        userID: Buffer.from(email, "utf8"),
        userDisplayName: asString((userEntity && userEntity.displayName) || principal.displayName || email),
        attestationType: "none",
        timeout: 60000,
        excludeCredentials: existing.map(item => ({
          id: asString(item.credentialId || item.rowKey),
          transports: parseJson(item.transportsJson, undefined)
        })),
        authenticatorSelection: {
          authenticatorAttachment: "platform",
          residentKey: "required",
          requireResidentKey: true,
          userVerification: "required"
        }
      });
      await savePasskeyChallenge(challengeClient, PASSKEY_REGISTRATION_PARTITION, email, options.challenge, {
        userId: asString((userEntity && userEntity.userId) || principal.userId || email),
        displayName: asString((userEntity && userEntity.displayName) || principal.displayName || email)
      });
      context.res = json(200, { ok: true, options });
      return;
    }

    if (op === "passkey-registration-verify") {
      const authConfig = getAuthRuntimeConfig();
      if (!authConfig.localPasswordEnabled && !isLocalDevelopmentRequest(req)) {
        context.res = json(403, { ok: false, error: "Email/password authentication is disabled." });
        return;
      }
      const email = normalizeEmail(principal.email);
      const response = asObject(body.response);
      if (!response || !asString(response.id || response.rawId)) {
        context.res = json(400, { ok: false, error: "Passkey response is required." });
        return;
      }
      const passkeyClient = await getTableClient(connectionString, PASSKEYS_TABLE);
      const challengeClient = await getTableClient(connectionString, PASSKEY_CHALLENGES_TABLE);
      const challenge = await consumePasskeyChallenge(challengeClient, PASSKEY_REGISTRATION_PARTITION, email);
      if (!challenge) {
        context.res = json(400, { ok: false, error: "Passkey setup expired. Try again." });
        return;
      }

      let verification;
      try {
        verification = await verifyRegistrationResponse({
          response,
          expectedChallenge: asString(challenge.challenge),
          expectedOrigin: requestOrigin(req),
          expectedRPID: passkeyRpId(req),
          requireUserVerification: true
        });
      } catch (err) {
        context.log.warn("Passkey registration verification failed", String((err && err.message) || err));
        context.res = json(400, { ok: false, error: "Passkey setup could not be verified." });
        return;
      }
      if (!verification || !verification.verified || !verification.registrationInfo) {
        context.res = json(400, { ok: false, error: "Passkey setup could not be verified." });
        return;
      }

      const info = verification.registrationInfo;
      const credential = info.credential;
      const credentialId = asString(credential && credential.id);
      if (!credentialId || !credential || !credential.publicKey) {
        context.res = json(400, { ok: false, error: "Passkey setup did not return a usable credential." });
        return;
      }
      const now = new Date().toISOString();
      await passkeyClient.upsertEntity(
        {
          partitionKey: email,
          rowKey: credentialId,
          credentialId,
          email,
          userId: asString((userEntity && userEntity.userId) || principal.userId || email),
          displayName: asString((userEntity && userEntity.displayName) || principal.displayName || email),
          publicKey: bytesToBase64Url(credential.publicKey),
          counter: Number(credential.counter) || 0,
          transportsJson: JSON.stringify(credential.transports || []),
          credentialDeviceType: asString(info.credentialDeviceType),
          credentialBackedUp: !!info.credentialBackedUp,
          aaguid: asString(info.aaguid),
          createdAt: now,
          updatedAt: now,
          lastUsedAt: ""
        },
        "Merge"
      );
      context.res = json(200, { ok: true, message: "Biometrics enabled for this device." });
      return;
    }

    if (["invite-user", "update-user-access", "set-user-status", "remove-user-access", "delete-user", "reset-user-password"].includes(op)) {
      if (!userEntity) {
        context.res = json(403, { ok: false, error: "Admin access is required." });
        return;
      }
      const tenantId = sanitizeTenantId(readHeader(req && req.headers, "x-tenant-id")) ||
        sanitizeTenantId(asString(body.tenantId)) ||
        pickDefaultLocation(userEntity, buildUserLocations(userEntity, allTenants));
      if (!tenantId) {
        context.res = json(400, { ok: false, error: "A tenant id is required." });
        return;
      }
      if (!userCanManageTenant(userEntity, tenantId)) {
        context.res = json(403, { ok: false, error: "You do not have access to manage users for this location." });
        return;
      }

      const targetEmail = normalizeEmail(body.email);
      if (!targetEmail) {
        context.res = json(400, { ok: false, error: "User email is required." });
        return;
      }
      const accountChange = ["update-user-access", "set-user-status", "remove-user-access", "delete-user"].includes(op);
      if (accountChange && !(principal.source === "session" || isLocalDevelopmentRequest(req))) {
        context.res = json(403, { ok: false, error: "Sign in again to manage users." });
        return;
      }

      const actorEmail = normalizeEmail(principal.email);
      const targetUser = await getUserEntity(userClient, targetEmail);
      if (op !== "invite-user" && (!targetUser || !userCanBeSeenInTenant(targetUser, tenantId))) {
        context.res = json(404, { ok: false, error: "User not found at this location." });
        return;
      }
      const grantOnly = op === "update-user-access" && Object.hasOwn(body, "technician") &&
        !Object.hasOwn(body, "role") && !Object.hasOwn(body, "areaAccess");
      const restriction = principalIsConfiguredSuperAdmin({ email: targetEmail }) ? "super-admin"
        : targetUser && accountRestriction(userEntity, actorEmail, targetUser, targetEmail);
      if (restriction && !(grantOnly && restriction === "other-locations")) {
        context.res = json(403, { ok: false, error: restriction === "self" ? "You cannot change your own account access here."
          : restriction === "super-admin" ? "Platform administrator accounts cannot be managed here."
          : "This account also has access to locations you do not manage." });
        return;
      }
      const listUsers = () => listWorkspaceUsers(userClient, tenantId, connectionString, userEntity, actorEmail);
      const now = new Date().toISOString();
      if (op === "invite-user") {
        const targetName = asString(body.name || body.displayName || targetEmail).slice(0, 120) || targetEmail;
        const requestedRole = asString(body.role ?? "user").toLowerCase();
        if (!WORKSPACE_ROLES.has(requestedRole)) {
          context.res = json(400, { ok: false, error: "Choose a valid user role." });
          return;
        }
        if (targetUser && (!userCanBeSeenInTenant(targetUser, tenantId) ||
            userIsRevoked(targetUser) || targetUser.status !== "invited" || workspaceRole(targetUser) !== requestedRole)) {
          context.res = json(409, { ok: false, error: "This account already exists. Manage its access from the user list." });
          return;
        }
        const existingLocations = parseUserLocationIds(targetUser);
        const mergedLocationIds = Array.from(new Set([...existingLocations, tenantId]));
        await userClient.upsertEntity(
          {
            partitionKey: USERS_PARTITION,
            rowKey: targetEmail,
            userId: asString((targetUser && targetUser.userId) || targetEmail),
            email: targetEmail,
            displayName: targetName,
            allLocations: false,
            locationIdsJson: JSON.stringify(mergedLocationIds.length ? mergedLocationIds : [tenantId]),
            defaultLocationId: asString((targetUser && targetUser.defaultLocationId) || tenantId),
            ...roleAssignment(null, requestedRole, tenantId),
            status: "invited",
            accessRevoked: false,
            disabled: false,
            updatedAt: now,
            createdAt: asString(targetUser && targetUser.createdAt) || now
          },
          "Merge"
        );
        const workspaceName =
          allTenants.find(item => item.id === tenantId)?.name ||
          humanizeTenantId(tenantId);
        const firstName = targetName.split(/\s+/).filter(Boolean)[0] || "there";
        const loginUrl = buildInviteLoginUrl(req, { email: targetEmail, tenantId, role: requestedRole });
        const resetToken = await issuePasswordSetupInvitation(await getTableClient(connectionString, "authpasswordresets"), targetEmail);
        const signupUrl = buildPasswordResetUrl(req, resetToken);
        const inviteMarkup = inviteEmailMarkup({
          workspaceName,
          tenantId,
          role: WORKSPACE_ROLES.get(requestedRole),
          firstName,
          loginUrl,
          signupUrl
        });
        const emailSent = await sendTransactionalEmail(context, {
          tenantId,
          to: targetEmail,
          subject: `You're invited to Pathflow - ${workspaceName}`,
          text: inviteMarkup.text,
          html: inviteMarkup.html
        });
        const users = await listUsers();
        if (!emailSent) {
          context.res = json(503, {
            ok: false, code: "INVITATION_EMAIL_FAILED", emailSent: false, items: users, tenantId,
            error: "The user was saved, but the invitation email could not be sent. Use Resend invite to try again."
          });
          return;
        }
        context.res = json(200, { ok: true, emailSent: true, items: users, tenantId });
        return;
      }

      if (op === "update-user-access") {
        const hasRole = Object.hasOwn(body, "role");
        const hasAreas = Object.hasOwn(body, "areaAccess");
        const hasTechnician = Object.hasOwn(body, "technician");
        const currentRole = workspaceRole(targetUser);
        if (hasRole && !WORKSPACE_ROLES.has(body.role)) {
          context.res = json(400, { ok: false, error: "Choose a valid user role." });
          return;
        }
        if (hasAreas && (body.areaAccess !== asObject(body.areaAccess) ||
            Object.entries(body.areaAccess).some(([area, allowed]) => !APP_ACCESS_AREAS.includes(area) || typeof allowed !== "boolean"))) {
          context.res = json(400, { ok: false, error: "Choose valid app permissions." });
          return;
        }
        const nextRole = hasRole ? body.role : currentRole;
        if (nextRole === "technician" && (hasAreas || hasTechnician)) {
          context.res = json(400, { ok: false, error: "Technicians only have access to the Job Portal." });
          return;
        }
        if (hasTechnician) {
          if (typeof body.technician !== "boolean") {
            context.res = json(400, { ok: false, error: "Choose whether to enable Technician access." });
            return;
          }
          if (!(principal.source === "session" || isLocalDevelopmentRequest(req)) ||
              !workspaceMember(userEntity, tenantId) || !workspaceMember(targetUser, tenantId) ||
              nextRole === "admin" || userIsRevoked(targetUser)) {
            context.res = json(403, { ok: false, error: "Technician access can only be changed for staff at this location." });
            return;
          }
        }
        if (nextRole !== currentRole || hasAreas) await revokeUserSessions(connectionString, targetEmail);
        if (hasRole || hasAreas) {
          await userClient.upsertEntity(
            {
              partitionKey: USERS_PARTITION,
              rowKey: targetEmail,
              ...(hasRole ? roleAssignment(targetUser, nextRole, tenantId) : {}),
              ...(hasAreas ? { areaAccessJson: JSON.stringify(normalizeAreaAccessMap(body.areaAccess)) } : {}),
              updatedAt: now
            },
            "Merge"
          );
        }
        if (hasTechnician) await setTechnician(await getTableClient(connectionString, STAFF_TABLE), tenantId, targetEmail, body.technician);
        const users = await listUsers();
        context.res = json(200, { ok: true, items: users, tenantId });
        return;
      }

      if (op === "set-user-status" || op === "remove-user-access") {
        const status = op === "remove-user-access" ? "disabled" : body.status;
        if (!["active", "disabled"].includes(status)) {
          context.res = json(400, { ok: false, error: "Choose Active or Deactivated." });
          return;
        }
        const disable = status === "disabled";
        if (disable !== userIsRevoked(targetUser)) {
          // A reactivated account must sign in rather than inherit a previously revoked session.
          await revokeUserSessions(connectionString, targetEmail);
          await userClient.upsertEntity({
            partitionKey: USERS_PARTITION,
            rowKey: targetEmail,
            status: disable ? "disabled" : targetUser.accessStatusBeforeDisable === "invited" ? "invited" : "active",
            accessStatusBeforeDisable: disable ? normalizeUserStatus(targetUser.status) : "",
            accessRevoked: disable,
            disabled: disable,
            revoked: disable,
            updatedAt: now
          }, "Merge");
        }
        const users = await listUsers();
        context.res = json(200, { ok: true, items: users, tenantId });
        return;
      }

      if (op === "delete-user") {
        try {
          await revokeUserSessions(connectionString, targetEmail);
          await userClient.deleteEntity(USERS_PARTITION, targetEmail);
        } catch {
          context.res = json(500, { ok: false, error: "Could not delete user." });
          return;
        }
        const users = await listUsers();
        context.res = json(200, { ok: true, items: users, tenantId });
        return;
      }

      if (op === "reset-user-password") {
        if (targetUser) {
          const emailSent = await sendPasswordResetEmail(context, req, {
            tenantId,
            email: targetEmail,
            displayName: asString(targetUser.displayName || targetEmail),
            workspaceName: allTenants.find(item => item.id === tenantId)?.name || humanizeTenantId(tenantId)
          });
          if (!emailSent) {
            context.res = json(503, { ok: false, error: "The password reset email could not be sent. Please try again." });
            return;
          }
        }
        context.res = json(200, {
          ok: true,
          message: "If that account exists, a password reset email has been sent."
        });
        return;
      }
    }

    if (op === "change-my-password") {
      const newPassword = asString(body.newPassword);
      if (newPassword.length < 8) {
        context.res = json(400, { ok: false, error: "New password must be at least 8 characters." });
        return;
      }
      const identityProvider = asString(principal.identityProvider).toLowerCase();
      if (identityProvider === "app-password") {
        const localAccountClient = await getTableClient(connectionString, LOCAL_ACCOUNTS_TABLE);
        const account = await getLocalAccountEntity(localAccountClient, principal.email);
        if (!account) {
          context.res = json(404, { ok: false, error: "No email/password account was found for this user." });
          return;
        }
        const currentPassword = asString(body.currentPassword);
        if (currentPassword && !verifyPassword(currentPassword, account)) {
          context.res = json(400, { ok: false, error: "Current password is incorrect." });
          return;
        }
        await updateLocalAccountPassword(localAccountClient, principal.email, newPassword);
        context.res = json(200, {
          ok: true,
          message: "Password updated successfully."
        });
        return;
      }
      await sendPasswordResetEmail(context, req, {
        tenantId: accountMailTenant(userEntity),
        email: principal.email,
        displayName: principal.displayName || principal.email,
        workspaceName: "Pathflow"
      });
      context.res = json(200, {
        ok: true,
        message: "Password reset email sent. Follow the link to complete your password change."
      });
      return;
    }

    if (op === "update-billing") {
      if (!userEntity) {
        context.res = json(403, {
          ok: false,
          error: "No workspace was found for this account. Complete registration first."
        });
        return;
      }

      const billing = normalizeBillingPayload(body.billing, req);
      if (!billing.ok) {
        context.res = json(billing.status || 400, { ok: false, error: billing.error || "Billing information is invalid." });
        return;
      }

      const userLocations = buildUserLocations(userEntity, allTenants);
      const defaultLocationId = pickDefaultLocation(userEntity, userLocations);
      const targetLocationId = sanitizeTenantId(asString(body.locationId || defaultLocationId || userLocations[0]?.id));
      if (!targetLocationId) {
        context.res = json(400, { ok: false, error: "No target location was resolved for billing update." });
        return;
      }

      const allowedIds = parseUserLocationIds(userEntity);
      const hasGlobalLocationAccess = asBool(userEntity.allLocations) || asBool(userEntity.isSuperAdmin);
      const canManageLocation = hasGlobalLocationAccess || !allowedIds.length || allowedIds.includes(targetLocationId);
      if (!canManageLocation) {
        context.res = json(403, { ok: false, error: "You do not have access to update billing for this location." });
        return;
      }

      const tenant = allTenants.find(item => item.id === targetLocationId);
      if (!tenant) {
        context.res = json(404, { ok: false, error: "Location not found for billing update." });
        return;
      }

      const now = new Date().toISOString();
      await tenantClient.upsertEntity(
        {
          partitionKey: TENANTS_PARTITION,
          rowKey: targetLocationId,
          billingStatus: normalizeBillingStatus(billing.mode),
          billingLast4: billing.last4,
          billingUpdatedAt: now,
          planCycle: normalizePlanCycle(body.planCycle),
          updatedAt: now
        },
        "Merge"
      );

      await userClient.upsertEntity(
        {
          partitionKey: USERS_PARTITION,
          rowKey: normalizeEmail(userEntity.email || principal.email),
          billingStatus: normalizeBillingStatus(billing.mode),
          updatedAt: now
        },
        "Merge"
      );

      userEntity = await getUserEntity(userClient, principal.email);
      const refreshedTenants = await listTenants(tenantClient);
      context.res = json(200, buildMeResponse(principal, userEntity, refreshedTenants, false));
      return;
    }

    if (!userEntity) {
      let billing = null;
      const billingInput = asObject(body.billing);
      if (Object.keys(billingInput).length > 0) {
        const normalized = normalizeBillingPayload(billingInput, req);
        if (!normalized.ok) {
          context.res = json(normalized.status || 400, { ok: false, error: normalized.error || "Billing information is invalid." });
          return;
        }
        billing = normalized;
      }

      const requestedLocations = Array.isArray(body.locations) ? body.locations : [];
      const normalizedLocationNames = requestedLocations
        .map(item => {
          if (typeof item === "string") return asString(item);
          if (item && typeof item === "object") return asString(item.name || item.locationName || item.id);
          return "";
        })
        .map(value => value.slice(0, 120))
        .filter(Boolean);
      const locationNames = normalizedLocationNames.length
        ? normalizedLocationNames
        : [asString(body.locationName || "Primary Location").slice(0, 120) || "Primary Location"];

      const tenantSnapshot = await listTenants(tenantClient);
      const existingTenantIds = new Set(tenantSnapshot.map(item => item.id));
      const createdLocations = [];

      const trialStart = new Date();
      const trialEnd = new Date(trialStart.getTime() + 7 * 24 * 60 * 60 * 1000);
      const now = trialStart.toISOString();
      const trialEndsAt = trialEnd.toISOString();
      const billingStatus = billing ? normalizeBillingStatus(billing.mode) : "trial";

      for (const locationNameRaw of locationNames) {
        const locationName = asString(locationNameRaw).slice(0, 120) || "Primary Location";
        // Always seed with a short random suffix so new workspaces never land on a shared legacy partition.
        const baseLocationId = sanitizeTenantId(asString(locationName || "primary-location")) || "location";
        const requestedLocationId = sanitizeTenantId(`${baseLocationId}-${randomUUID().slice(0, 6)}`);
        const locationId = ensureUniqueTenantId(requestedLocationId, existingTenantIds);
        if (!locationId) {
          context.res = json(400, { ok: false, error: "Invalid location id." });
          return;
        }
        existingTenantIds.add(locationId);
        createdLocations.push({ id: locationId, name: locationName });

        let tenantSqlDatabaseName = "";
        if (isSqlBackendEnabled()) {
          try {
            const provisioned = await ensureTenantSqlDatabase(locationId);
            tenantSqlDatabaseName = asString(provisioned && provisioned.databaseName);
          } catch (provisionErr) {
            context.log.error("Tenant SQL provisioning failed", {
              locationId,
              error: String((provisionErr && provisionErr.message) || provisionErr)
            });
            context.res = json(500, {
              ok: false,
              error:
                "We couldn't finish setting up your workspace storage. Please try again in a moment."
            });
            return;
          }
        }

        await tenantClient.upsertEntity(
          {
            partitionKey: TENANTS_PARTITION,
            rowKey: locationId,
            name: locationName,
            status: "active",
            billingStatus,
            billingLast4: billing ? billing.last4 : "",
            billingUpdatedAt: now,
            trialStartsAt: now,
            trialEndsAt,
            planCycle: normalizePlanCycle(body.planCycle),
            sqlDatabaseName: tenantSqlDatabaseName,
            sqlDatabaseProvisionedAt: tenantSqlDatabaseName ? now : "",
            updatedAt: now,
            createdAt: now
          },
          "Merge"
        );
      }

      const defaultLocationId = createdLocations[0]?.id || "";
      const defaultLocationName = createdLocations[0]?.name || "Primary Location";
      const locationIds = createdLocations.map(item => item.id).filter(Boolean);
      if (!defaultLocationId || !locationIds.length) {
        context.res = json(400, { ok: false, error: "At least one valid location is required." });
        return;
      }

      const roles = normalizeRoleList(["authenticated", "admin"]);
      await userClient.upsertEntity(
        {
          partitionKey: USERS_PARTITION,
          rowKey: principal.email,
          userId: asString(principal.userId || principal.email),
          email: principal.email,
          displayName: asString(principal.displayName || principal.email),
          identityProvider: asString(principal.identityProvider || "unknown"),
          rolesJson: JSON.stringify(roles),
          isSuperAdmin: false,
          allLocations: false,
          defaultLocationId,
          locationIdsJson: JSON.stringify(locationIds),
          billingStatus,
          trialStartsAt: now,
          trialEndsAt,
          emailVerified: false,
          emailVerifiedAt: "",
          updatedAt: now,
          createdAt: now
        },
        "Merge"
      );

      userEntity = await getUserEntity(userClient, principal.email);

      const tokenClient = await getTableClient(connectionString, EMAIL_VERIFICATIONS_TABLE);
      const verifyToken = await issueEmailVerificationToken(tokenClient, {
        email: principal.email,
        userId: principal.userId,
        locationId: defaultLocationId,
        locationName: defaultLocationName
      });
      const verifyUrl = `${buildVerifyBaseUrl(req)}/api/access?op=verify-email&token=${encodeURIComponent(verifyToken)}`;
      await sendVerificationEmail(context, {
        tenantId: defaultLocationId,
        email: principal.email,
        displayName: asString(principal.displayName || principal.email),
        locationName: defaultLocationName,
        verifyUrl
      });
    }

    const finalTenants = await listTenants(tenantClient);
    context.res = json(200, buildMeResponse(principal, userEntity, finalTenants, false));
  } catch (err) {
    context.log.error("Access request failed.", { name: err?.name, code: err?.code, status: err?.statusCode });
    context.res = err instanceof SessionStorageUnavailableError
      ? json(503, { ok: false, error: "Sign-in is temporarily unavailable. Please try again." })
      : json(500, { ok: false, error: "Could not complete the access request. Please try again." });
  }
};
