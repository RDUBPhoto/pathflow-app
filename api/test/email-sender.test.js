const test = require("node:test");
const assert = require("node:assert/strict");
const { TableClient } = require("../_shared/table-client");
const { sendOutboundEmail } = require("../email");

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
