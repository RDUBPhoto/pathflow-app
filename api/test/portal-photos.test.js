const test = require("node:test");
const assert = require("node:assert/strict");
const { BlobServiceClient } = require("@azure/storage-blob");
const { TableClient } = require("../_shared/table-client");
const { managePortal } = require("../_shared/customer-portal");
const { photoOptions, sharePhotos, saveJobPhoto } = require("../_shared/portal-photos");
const portalEndpoint = require("../customer-portal");
const { BUSINESS_SOCIAL_LINKS_KEY } = require("../_shared/business-social-links");

test("a portal serves only explicitly shared, private photos for its exact customer and visit", async t => {
  const tenant = "photo-test";
  const tables = new Map();
  const blobs = new Map();
  const bytes = Buffer.from("UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==", "base64");
  t.mock.method(BlobServiceClient, "fromConnectionString", () => ({
    getContainerClient(name) {
      assert.equal(name, "job-attachments");
      return {
        async createIfNotExists() {},
        getBlockBlobClient(path) {
          return {
            async uploadData(buffer) { blobs.set(path, buffer); },
            async getProperties() { return { contentLength: blobs.get(path)?.length }; },
            async downloadToBuffer() { return blobs.get(path); }
          };
        }
      };
    }
  }));
  function table(name) {
    if (!tables.has(name)) tables.set(name, new Map());
    const rows = tables.get(name);
    const key = (partition, id) => JSON.stringify([partition, id]);
    return {
      async createTable() {},
      async getEntity(partition, id) {
        const row = rows.get(key(partition, id));
        if (!row) throw Object.assign(new Error("Not found"), { statusCode: 404 });
        return { ...row };
      },
      async createEntity(row) { rows.set(key(row.partitionKey, row.rowKey), { ...row }); },
      async upsertEntity(row, mode) {
        const id = key(row.partitionKey, row.rowKey);
        rows.set(id, { ...(mode === "Merge" ? rows.get(id) : null), ...row });
      },
      async *listEntities({ queryOptions: { filter } }) {
        const matches = [...filter.matchAll(/(\w+) eq '([^']*)'/g)];
        for (const row of rows.values()) {
          if (matches.every(([, field, value]) => row[field === "PartitionKey" ? "partitionKey" : field] === value)) yield { ...row };
        }
      }
    };
  }
  t.mock.method(TableClient, "fromConnectionString", (_, name) => table(name));
  const invoice = { id: "inv-1", invoiceNumber: "INV-1", documentType: "invoice", customerId: "customer-1", stage: "sent", total: 120, jobNumber: "JOB-1" };
  const anotherVisit = { ...invoice, id: "inv-2", jobNumber: "JOB-2" };
  const otherCustomer = { ...invoice, id: "inv-3", jobNumber: "JOB-3", customerId: "customer-2" };
  for (const doc of [invoice, anotherVisit, otherCustomer]) {
    await table("servicedocuments").createEntity({ partitionKey: tenant, rowKey: doc.id, documentJson: JSON.stringify(doc) });
  }
  const attachmentTable = table("attachments");
  const upload = (doc, data = bytes) => saveJobPhoto(attachmentTable, tenant, { rowKey: "job-" + doc.id },
    doc, { userId: "worker" }, "data:image/webp;base64," + data.toString("base64"));
  assert.equal((await upload(invoice, Buffer.from("<svg/>"))).status, 400);
  const chosen = (await upload(invoice)).body.id;
  const privatePhoto = (await upload(invoice)).body.id;
  const wrongVisitPhoto = (await upload(anotherVisit)).body.id;
  const otherCustomerPhoto = (await upload(otherCustomer)).body.id;
  const read = async (path, photoId, scope = tenant) => {
    const context = {};
    await portalEndpoint(context, { method: "GET", query: { photoId }, headers: {
      "x-tenant-id": scope, ...(path ? { "x-visit-token": path.split("#")[1] } : {})
    } });
    return context.res;
  };

  const options = await photoOptions(tenant, invoice.customerId, invoice.id);
  assert.deepEqual(new Set(options.body.photos.map(photo => photo.id)), new Set([chosen, privatePhoto]));
  assert.equal((await sharePhotos(tenant, otherCustomer.customerId, invoice.id, [chosen])).status, 404);
  assert.equal((await sharePhotos(tenant, invoice.customerId, invoice.id, [chosen, wrongVisitPhoto])).status, 409);
  assert.equal((await sharePhotos(tenant, invoice.customerId, invoice.id, [otherCustomerPhoto])).status, 409);
  const existing = await managePortal(tenant, invoice.id, "issue");
  assert.deepEqual((await read(existing.path)).body.photos, []);
  assert.deepEqual((await read(existing.path)).body.socialLinks, {});
  const shared = await sharePhotos(tenant, invoice.customerId, invoice.id, [chosen]);
  assert.equal(shared.status, 200);
  assert.equal(shared.body.path, existing.path);
  await table("appsettings").createEntity({ partitionKey: "other-location", rowKey: BUSINESS_SOCIAL_LINKS_KEY,
    valueJson: JSON.stringify({ facebook: "https://www.facebook.com/OtherLocation" }) });
  await table("appsettings").createEntity({ partitionKey: tenant, rowKey: BUSINESS_SOCIAL_LINKS_KEY,
    valueJson: JSON.stringify({ instagram: "https://www.instagram.com/exodus4x4", facebook: "https://unsafe.test/page", internal: "not public" }) });
  const portal = (await read(shared.body.path)).body;
  assert.deepEqual(portal.photos.map(photo => photo.id), [chosen]);
  assert.deepEqual(portal.socialLinks, { instagram: "https://www.instagram.com/exodus4x4" });
  for (const id of [privatePhoto, wrongVisitPhoto, otherCustomerPhoto]) assert.equal((await read(shared.body.path, id)).status, 404);
  assert.equal((await read(shared.body.path, chosen, "other-location")).status, 404);
  assert.equal((await read("", chosen)).status, 404);
  const sameCustomerOther = await managePortal(tenant, anotherVisit.id, "issue");
  assert.equal((await read(sameCustomerOther.path, chosen)).status, 404);
  const image = await read(shared.body.path, chosen);
  assert.deepEqual(image.body, bytes);
  assert.equal(image.headers["content-type"], "image/webp");
  assert.equal(image.headers["cache-control"], "private, no-store");

  const rotated = await managePortal(tenant, invoice.id, "rotate");
  assert.equal((await read(shared.body.path, chosen)).status, 404);
  assert.equal((await read(rotated.path, chosen)).status, 200);
  await attachmentTable.upsertEntity({ partitionKey: tenant, rowKey: chosen, isArchived: true }, "Merge");
  assert.equal((await read(rotated.path, chosen)).status, 404);
  assert.deepEqual((await read(rotated.path)).body.photos, []);
});
