const test = require("node:test");
const assert = require("node:assert/strict");
const { TableClient } = require("../_shared/table-client");
const { hashPassword, issueSession, requirePrincipal } = require("../_shared/auth");
const { resolveStaff } = require("../_shared/staff-access");
const { issuePasswordReset, issuePasswordSetupInvitation, claimPasswordReset } = require("../_shared/password-reset");
const access = require("../access");
const jobPortal = require("../job-portal");
const simulator = require("../parts-requests");

async function fixture(run) {
  const environment = {
    STORAGE_CONNECTION_STRING: "UseDevelopmentStorage=true", DATA_BACKEND: "table",
    WEBSITE_SITE_NAME: "production-fixture", PATHFLOW_ENVIRONMENT: "production", NODE_ENV: "production",
    EMAIL_MODE: "mock", APP_BASE_URL: "https://app.example.test", AUTH_PRIMARY_PROVIDER: "local",
    AUTH_LOCAL_PASSWORD_ENABLED: "true", SUBSCRIPTION_BILLING_ENABLED: "false",
    SENDGRID_API_KEY: "fixture-key", EMAIL_FROM: "sender@example.test"
  };
  const before = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]));
  Object.assign(process.env, environment);
  const original = TableClient.fromConnectionString;
  const tables = new Map();
  const rows = name => {
    if (!tables.has(name)) tables.set(name, new Map());
    return tables.get(name);
  };
  const put = (name, entity) => rows(name).set(entity.partitionKey + "|" + entity.rowKey, { ...entity });
  const client = name => ({
    async createTable() {},
    async getEntity(pk, rk) {
      const value = rows(name).get(pk + "|" + rk);
      if (!value) throw Object.assign(new Error("Missing"), { statusCode: 404 });
      return { ...value };
    },
    async createEntity(entity) { put(name, entity); },
    async upsertEntity(entity) {
      put(name, { ...rows(name).get(entity.partitionKey + "|" + entity.rowKey), ...entity });
    },
    async replaceIfRevision(entity, revision) {
      if (rows(name).get(entity.partitionKey + "|" + entity.rowKey)?.revision !== revision) return false;
      put(name, entity);
      return true;
    },
    async deleteEntity(pk, rk) { rows(name).delete(pk + "|" + rk); },
    async *listEntities(options) {
      const email = options?.queryOptions?.filter?.match(/email eq '([^']+)'/)?.[1];
      for (const row of rows(name).values()) if (!email || row.email === email) yield { ...row };
    }
  });
  TableClient.fromConnectionString = (_connection, name) => client(name);
  const log = Object.assign(() => {}, { error() {}, warn() {} });
  async function request(method, body, headers = {}, query = {}) {
    const context = { log };
    await access(context, { method, body, query, headers: { host: "app.example.test", ...headers } });
    return context.res;
  }
  try { await run({ request, put, rows, client, log }); }
  finally {
    TableClient.fromConnectionString = original;
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
}

async function invitationFixture(run) {
  return fixture(async context => {
    process.env.EMAIL_MODE = "sendgrid";
    const originalFetch = global.fetch;
    const messages = [];
    let status = 202;
    global.fetch = async (url, options) => {
      assert.equal(url, "https://api.sendgrid.com/v3/mail/send");
      messages.push(JSON.parse(options.body));
      return new Response(status === 202 ? null : "Rejected by test mail provider", { status });
    };
    context.put("useraccess", { partitionKey: "v1", rowKey: "admin@example.test", email: "admin@example.test",
      rolesJson: '["authenticated","admin"]', status: "active", locationIdsJson: '["tenant-a"]', defaultLocationId: "tenant-a" });
    context.put("tenants", { partitionKey: "v1", rowKey: "tenant-a", name: "Test Shop" });
    const headers = { "x-tenant-id": "tenant-a", "x-ms-client-principal": Buffer.from(JSON.stringify({
      userId: "admin", userDetails: "admin@example.test", identityProvider: "aad", userRoles: ["authenticated"]
    })).toString("base64") };
    try { await run({ ...context, headers, messages, rejectEmail: () => status = 403 }); }
    finally { global.fetch = originalFetch; }
  });
}

function passwordTokenFromEmail(message) {
  const text = message.content.find(item => item.type === "text/plain").value;
  const url = text.match(/https:\/\/app\.example\.test\/login#reset_[a-f0-9]{64}/)?.[0];
  assert.ok(url, "email must contain a usable password setup link");
  return new URL(url).hash.slice("#reset_".length);
}

test("technician invitations activate only the assigned Job Portal and cannot be broadened by resending", () =>
  invitationFixture(async ({ request, headers, messages, client, log, put }) => {
    put("tenants", { partitionKey: "v1", rowKey: "tenant-b", name: "Other Shop" });
    const email = "tech@example.test";
    const invite = role => request("POST", { op: "invite-user", name: "Tech", email, role }, headers);
    assert.equal((await invite("unknown")).status, 400);
    const response = await invite("technician");
    assert.equal(response.status, 200);
    assert.equal(response.body.items.find(user => user.email === email).role, "technician");
    assert.match(messages[0].content[0].value, /as Technician/);
    assert.match(messages[0].content[0].value, /%2Fjob-portal%3Fshop%3Dtenant-a/);
    assert.equal((await invite("user")).status, 409);
    assert.equal((await invite("admin")).status, 409);
    assert.equal(messages.length, 1);
    const password = "InvitedTechPassword-123";
    const token = passwordTokenFromEmail(messages[0]);
    assert.equal((await request("POST", { op: "reset-password", token, password })).status, 200);
    const login = await request("POST", { op: "password-login", email, password });
    const auth = { cookie: login.headers["set-cookie"].split(";")[0], "x-tenant-id": "tenant-a" };
    const me = (await request("GET", null, auth, { scope: "me" })).body;
    assert.deepEqual(me.profile.roles, ["authenticated", "technician"]);
    assert.deepEqual(me.locations, [{ id: "tenant-a", name: "Test Shop" }]);
    assert.deepEqual(me.profile.locations, me.locations);
    assert.equal(me.profile.areaAccess.reports, false);
    assert.equal((await request("GET", null, auth, { scope: "users" })).status, 403);
    for (const op of ["update-billing", "bootstrap", "update-user-access", "invite-user"]) {
      assert.equal((await request("POST", { op, email, role: "admin" }, auth)).status, 403, op);
    }
    const req = { headers: auth, method: "GET" };
    const context = { log };
    assert.equal(await requirePrincipal(context, req), null);
    assert.equal(context.res.status, 403);
    assert.equal((await resolveStaff(req, client("useraccess"), "tenant-a")).authorized, false);
    put("workitems", { partitionKey: "tenant-a", rowKey: "job-a", jobId: "JOB-01", invoiceId: "invoice-a",
      customerId: "customer-a", checkedInAt: new Date().toISOString() });
    put("servicedocuments", { partitionKey: "tenant-a", rowKey: "invoice-a", documentJson: JSON.stringify({
      id: "invoice-a", documentType: "invoice", customerId: "customer-a", stage: "paid",
      lineItems: [{ type: "labor", description: "Alignment", quantity: 1, unitPrice: 120 }]
    }) });
    await jobPortal(context, req);
    assert.equal(context.res.status, 200);
    assert.equal(context.res.body.role, "tech");
    assert.deepEqual(context.res.body.workOrders.map(job => job.id), ["job-a"]);
    await jobPortal(context, { ...req, query: { jobId: "job-a" } });
    assert.deepEqual(context.res.body.labor, [{ description: "Alignment", sku: "", quantity: 1 }]);
    await jobPortal(context, { ...req, method: "POST", body: { op: "request-parts", jobId: "job-a",
      id: "a6925565-9dad-4d87-b660-c881fe159dec", urgency: "Today", lines: [{ description: "Bolt", quantity: 2 }] } });
    assert.equal(context.res.status, 201);
    await jobPortal(context, { ...req, method: "POST", body: { op: "review-part-request", decision: "approve" } });
    assert.equal(context.res.status, 403);
    await jobPortal(context, { ...req, headers: { ...auth, "x-tenant-id": "tenant-b" } });
    assert.equal(context.res.status, 403);
  }));

test("moving an admin to Technician revokes sessions and restricts even stale roles to the selected shop", () =>
  fixture(async ({ request, put, client, log }) => {
    const email = "staff@example.test";
    const admin = "owner@example.test";
    for (const rowKey of [email, admin]) put("useraccess", {
      partitionKey: "v1", rowKey, email: rowKey, rolesJson: '["authenticated","admin"]', status: "active",
      locationIdsJson: '["shop-a","shop-b"]', defaultLocationId: "shop-b"
    });
    const session = async email => "pf_session=" + (await issueSession({ email, userId: email, userRoles: ["admin"] })).token;
    const headers = { cookie: await session(admin), "x-tenant-id": "shop-a" };
    const update = fields => request("POST", { op: "update-user-access", email, ...fields }, headers);
    const oldSession = await session(email);
    assert.equal((await update({ role: "technician", areaAccess: { reports: true } })).status, 400);
    assert.equal((await update({ role: "technician" })).status, 200);
    assert.equal((await request("GET", null, { cookie: oldSession }, { scope: "me" })).body.principal, null);
    const req = { method: "GET", headers: { ...headers, cookie: await session(email) } };
    const context = { log };
    assert.equal(await requirePrincipal(context, req), null);
    assert.equal((await resolveStaff(req, client("useraccess"), "shop-a")).authorized, false);
    await jobPortal(context, req);
    assert.equal(context.res.body.role, "tech");
    await jobPortal(context, { ...req, headers: { ...req.headers, "x-tenant-id": "shop-b" } });
    assert.equal(context.res.status, 403);
    assert.equal((await update({ role: "user" })).status, 200);
    await jobPortal(context, req);
    assert.equal(context.res.status, 401);
    req.headers.cookie = await session(email);
    assert.deepEqual((await requirePrincipal(context, req)).userRoles, ["authenticated"]);
    await jobPortal(context, req);
    assert.equal(context.res.status, 403);
  }));

test("technician permission can be managed per location without changing other access", () => fixture(async ({ request, put, rows }) => {
  delete process.env.WEBSITE_SITE_NAME;
  process.env.PATHFLOW_ENVIRONMENT = "development";
  const admin = "portal-admin@example.test";
  const technician = "portal-tech@example.test";
  const foreign = "portal-foreign@example.test";
  const user = (email, locations, roles) => ({
    partitionKey: "v1", rowKey: email, email, rolesJson: JSON.stringify(roles),
    status: "active", locationIdsJson: JSON.stringify(locations), areaAccessJson: '{"invoices":false}'
  });
  put("useraccess", user(admin, ["shop-a", "shop-b"], ["authenticated", "admin"]));
  put("useraccess", user(technician, ["shop-a", "shop-b"], ["authenticated"]));
  put("useraccess", user(foreign, ["shop-b"], ["authenticated"]));
  const headers = location => ({
    host: "localhost:7071", "x-tenant-id": location, "x-dev-user-email": admin, "x-dev-user-roles": "authenticated,admin"
  });
  const update = (location, email, enabled) => request("POST", {
    op: "update-user-access", email, technician: enabled
  }, headers(location));
  const member = response => response.body.items.find(row => row.email === technician);
  assert.equal((await update("shop-a", foreign, true)).status, 404);
  const granted = await update("shop-a", technician, true);
  assert.equal(granted.status, 200);
  assert.equal(member(granted).technician, true);
  assert.deepEqual(member(granted).areaAccess, { invoices: false });
  const ungranted = await request("GET", null, headers("shop-b"), { scope: "users" });
  assert.notEqual(member(ungranted).technician, true);
  const revoked = await update("shop-a", technician, false);
  assert.equal(revoked.status, 200);
  assert.notEqual(member(revoked).technician, true);
  assert.equal(rows("useraccess").get("v1|" + technician).rolesJson, '["authenticated"]');
}));

test("in production, the Job Portal requires a current session and a location-specific technician grant", () => fixture(async ({ request, put, rows, log }) => {
  const admin = "admin@example.test";
  const tech = "tech@example.test";
  for (const email of [admin, tech]) put("useraccess", { partitionKey: "v1", rowKey: email, email,
    status: "active", rolesJson: email === admin ? '["authenticated","admin"]' : '["authenticated"]',
    locationIdsJson: '["shop-a","shop-b"]' });
  const session = async email => "pf_session=" + (await issueSession({ email, userId: email })).token;
  const adminCookie = await session(admin);
  const techCookie = await session(tech);
  const update = (cookie, technician) => request("POST", {
    op: "update-user-access", email: tech, technician
  }, { cookie, "x-tenant-id": "shop-a" });
  const call = async (headers, body, handler = jobPortal, query = {}) => {
    const context = { log };
    await handler(context, { method: body ? "POST" : "GET", body, query, headers: { host: "app.example.test", "x-tenant-id": "shop-a", ...headers } });
    return context.res;
  };
  const techHeaders = { cookie: techCookie };
  const forged = { "x-ms-client-principal": Buffer.from(JSON.stringify({ userId: admin, userDetails: admin, userRoles: ["admin"] })).toString("base64") };
  assert.equal((await call({})).status, 401);
  assert.equal((await call(forged)).status, 401);
  assert.equal((await call(techHeaders)).status, 403);
  assert.equal((await update(techCookie, true)).status, 403);
  assert.equal((await update(adminCookie, true)).body.items.find(row => row.email === tech).technician, true);
  assert.equal((await call(techHeaders)).body.role, "tech");
  assert.equal((await call({ ...techHeaders, "x-tenant-id": "shop-b" })).status, 403);
  assert.equal((await call(techHeaders, { op: "create" })).status, 400);
  assert.equal((await call(techHeaders, { op: "move-lift", jobId: "other-job" })).status, 404);
  assert.equal((await call({ cookie: adminCookie }, { op: "create" }, simulator)).status, 404);

  const invoice = { id: "invoice-a", documentType: "invoice", customerId: "customer-a", stage: "paid",
    lineItems: [{ type: "part", description: "Brake rotor", quantity: 2, sku: "BR2", unitPrice: 150 },
      { type: "labor", description: "Install brakes", quantity: 1, unitPrice: 80 }] };
  const now = new Date().toISOString();
  put("servicedocuments", { partitionKey: "shop-a", rowKey: invoice.id, documentJson: JSON.stringify(invoice) });
  put("workitems", { partitionKey: "shop-a", rowKey: "job-a", jobId: "JOB-001", invoiceId: invoice.id, customerId: "customer-a", checkedInAt: now });
  put("workitems", { partitionKey: "shop-a", rowKey: "job-b", jobId: "JOB-002" });
  put("attachments", { partitionKey: "shop-a", rowKey: "photo-a", jobId: "document:invoice-a", category: "photo",
    size: 100, contentType: "image/webp", blobPath: "shop-a/photos/photo-a", uploadedAt: now });
  put("attachments", { partitionKey: "shop-a", rowKey: "photo-b", jobId: "document:other-invoice", relatedWorkItemId: "job-a",
    category: "photo", size: 100, contentType: "image/webp", blobPath: "shop-a/photos/photo-b" });
  assert.deepEqual((await call(techHeaders)).body.workOrders.map(row => row.id), ["job-a"]);
  const detail = await call(techHeaders, null, jobPortal, { jobId: "job-a" });
  assert.equal(detail.status, 200);
  assert.deepEqual(detail.body.parts, [{ description: "Brake rotor", sku: "BR2", quantity: 2 }]);
  assert.deepEqual(detail.body.labor, [{ description: "Install brakes", sku: "", quantity: 1 }]);
  assert.deepEqual(detail.body.photos.map(photo => photo.id), ["photo-a"]);
  assert.equal((await call(techHeaders, null, jobPortal, { jobId: "job-a", photoId: "photo-b" })).status, 404);
  assert.equal((await call(techHeaders, null, jobPortal, { jobId: "job-b" })).status, 404);
  const payload = { op: "request-parts", id: "8de255c9-2910-4ade-9b47-158d838dc220", jobId: "job-a", urgency: "Now",
    lines: [{ description: "Brake clips", sku: "", quantity: 2 }] };
  assert.equal((await call(techHeaders, { ...payload, jobId: "job-b" })).status, 404);
  assert.equal((await call(techHeaders, payload)).body.status, "Waiting");
  assert.equal((await call(techHeaders, payload)).status, 201);
  assert.equal(rows("jobportalpartrequests").size, 1);
  const office = { cookie: adminCookie };
  const alertsQuery = { scope: "part-request-alerts" };
  assert.equal((await call(office, null, jobPortal, alertsQuery)).body.approvals.length, 1);
  assert.equal((await call({ ...office, "x-tenant-id": "shop-b" }, null, jobPortal, alertsQuery)).body.approvals.length, 0);
  const deny = { op: "review-part-request", id: payload.id, decision: "deny", note: "Already in stock" };
  assert.equal((await call(techHeaders, deny)).status, 403);
  assert.equal((await call(office, { ...deny, note: "" })).status, 400);
  assert.equal((await call(office, deny)).body.status, "Denied");
  assert.equal((await call(office, deny)).status, 409);
  assert.equal((await call(techHeaders, null, jobPortal, alertsQuery)).body.denials[0].decisionNote, deny.note);
  assert.equal((await call(techHeaders, null, jobPortal, { scope: "my-part-requests" })).body[0].decisionNote, deny.note);
  const approveId = "c255f036-f38e-4cf0-8dc9-e54ecbe817af";
  await call(techHeaders, { ...payload, id: approveId });
  assert.equal((await call(office, { ...deny, id: approveId, decision: "approve", note: "" })).body.status, "Approved");
  assert.equal((await call(office, null, jobPortal, alertsQuery)).body.approvals.length, 0);
  assert.equal(rows("partsrequests").size, 0);
  assert.equal(rows("purchaseorders").size, 0);
  assert.equal(rows("servicedocuments").get("shop-a|invoice-a").documentJson, JSON.stringify(invoice));
  assert.equal((await update(adminCookie, false)).status, 200);
  assert.equal((await call(techHeaders)).status, 403);
}));

test("admins can deactivate, reactivate and change the access of an existing staff account", () => fixture(async ({ request, put, rows }) => {
  const admin = "owner@example.test";
  const staff = "staff@example.test";
  const invited = "pending@example.test";
  for (const [email, role, status] of [[admin, "admin", "active"], [staff, "user", "active"], [invited, "user", "invited"]]) {
    put("useraccess", { partitionKey: "v1", rowKey: email, email, status, locationIdsJson: '["shop-a"]',
      rolesJson: role === "admin" ? '["authenticated","admin"]' : '["authenticated"]' });
  }
  const password = hashPassword("OriginalStaffPassword-123");
  put("authlocalaccounts", { partitionKey: "v1", rowKey: staff, passwordHash: password.hash,
    passwordSalt: password.salt, passwordIterations: password.iterations });
  const cookie = "pf_session=" + (await issueSession({ email: admin, userId: admin })).token;
  const headers = { cookie, "x-tenant-id": "shop-a" };
  const write = (op, fields, email = staff) => request("POST", { op, email, ...fields }, headers);
  const login = () => request("POST", { op: "password-login", email: staff, password: "OriginalStaffPassword-123" });
  const status = (response, email = staff) => response.body.items.find(row => row.email === email);
  const firstSession = (await login()).headers["set-cookie"].split(";")[0];
  assert.equal((await write("update-user-access", { role: "owner" })).status, 400);
  assert.equal((await write("update-user-access", { areaAccess: { reports: "false" } })).status, 400);
  const promoted = await write("update-user-access", { role: "admin" });
  assert.equal(status(promoted).role, "admin");
  assert.equal((await request("GET", null, { cookie: firstSession }, { scope: "me" })).body.principal, null);

  const changed = await write("update-user-access", { role: "user", areaAccess: { reports: false }, technician: true });
  assert.equal(status(changed).role, "user");
  assert.deepEqual(status(changed).areaAccess, { reports: false });
  assert.equal(status(changed).technician, true);
  const secondSession = (await login()).headers["set-cookie"].split(";")[0];
  assert.equal(status(await write("set-user-status", { status: "disabled" })).status, "disabled");
  assert.equal((await login()).status, 403);
  const restored = status(await write("set-user-status", { status: "active" }));
  assert.equal(restored.status, "active");
  assert.deepEqual(restored.areaAccess, { reports: false });
  assert.equal(restored.technician, true);
  assert.equal((await request("GET", null, { cookie: secondSession }, { scope: "me" })).body.principal, null);
  assert.equal((await login()).status, 200, "the same password works after reactivation");

  assert.equal(status(await write("remove-user-access", {}, invited), invited).status, "disabled");
  assert.equal(status(await write("set-user-status", { status: "active" }, invited), invited).status, "invited");
  assert.equal(rows("useraccess").get("v1|" + staff).locationIdsJson, '["shop-a"]');
}));

test("a location admin cannot edit their own account, a platform admin or accounts outside their scope", () => fixture(async ({ request, put }) => {
  const admin = "admin@example.test";
  const users = [
    { email: admin, locations: ["shop-a"], roles: ["authenticated", "admin"] },
    { email: "shared@example.test", locations: ["shop-a", "shop-b"], roles: ["authenticated"] },
    { email: "foreign@example.test", locations: ["shop-b"], roles: ["authenticated"] },
    { email: "platform@example.test", locations: ["shop-a"], roles: ["authenticated", "admin"], isSuperAdmin: true }
  ];
  for (const user of users) put("useraccess", { partitionKey: "v1", rowKey: user.email, email: user.email, status: "active",
    locationIdsJson: JSON.stringify(user.locations), rolesJson: JSON.stringify(user.roles), isSuperAdmin: user.isSuperAdmin });
  const cookie = "pf_session=" + (await issueSession({ email: admin, userId: admin })).token;
  const headers = { cookie, "x-tenant-id": "shop-a" };
  const listed = await request("GET", null, headers, { scope: "users" });
  const restriction = email => listed.body.items.find(user => user.email === email)?.accountRestriction;
  assert.equal(restriction(admin), "self");
  assert.equal(restriction("platform@example.test"), "super-admin");
  assert.equal(restriction("shared@example.test"), "other-locations");
  assert.equal(restriction("foreign@example.test"), undefined);
  for (const [email, expected] of users.map(user => [user.email, user.email === "foreign@example.test" ? 404 : 403])) {
    assert.equal((await request("POST", { op: "set-user-status", email, status: "disabled" }, headers)).status, expected);
    assert.equal((await request("POST", { op: "update-user-access", email, role: "admin" }, headers)).status, expected);
    assert.equal((await request("POST", { op: "delete-user", email }, headers)).status, expected);
  }
  assert.equal((await request("POST", { op: "update-user-access", email: "shared@example.test", technician: true }, headers)).status, 200);
}));

test("an invitation email sets up a password once and activates only the invited shop membership", () => invitationFixture(async ({ request, headers, messages, rows }) => {
  const email = "new-staff@example.test";
  const response = await request("POST", { op: "invite-user", name: "New Staff", email, role: "admin" }, headers);
  assert.equal(response.status, 200);
  assert.equal(response.body.emailSent, true);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].personalizations[0].to[0].email, email);
  assert.match(messages[0].subject, /Test Shop/);
  assert.match(messages[0].content[0].value, /72 hours \(3 days\)/);
  const token = passwordTokenFromEmail(messages[0]);
  const record = [...rows("authpasswordresets").values()][0];
  assert.equal(record.purpose, "invitation");
  assert.ok(Math.abs(Date.parse(record.expiresAt) - Date.now() - 72 * 3600000) < 5000);
  assert.doesNotMatch(JSON.stringify(response.body), new RegExp(token));
  assert.equal(rows("useraccess").get("v1|" + email).status, "invited");
  assert.equal(rows("authlocalaccounts").size, 0);
  const setup = await request("POST", { op: "reset-password", token, password: "InvitedPassword-123" });
  assert.equal(setup.status, 200);
  const user = rows("useraccess").get("v1|" + email);
  assert.equal(user.status, "active");
  assert.equal(user.emailVerified, true);
  assert.deepEqual(JSON.parse(user.locationIdsJson), ["tenant-a"]);
  assert.equal(Boolean(user.isSuperAdmin), false);
  assert.equal((await request("POST", { op: "reset-password", token, password: "ReplayedPassword-123" })).status, 400);
  const login = await request("POST", { op: "password-login", email, password: "InvitedPassword-123" });
  assert.equal(login.status, 200);
  const profile = await request("GET", null, { cookie: login.headers["set-cookie"].split(";")[0] }, { scope: "me" });
  assert.equal(profile.body.profile.defaultLocationId, "tenant-a");
  assert.equal(profile.body.profile.accessLocked, false);
}));

test("mail rejection reports the saved invitation accurately and a retry does not duplicate the user", () => invitationFixture(async ({ request, headers, rejectEmail, rows }) => {
  rejectEmail();
  const payload = { op: "invite-user", name: "New Staff", email: "new-staff@example.test", role: "user" };
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await request("POST", payload, headers);
    assert.equal(response.status, 503);
    assert.equal(response.body.ok, false);
    assert.equal(response.body.emailSent, false);
    assert.equal(response.body.code, "INVITATION_EMAIL_FAILED");
    assert.match(response.body.error, /saved.*could not be sent.*Resend invite/);
    assert.ok(response.body.items.some(item => item.email === payload.email && item.status === "invited"));
  }
  assert.equal([...rows("useraccess").values()].filter(row => row.email === payload.email).length, 1);
}));

test("invitation links last three days while ordinary reset links still expire after one hour", () => fixture(async ({ client }) => {
  const store = client("authpasswordresets");
  const now = Date.now();
  const originalNow = Date.now;
  const invitation = await issuePasswordSetupInvitation(store, "staff@example.test");
  const expiredInvitation = await issuePasswordSetupInvitation(store, "staff@example.test");
  const reset = await issuePasswordReset(store, "staff@example.test");
  try {
    Date.now = () => now + 48 * 3600000;
    assert.equal(await claimPasswordReset(store, reset), null);
    assert.equal(await claimPasswordReset(store, invitation), "staff@example.test");
    assert.equal(await claimPasswordReset(store, invitation), null);
    Date.now = () => now + 73 * 3600000;
    assert.equal(await claimPasswordReset(store, expiredInvitation), null);
  } finally { Date.now = originalNow; }
}));

test("admin password resets email a valid token and surface mail failures", () => invitationFixture(async ({ request, headers, messages, put, rejectEmail }) => {
  const email = "existing@example.test";
  put("useraccess", { partitionKey: "v1", rowKey: email, email, status: "active", locationIdsJson: '["tenant-a"]' });
  const response = await request("POST", { op: "reset-user-password", email }, headers);
  assert.equal(response.status, 200);
  const token = passwordTokenFromEmail(messages[0]);
  assert.equal((await request("POST", { op: "reset-password", token, password: "ResetPassword-123" })).status, 200);
  rejectEmail();
  const failed = await request("POST", { op: "reset-user-password", email }, headers);
  assert.equal(failed.status, 503);
  assert.match(failed.body.error, /could not be sent/);
}));

test("password login establishes a secure session and profile checks do not clear a new login", () => fixture(async ({ request, put }) => {
  const password = hashPassword("FixturePassword-123");
  put("authlocalaccounts", { partitionKey: "v1", rowKey: "staff@example.test", passwordHash: password.hash,
    passwordSalt: password.salt, passwordIterations: password.iterations });
  const login = await request("POST", { op: "password-login", email: "staff@example.test", password: "FixturePassword-123" });
  assert.equal(login.status, 200);
  assert.match(login.headers["set-cookie"], /pf_session=.+; Path=.+Secure/);
  const cookie = login.headers["set-cookie"].split(";")[0];
  const profile = await request("GET", null, { cookie }, { scope: "me" });
  assert.equal(profile.body.principal.email, "staff@example.test");
  assert.equal(profile.headers["set-cookie"], undefined);
  const anonymous = await request("GET", null, {}, { scope: "me" });
  assert.equal(anonymous.body.principal, null);
  assert.equal(anonymous.headers["set-cookie"], undefined);
}));

test("profile-store failure returns an error without clearing a valid cookie", () => fixture(async ({ request, put }) => {
  const { createHash } = require("node:crypto");
  put("authsessions", { partitionKey: "v1", rowKey: createHash("sha256").update("saved").digest("hex"),
    email: "staff@example.test", expiresAt: new Date(Date.now() + 60000).toISOString() });
  const original = TableClient.fromConnectionString;
  TableClient.fromConnectionString = (connection, name) => name === "useraccess"
    ? { async createTable() {}, async getEntity() { throw new Error("private SQL details"); } }
    : original(connection, name);
  const response = await request("GET", null, { cookie: "pf_session=saved" }, { scope: "me" });
  assert.ok(response.status >= 500);
  assert.equal(response.headers["set-cookie"], undefined);
  assert.doesNotMatch(JSON.stringify(response.body), /private SQL details/);
}));

test("single-use reset updates the password, activates the invite, and revokes previous sessions", () => fixture(async ({ request, put, client, rows }) => {
  const email = "invited@example.test";
  put("useraccess", { partitionKey: "v1", rowKey: email, email, status: "invited",
    locationIdsJson: '["tenant-a"]', defaultLocationId: "tenant-a" });
  put("authsessions", { partitionKey: "v1", rowKey: "old-session", email });
  const token = await issuePasswordReset(client("authpasswordresets"), email);
  const reset = await request("POST", { op: "reset-password", token, password: "NewPassword-123" });
  assert.equal(reset.status, 200);
  assert.equal(rows("authsessions").size, 0);
  assert.equal(rows("useraccess").get("v1|" + email).status, "active");
  const replay = await request("POST", { op: "reset-password", token, password: "WrongPassword-123" });
  assert.equal(replay.status, 400);
  const login = await request("POST", { op: "password-login", email, password: "NewPassword-123" });
  assert.equal(login.status, 200);
}));

test("reset tokens expire and concurrent consumption cannot reset twice", () => fixture(async ({ request, client, rows, put }) => {
  put("authlocalaccounts", { partitionKey: "v1", rowKey: "staff@example.test", email: "staff@example.test" });
  const token = await issuePasswordReset(client("authpasswordresets"), "staff@example.test");
  const record = [...rows("authpasswordresets").values()][0];
  assert.doesNotMatch(JSON.stringify(record), new RegExp(token));
  record.expiresAt = "2000-01-01T00:00:00Z";
  assert.equal((await request("POST", { op: "reset-password", token, password: "NewPassword-123" })).status, 400);
  const fresh = await issuePasswordReset(client("authpasswordresets"), "staff@example.test");
  const responses = await Promise.all([1, 2].map(() => request("POST", {
    op: "reset-password", token: fresh, password: "NewPassword-123"
  })));
  assert.deepEqual(responses.map(result => result.status).sort(), [200, 400]);
}));

test("signup cannot claim an existing staff email without mailbox verification", () => fixture(async ({ request, put, rows }) => {
  put("useraccess", { partitionKey: "v1", rowKey: "existing@example.test", email: "existing@example.test", status: "invited" });
  const response = await request("POST", {
    op: "password-signup", email: "existing@example.test", password: "SyntheticPassword-123", displayName: "Pretender", phone: "5125550100"
  });
  assert.equal(response.status, 409);
  assert.equal(rows("authlocalaccounts").size, 0);
}));

test("protected data checks tenant membership and rejects forged development identity", () => fixture(async ({ put }) => {
  const { createHash } = require("node:crypto");
  put("authsessions", { partitionKey: "v1", rowKey: createHash("sha256").update("saved").digest("hex"),
    email: "staff@example.test", expiresAt: new Date(Date.now() + 60000).toISOString() });
  put("useraccess", { partitionKey: "v1", rowKey: "staff@example.test", status: "active", locationIdsJson: '["tenant-a"]' });
  const allowed = {};
  assert.ok(await requirePrincipal(allowed, { headers: { cookie: "pf_session=saved", "x-tenant-id": "tenant-a" } }));
  const denied = {};
  assert.equal(await requirePrincipal(denied, { headers: { cookie: "pf_session=saved", "x-tenant-id": "tenant-b" } }), null);
  assert.equal(denied.res.status, 403);
  const spoofed = {};
  assert.equal(await requirePrincipal(spoofed, { headers: { host: "localhost:7071", "x-dev-user-email": "staff@example.test" } }), null);
  assert.equal(spoofed.res.status, 401);
}));

test("federated profile bootstrap supplies the app cookie needed by protected staff endpoints", () => fixture(async ({ request, put }) => {
  put("useraccess", { partitionKey: "v1", rowKey: "staff@example.test", email: "staff@example.test",
    status: "active", locationIdsJson: '["tenant-a"]', defaultLocationId: "tenant-a" });
  const principal = Buffer.from(JSON.stringify({ userId: "staff", userDetails: "staff@example.test",
    identityProvider: "aad", userRoles: ["authenticated"] })).toString("base64");
  const response = await request("GET", null, { "x-ms-client-principal": principal }, { scope: "me" });
  assert.equal(response.status, 200);
  assert.match(response.headers["set-cookie"], /pf_session=/);
}));

test("subscription billing cannot activate a hosted workspace from entered card details", () => fixture(async ({ request, put, rows }) => {
  process.env.SUBSCRIPTION_BILLING_ENABLED = "true";
  const email = "staff@example.test";
  const principal = Buffer.from(JSON.stringify({ userId: "staff", userDetails: email,
    identityProvider: "aad", userRoles: ["authenticated"] })).toString("base64");
  const headers = { "x-ms-client-principal": principal };
  put("useraccess", { partitionKey: "v1", rowKey: email, email, status: "active",
    locationIdsJson: '["tenant-a"]', defaultLocationId: "tenant-a" });
  put("tenants", { partitionKey: "v1", rowKey: "tenant-a", name: "Expired Shop",
    billingStatus: "pending", trialEndsAt: "2000-01-01T00:00:00Z" });
  const profile = await request("GET", null, headers, { scope: "me" });
  assert.equal(profile.body.profile.billingStatus, "pending");
  assert.equal(profile.body.profile.accessLocked, true);
  for (const cardNumber of ["9999999999999999", "4111111111111111"]) {
    const response = await request("POST", { op: "update-billing", locationId: "tenant-a",
      billing: { cardNumber } }, headers);
    assert.equal(response.status, 503);
    assert.match(response.body.error, /subscription billing is being configured/);
    assert.equal(rows("tenants").get("v1|tenant-a").billingStatus, "pending");
  }
  rows("tenants").get("v1|tenant-a").billingStatus = "sandbox";
  assert.equal((await request("GET", null, headers, { scope: "me" })).body.profile.accessLocked, true);
}));

test("protected endpoints use current membership roles after an admin is demoted", () => fixture(async ({ put }) => {
  const { createHash } = require("node:crypto");
  put("authsessions", { partitionKey: "v1", rowKey: createHash("sha256").update("saved").digest("hex"),
    email: "staff@example.test", rolesJson: '["authenticated","admin"]',
    expiresAt: new Date(Date.now() + 60000).toISOString() });
  put("useraccess", { partitionKey: "v1", rowKey: "staff@example.test", status: "active",
    locationIdsJson: '["tenant-a"]', rolesJson: '["authenticated"]' });
  const principal = await requirePrincipal({}, {
    headers: { cookie: "pf_session=saved", "x-tenant-id": "tenant-a" }
  });
  assert.deepEqual(principal.userRoles, ["authenticated"]);
}));

test('complimentary access survives an expired trial while revoked users remain locked', () => fixture(async ({ request, put, rows }) => {
  const email = 'staff@example.test';
  const principal = Buffer.from(JSON.stringify({ userId: 'staff', userDetails: email,
    identityProvider: 'aad', userRoles: ['authenticated'] })).toString('base64');
  const headers = { 'x-ms-client-principal': principal };
  put('useraccess', { partitionKey: 'v1', rowKey: email, email, status: 'active',
    locationIdsJson: '["tenant-a"]', defaultLocationId: 'tenant-a' });
  put('tenants', { partitionKey: 'v1', rowKey: 'tenant-a', name: 'Existing Shop',
    billingStatus: 'trial', trialEndsAt: '2000-01-01T00:00:00Z' });
  const profile = await request('GET', null, headers, { scope: 'me' });
  assert.equal(profile.body.profile.billingStatus, 'complimentary');
  assert.equal(profile.body.profile.accessLocked, false);
  assert.equal(profile.body.profile.trialEndsAt, '');
  rows('useraccess').get('v1|' + email).accessRevoked = true;
  assert.equal((await request('GET', null, headers, { scope: 'me' })).body.profile.accessLocked, true);
}));

async function dataSession(context) {
  const { createHash } = require('node:crypto');
  context.put('authsessions', { partitionKey: 'v1', rowKey: createHash('sha256').update('data-test').digest('hex'),
    email: 'staff@example.test', expiresAt: new Date(Date.now() + 60000).toISOString() });
  context.put('useraccess', { partitionKey: 'v1', rowKey: 'staff@example.test', email: 'staff@example.test',
    status: 'active', rolesJson: '["authenticated","admin"]', locationIdsJson: '["tenant-a"]' });
  return async (handler, method, body) => {
    const result = { log: context.log };
    await handler(result, { method, url: '/api/customers', headers: { cookie: 'pf_session=data-test', 'x-tenant-id': 'tenant-a' }, body, query: {} });
    return result.res;
  };
}

test('customer API saves separate vehicle edits and exposes legacy vehicles without losing the primary', () => fixture(async context => {
  const invoke = await dataSession(context);
  const customers = require('../customers');
  const created = await invoke(customers, 'POST', { name: 'Vehicle Customer', phone: '+15125550100', vehicleYear: '2013', vehicleMake: 'Ford', vehicleModel: 'Raptor' });
  assert.equal(created.status, 200);
  const list = await invoke(customers, 'GET');
  const customer = list.body.find(row => row.id === created.body.id);
  assert.equal(customer.vehicles.length, 1);
  const second = { id: 'second-vehicle', vin: '1J4FA49S14P123456', vehicleYear: '2021', vehicleMake: 'Jeep', vehicleModel: 'Wrangler' };
  const updated = await invoke(customers, 'POST', { id: customer.id, vehicles: [...customer.vehicles, second], primaryVehicleId: customer.primaryVehicleId });
  assert.equal(updated.status, 200);
  const saved = (await invoke(customers, 'GET')).body.find(row => row.id === customer.id);
  assert.equal(saved.vehicles.length, 2);
  assert.equal(saved.vehicleModel, 'Raptor');
  assert.equal(saved.vehicles[1].vehicleModel, 'Wrangler');
  const duplicate = await invoke(customers, 'POST', { op: 'findduplicates', vin: second.vin });
  assert.equal(duplicate.body.items[0].id, customer.id);
  assert.ok(duplicate.body.items[0].reasons.includes('vin'));
  await invoke(customers, 'POST', { id: customer.id, vehicles: [saved.vehicles[1]] });
  const removed = (await invoke(customers, 'GET')).body.find(row => row.id === customer.id);
  assert.equal(removed.vehicles.length, 1);
  assert.equal(removed.vehicleModel, 'Wrangler');
}));

test('a business reset rejects stale document uploads and allows documents from the fresh generation', () => fixture(async context => {
  const invoke = await dataSession(context);
  const documents = require('../service-documents');
  const version = 'fresh-business-generation';
  context.put('appsettings', { partitionKey: 'tenant-a', rowKey: 'business.dataResetVersion', valueJson: JSON.stringify(version) });
  const document = { id: 'stale-invoice', documentType: 'invoice', customerName: 'Old browser customer' };
  const stale = await invoke(documents, 'POST', { id: document.id, document });
  assert.equal(stale.status, 409);
  const workitems = require('../workitems');
  const staleCard = await invoke(workitems, 'POST', { title: 'Old quote [doc=stale-invoice]', laneId: 'quotes' });
  assert.equal(staleCard.status, 409);
  assert.equal(staleCard.body.code, 'BUSINESS_DATA_RESET');
  assert.equal(stale.body.code, 'BUSINESS_DATA_RESET');
  assert.equal(context.rows('servicedocuments').size, 0);
  const empty = await invoke(documents, 'GET');
  assert.equal(empty.body.resetVersion, version);
  assert.deepEqual(empty.body.items, []);
  const fresh = await invoke(documents, 'POST', { id: document.id, document, resetVersion: version });
  assert.equal(fresh.status, 200);
  const freshCard = await invoke(workitems, 'POST', { title: 'New quote [doc=stale-invoice]', laneId: 'quotes' });
  assert.equal(freshCard.status, 200);
  assert.equal(context.rows('servicedocuments').size, 1);
}));

test('a linked appointment and its parts needs retain the job vehicle instead of the customer primary', () => fixture(async context => {
  const invoke = await dataSession(context);
  context.put('customers', { partitionKey: 'tenant-a', rowKey: 'multi-car', name: 'Vehicle Customer', vehicleYear: '2013', vehicleMake: 'Ford', vehicleModel: 'Raptor' });
  context.put('workitems', { partitionKey: 'tenant-a', rowKey: 'paid-job', jobId: 'job-1', invoiceId: 'jeep-invoice', customerId: 'multi-car' });
  context.put('servicedocuments', { partitionKey: 'tenant-a', rowKey: 'jeep-invoice', documentJson: JSON.stringify({ id: 'jeep-invoice',
    documentType: 'invoice', stage: 'accepted', customerId: 'multi-car', vehicle: '2021 Jeep Wrangler Sport', vehicleId: 'jeep-vehicle' }) });
  const schedule = require('../schedule');
  const created = await invoke(schedule, 'POST', { customerId: 'multi-car', workItemId: 'paid-job', resource: 'bay-1',
    start: '2026-11-23T09:00:00', end: '2026-11-23T11:00:00', partRequests: [{ partName: 'Jeep part', qty: 1 }] });
  assert.equal(created.status, 200);
  let saved = (await invoke(schedule, 'GET')).body[0];
  assert.equal(saved.vehicle, '2021 Jeep Wrangler Sport');
  assert.equal(saved.vehicleId, 'jeep-vehicle');
  assert.equal([...context.rows('inventoryneeds').values()][0].vehicle, '2021 Jeep Wrangler Sport');
  await invoke(schedule, 'POST', { id: created.body.id, start: '2026-11-23T10:00:00', end: '2026-11-23T12:00:00' });
  saved = (await invoke(schedule, 'GET')).body[0];
  assert.equal(saved.vehicle, '2021 Jeep Wrangler Sport');
  assert.equal([...context.rows('inventoryneeds').values()][0].vehicle, '2021 Jeep Wrangler Sport');
}));

test("shop invitations and password resets use the stored membership and never log account links as customer mail", t =>
  invitationFixture(async ({ request, headers, messages, put, rows }) => {
    for (const [key, value] of Object.entries({
      EXODUS_STOREFRONT_TENANT_ID: "tenant-a",
      EMAIL_SENDER_DOMAINS_JSON: JSON.stringify({
        "tenant-a": { id: 42, domain: "exodus4x4.com", fallbackFrom: "backup@exodus4x4.com" }
      })
    })) {
      const old = process.env[key];
      process.env[key] = value;
      t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
    }
    const email = "service-advisor@example.test";
    put("emailtemplates", { partitionKey: "tenant-a", rowKey: "__sender__",
      fromEmail: "support@exodus4x4.com", replyTo: "support@exodus4x4.com" });
    const invite = await request("POST", { op: "invite-user", email, name: "Advisor" }, headers);
    assert.equal(invite.status, 200);
    assert.equal(messages[0].from.email, "support@exodus4x4.com");
    assert.equal(messages[0].reply_to.email, "support@exodus4x4.com");
    passwordTokenFromEmail(messages[0]);
    assert.equal((await request("POST", { op: "reset-user-password", email }, headers)).status, 200);
    assert.equal(messages[1].from.email, "support@exodus4x4.com");
    rows("emailtemplates").clear();
    const reset = target => request("POST", { op: "request-password-reset", email: target,
      tenantId: target === email ? "other" : "tenant-a" });
    assert.equal((await reset(email)).status, 200);
    assert.equal(messages[2].from.email, "backup@exodus4x4.com");
    assert.equal(messages[2].reply_to.email, "backup@exodus4x4.com");
    passwordTokenFromEmail(messages[2]);
    const other = "other@example.test";
    put("useraccess", { partitionKey: "v1", rowKey: other, email: other,
      status: "active", locationIdsJson: '["other"]', defaultLocationId: "other" });
    assert.equal((await reset(other)).status, 200);
    assert.equal(messages[3].from.email, "sender@example.test");
    assert.equal(rows("emailmessages").size, 0);
  }));
