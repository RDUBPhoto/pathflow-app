const test = require("node:test");
const assert = require("node:assert/strict");
const { TableClient } = require("../_shared/table-client");
const customers = require("../customers");

test("a single customer lookup stays in the selected shop without reading the directory", async t => {
  const original = process.env;
  process.env = { ...original, PATHFLOW_ENVIRONMENT: "development", STORAGE_CONNECTION_STRING: "UseDevelopmentStorage=true", DATA_BACKEND: "table" };
  delete process.env.WEBSITE_SITE_NAME;
  delete process.env.WEBSITE_HOSTNAME;
  t.after(() => { process.env = original; });
  const reads = [];
  let scans = 0;
  t.mock.method(TableClient, "fromConnectionString", (_, table) => ({
    async createTable() {},
    async getEntity(tenant, id) {
      if (table === "customers") {
        reads.push([tenant, id]);
        if (id === "outage") throw Object.assign(new Error("Storage unavailable"), { statusCode: 503 });
        if (id === "profile" && tenant === "shop") return { rowKey: id, email: "current@example.test" };
      }
      throw Object.assign(new Error("Missing"), { statusCode: 404 });
    },
    async *listEntities() {
      if (table === "customers") {
        scans++;
        yield { rowKey: "profile" };
      }
    }
  }));
  const get = async (query, tenant = "shop") => {
    const context = { log: { error() {} } };
    await customers(context, { method: "GET", query, headers: {
      host: "localhost:7071", "x-tenant-id": tenant, "x-dev-user-email": "staff@example.test",
      "x-dev-user-roles": "authenticated,admin"
    } });
    return context.res;
  };
  const found = await get({ customerId: "profile" });
  assert.equal(found.status, 200);
  assert.equal(found.body.length, 1);
  assert.equal(found.body[0].email, "current@example.test");
  assert.deepEqual((await get({ customerId: "profile" }, "other")).body, []);
  assert.deepEqual((await get({ customerId: "  " })).body, []);
  assert.equal((await get({ customerId: "outage" })).status, 500);
  assert.deepEqual(reads, [["shop", "profile"], ["other", "profile"], ["shop", "outage"]]);
  assert.equal(scans, 0);
  assert.equal((await get({})).body[0].id, "profile");
  assert.equal(scans, 1);
});
