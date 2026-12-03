const test = require("node:test");
const assert = require("node:assert/strict");
const { TableClient } = require("../_shared/table-client");
const { BUSINESS_SOCIAL_LINKS_KEY, publicSocialLinks } = require("../_shared/business-social-links");
const settings = require("../settings");

test("only normalized HTTPS business profile URLs are published", () => {
  assert.deepEqual(publicSocialLinks({
    instagram: " https://instagram.com/exodus4x4/?igsh=tracking#fragment ",
    facebook: "https://m.facebook.com/profile.php?id=12345&ref=tracking",
    unrelated: "not published"
  }), {
    instagram: "https://www.instagram.com/exodus4x4",
    facebook: "https://www.facebook.com/profile.php?id=12345"
  });
  for (const value of [
    "http://instagram.com/exodus4x4", "//instagram.com/exodus4x4", "javascript:alert(1)",
    "https://instagram.com.evil.test/exodus4x4", "https://user@instagram.com/exodus4x4",
    "https://instagram.com/reel/ABC", "https://instagram.com/exodus4x4%2fwrong"
  ]) assert.deepEqual(publicSocialLinks({ instagram: value }), {});
  assert.deepEqual(publicSocialLinks({ facebook: "https://www.facebook.com/l.php?u=https://evil.test" }), {});
});

test("changing or removing business social links requires an admin at the selected location", async t => {
  const environment = { STORAGE_CONNECTION_STRING: "UseDevelopmentStorage=true", PATHFLOW_ENVIRONMENT: "development",
    DATA_BACKEND: "table", WEBSITE_SITE_NAME: undefined, WEBSITE_HOSTNAME: undefined };
  const before = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]));
  const assign = values => {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  assign(environment);
  t.after(() => assign(before));
  const rows = new Map();
  t.mock.method(TableClient, "fromConnectionString", () => ({
    async createTable() {},
    async getEntity(partition, id) {
      const row = rows.get(`${partition}:${id}`);
      if (!row) throw Object.assign(new Error("Missing"), { statusCode: 404 });
      return row;
    },
    async upsertEntity(row) { rows.set(`${row.partitionKey}:${row.rowKey}`, row); },
    async deleteEntity(partition, id) { rows.delete(`${partition}:${id}`); }
  }));
  async function call(roles, op, value, tenant = "social-link-test") {
    const context = {};
    await settings(context, { method: "POST", body: { key: BUSINESS_SOCIAL_LINKS_KEY, op, value },
      headers: { host: "localhost:7071", "x-tenant-id": tenant, "x-dev-user-email": "social@example.test", "x-dev-user-roles": roles } });
    return context.res;
  }
  const profile = { instagram: "https://www.instagram.com/exodus4x4" };
  assert.equal((await call("authenticated", "set", profile)).status, 403);
  assert.deepEqual((await call("authenticated,admin", "set", profile)).body.value, profile);
  assert.equal((await call("authenticated,admin", "set", { facebook: "https://example.com/page" })).status, 400);
  assert.equal((await call("authenticated", "delete")).status, 403);
  assert.equal((await call("authenticated,admin", "delete", undefined, "other-location")).status, 200);
  assert.deepEqual(JSON.parse(rows.get(`social-link-test:${BUSINESS_SOCIAL_LINKS_KEY}`).valueJson), profile);
  assert.deepEqual((await call("authenticated,admin", "set", { instagram: "", facebook: "" })).body.value, {});
});
