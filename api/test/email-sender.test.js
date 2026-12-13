const test = require("node:test");
const assert = require("node:assert/strict");
const { TableClient } = require("../_shared/table-client");
const emailHandler = require("../email");
const { sendOutboundEmail } = emailHandler;

test("customer email uses the current location's business name rather than a personal sender", async t => {
  const env = {
    EMAIL_MODE: "sendgrid", EMAIL_FROM: "verified@example.test", SENDGRID_API_KEY: "fixture-key",
    STORAGE_CONNECTION_STRING: "UseDevelopmentStorage=true"
  };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  t.mock.method(TableClient, "fromConnectionString", (_, table) => ({
    async createTable() {},
    async getEntity(partition, id) {
      if (table === "emailtemplates" && id === "__sender__") {
        return { fromEmail: "owner@example.test", fromName: "Robert", replyTo: "shop@example.test" };
      }
      if (table === "appsettings" && id === "business.profile" && partition === "shop-a") {
        return { valueJson: JSON.stringify({ companyName: "Exodus 4x4" }) };
      }
      if (table === "tenants" && partition === "v1" && id === "shop-b") return { name: "Other Shop" };
      throw Object.assign(new Error("Not found"), { statusCode: 404 });
    },
    async upsertEntity() {}
  }));
  const payloads = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "https://api.sendgrid.com/v3/mail/send");
    payloads.push(JSON.parse(options.body));
    return new Response(null, { status: 202 });
  });
  for (const [tenant, subject, label] of [
    ["shop-a", "Quote for Robert", "Exodus 4x4"],
    ["shop-b", "Invoice", "Other Shop"],
    ["shop-c", "Invoice reminder", "Service Team"]
  ]) {
    await sendOutboundEmail({}, tenant, { to: "customer@example.test", subject, message: "Hi Robert", skipFooterTerms: true });
    const payload = payloads.at(-1);
    assert.deepEqual(payload.from, { email: "owner@example.test", name: label });
    assert.deepEqual(payload.reply_to, { email: "shop@example.test" });
    assert.equal(payload.subject, subject);
    assert.equal(payload.content[0].value, "Hi Robert");
  }
});

test("only admins can activate a sender on their workspace's verified domain", async t => {
  const env = {
    PATHFLOW_ENVIRONMENT: "development", EMAIL_MODE: "sendgrid", SENDGRID_API_KEY: "fixture-key",
    STORAGE_CONNECTION_STRING: "UseDevelopmentStorage=true",
    EMAIL_SENDER_DOMAINS_JSON: JSON.stringify({
      "shop-a": { id: 42, domain: "shop-a.example", suggestedFrom: "support@shop-a.example" }
    })
  };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const records = new Map();
  t.mock.method(TableClient, "fromConnectionString", () => ({
    async createTable() {},
    async getEntity(tenantId) { return records.get(tenantId); },
    async upsertEntity(row) { records.set(row.partitionKey, row); }
  }));
  let verified = false;
  t.mock.method(globalThis, "fetch", async url => {
    assert.match(url, /^https:\/\/api\.sendgrid\.com\/v3\/whitelabel\/domains\/42(?:\/validate)?$/);
    return Response.json({
      id: 42, domain: "shop-a.example", valid: verified,
      dns: { dkim: { type: "cname", host: "pfw._domainkey.shop-a.example", data: "dkim.sendgrid.example" } }
    });
  });

  async function request(op, { role = "admin", tenant = "shop-a", fromEmail = "support@shop-a.example" } = {}) {
    const context = {};
    await emailHandler(context, {
      method: "POST",
      headers: { host: "localhost", "x-dev-user-email": "test@example.test", "x-dev-user-roles": role, "x-tenant-id": tenant },
      body: { op, fromEmail }
    });
    return context.res;
  }

  assert.equal((await request("setSenderConfig", { role: "user" })).status, 403);
  assert.equal((await request("setSenderConfig", { tenant: "shop-b" })).status, 409);
  assert.equal((await request("setSenderConfig")).status, 409);
  assert.equal(records.size, 0);
  assert.equal((await request("check-sender-domain")).body.domain.records.length, 1);
  verified = true;
  assert.equal((await request("setSenderConfig", { fromEmail: "support@other.example" })).status, 409);
  assert.equal((await request("setSenderConfig")).body.sender.fromEmail, "support@shop-a.example");
  assert.equal(records.size, 1);
});
