const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { Resolver } = require("node:dns/promises");
const https = require("node:https");
const { EventEmitter } = require("node:events");
const { Readable } = require("node:stream");
const test = require("node:test");
const { BlobServiceClient } = require("@azure/storage-blob");
const { TableClient } = require("../_shared/table-client");
const publicStorefront = require("../exodus-storefront");
const adminStorefront = require("../exodus-storefront-admin");
const checkout = require("../exodus-storefront-checkout");
const { AUTH_SESSION_COOKIE, issueSession } = require("../_shared/auth");
const { discountFor } = require("../_shared/exodus-promotions");
const { shopDate } = require("../_shared/exodus-shop-date");
const { readPublishedListing } = require("../_shared/exodus-storefront");
const { recordPageView, readOverview } = require("../_shared/exodus-analytics");

function memoryTables(t, { sqlStyle = false } = {}) {
  const tables = new Map();
  t.mock.method(TableClient, "fromConnectionString", (_connection, table) => {
    if (!tables.has(table)) tables.set(table, new Map());
    const rows = tables.get(table);
    const key = (partition, id) => partition + "|" + id;
    const entityKey = entity => key(entity.partitionKey, entity.rowKey);
    const stamp = () => sqlStyle ? { timestamp: randomUUID() } : { etag: randomUUID() };
    const client = {
      async createTable() {},
      async getEntity(partition, id) {
        const row = rows.get(key(partition, id));
        if (!row) throw Object.assign(new Error("Not found"), { statusCode: 404 });
        return { ...row };
      },
      async createEntity(entity) {
        if (rows.has(entityKey(entity))) throw Object.assign(new Error("Conflict"), { statusCode: 409 });
        rows.set(entityKey(entity), { ...entity, ...stamp() });
      },
      async upsertEntity(entity, mode) {
        const old = mode === "Replace" ? {} : rows.get(entityKey(entity));
        rows.set(entityKey(entity), { ...old, ...entity, ...stamp() });
      },
      async updateEntity(entity, mode, options = {}) {
        const current = rows.get(entityKey(entity));
        if (!current) throw Object.assign(new Error("Not found"), { statusCode: 404 });
        if (options.etag && options.etag !== current.etag) {
          throw Object.assign(new Error("Changed"), { statusCode: 412 });
        }
        const etag = randomUUID();
        rows.set(entityKey(entity), { ...(mode === "Replace" ? {} : current), ...entity, etag });
        return { etag };
      },
      async *listEntities({ queryOptions } = {}) {
        const filter = queryOptions?.filter || "";
        const conditions = [...filter.matchAll(/(\w+) eq (?:'([^']*)'|(true|false))/g)];
        for (const row of rows.values()) {
          const matches = conditions.every(([, rawField, text, flag]) => {
            const field = { PartitionKey: "partitionKey", RowKey: "rowKey" }[rawField] || rawField;
            return row[field] === (flag ? flag === "true" : text);
          });
          if (matches) yield { ...row };
        }
      }
    };
    if (sqlStyle) {
      delete client.updateEntity;
      client.replaceIfRevision = async (entity, revision, timestamp) => {
        const current = rows.get(entityKey(entity));
        if (!current || current.revision !== revision || (timestamp && current.timestamp !== timestamp)) return false;
        rows.set(entityKey(entity), { ...entity, ...stamp() });
        return true;
      };
    }
    return client;
  });
  return tables;
}

const origin = "http://localhost:4200";
const tenantId = "exodus-regression";
const jsonHeaders = { host: "localhost:7071", origin, "content-type": "application/json", "x-tenant-id": tenantId };
const adminHeaders = { ...jsonHeaders, "x-dev-user-email": "admin@example.test", "x-dev-user-roles": "admin" };

async function call(handler, body, headers = jsonHeaders, query = {}) {
  const context = { log: { error(errorType, cause) { throw cause || new Error(errorType); }, warn() {} } };
  await handler(context, { method: body ? "POST" : "GET", headers, body, query });
  return context.res;
}

function configure(t, overrides = {}) {
  const settings = {
    STORAGE_CONNECTION_STRING: "UseDevelopmentStorage=true",
    PATHFLOW_ENVIRONMENT: "development",
    EXODUS_STOREFRONT_TENANT_ID: tenantId,
    EXODUS_STOREFRONT_ORIGIN: origin,
    EXODUS_STOREFRONT_ALTERNATE_ORIGIN: undefined,
    EXODUS_EDITOR_PREVIEW_MODE: undefined,
    EXODUS_EDITOR_PREVIEW_KEY: undefined,
    EXODUS_EDITOR_PREVIEW_ORIGIN: undefined,
    WEBSITE_SITE_NAME: undefined,
    WEBSITE_HOSTNAME: undefined,
    EXODUS_CHECKOUT_MODE: undefined,
    EXODUS_STOREFRONT_PREVIEW_URL: undefined,
    EXODUS_WEBSITE_DNS_TARGET: undefined,
    ...overrides
  };
  const before = {};
  for (const [name, value] of Object.entries(settings)) {
    before[name] = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  t.after(() => {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

}

test("Public Exodus videos cache YouTube uploads and refresh without accessing storefront records", async t => {
  configure(t, { EXODUS_STOREFRONT_TENANT_ID: undefined });
  const feed = title => `<feed xmlns="http://www.w3.org/2005/Atom"><title>${title}</title></feed>`;
  let xml = feed("First response");
  let timestamp = Date.now();
  let requests = 0;
  t.mock.method(Date, "now", () => timestamp);
  t.mock.method(globalThis, "fetch", async url => {
    assert.equal(url, "https://www.youtube.com/feeds/videos.xml?channel_id=UCHvrLvamnltXb17GwnqygYQ");
    requests++;
    return xml ? new Response(xml) : new Response(null, { status: 503 });
  });

  const read = () => call(publicStorefront, null, jsonHeaders, { section: "videos" });
  const initial = await Promise.all([read(), read()]);
  assert.ok(initial.every(result => result.status === 200 && result.body.feed === xml));
  assert.equal(requests, 1);
  assert.equal((await call(publicStorefront)).status, 404);
  xml = feed("New upload");
  assert.equal((await read()).body.feed, feed("First response"));
  assert.equal(requests, 1);
  timestamp += 10 * 60_000;
  assert.equal((await read()).body.feed, xml);
  assert.equal(requests, 2);
  timestamp += 10 * 60_000;
  xml = "";
  assert.equal((await read()).body.feed, feed("New upload"));
  assert.equal((await read()).body.feed, feed("New upload"));
  assert.equal(requests, 3);
});

test("The licensed preview origin can use the storefront and sandbox checkout", async t => {
  const preview = "https://preview.example.test";
  configure(t, { EXODUS_STOREFRONT_ALTERNATE_ORIGIN: preview });
  memoryTables(t);
  const headers = { ...jsonHeaders, origin: preview };
  const checkoutRequest = { action: "unknown" };
  assert.equal((await call(publicStorefront, { website: "example" }, headers)).status, 200);
  assert.equal((await call(checkout, checkoutRequest, headers)).status, 400);
  for (const invalidOrigin of ["", "http://preview.example.test", "https://elsewhere.example"]) {
    assert.equal((await call(publicStorefront, { website: "example" }, { ...headers, origin: invalidOrigin })).status, 403);
    assert.equal((await call(checkout, checkoutRequest, { ...headers, origin: invalidOrigin })).status, 403);
  }
});

test("Only an active Exodus administrator can grant a single-use session for the isolated preview editor", async t => {
  const previewOrigin = "https://editor.example.test";
  const email = "owner@example.test";
  configure(t, {
    EXODUS_EDITOR_PREVIEW_MODE: "issuer",
    EXODUS_EDITOR_PREVIEW_KEY: "a".repeat(64),
    EXODUS_EDITOR_PREVIEW_ORIGIN: previewOrigin
  });
  memoryTables(t);
  const users = TableClient.fromConnectionString("", "useraccess");
  const access = { partitionKey: "v1", rowKey: email, status: "active", locationIdsJson: JSON.stringify([tenantId]) };
  await users.createEntity({ ...access, rolesJson: '["authenticated"]' });
  const session = await issueSession({ email, userRoles: ["admin"] });
  const headers = { ...jsonHeaders, cookie: `${AUTH_SESSION_COOKIE}=${session.token}` };
  const launch = { action: "open-editor-preview" };
  assert.equal((await call(adminStorefront, launch, adminHeaders)).status, 403);
  assert.equal((await call(adminStorefront, launch, headers)).status, 403);
  await users.upsertEntity({ ...access, rolesJson: '["authenticated","admin"]' }, "Merge");
  assert.equal((await call(adminStorefront, launch, { ...headers, "x-tenant-id": "another-shop" })).status, 404);
  assert.equal((await call(adminStorefront, launch, { ...headers, origin: "https://other.example.test" })).status, 403);
  const issued = await call(adminStorefront, launch, headers);
  assert.equal(issued.status, 200);
  const url = new URL(issued.body.url);
  assert.equal(url.origin + url.pathname, previewOrigin + "/exodus-editor-preview");
  assert.match(url.hash, /^#[a-f0-9]{64}\.\d{13}\.[a-f0-9]{64}$/);
  assert.deepEqual((await call(adminStorefront, null, headers, { section: "design" })).body, { editorPreviewAvailable: true });
  for (const action of ["save-design", "publish-design", "rollback-design"]) {
    assert.equal((await call(adminStorefront, { action }, headers)).status, 403);
  }
  const signIn = { action: "sign-in", ticket: url.hash.slice(1) };
  const previewHeaders = { host: url.host, origin: previewOrigin, "content-type": "application/json" };
  const previewCall = (body, headers = previewHeaders) => call(adminStorefront, body, headers, { section: "editor-preview" });

  assert.equal((await previewCall(signIn)).status, 404);
  process.env.EXODUS_EDITOR_PREVIEW_MODE = "preview";
  process.env.PATHFLOW_ENVIRONMENT = "staging";
  process.env.EXODUS_STOREFRONT_ORIGIN = previewOrigin;
  assert.equal((await previewCall(null)).status, 401);
  assert.equal((await previewCall(signIn, { ...previewHeaders, origin })).status, 403);
  assert.equal((await previewCall({ ...signIn, ticket: signIn.ticket.replace(/^./, char => char === "a" ? "b" : "a") })).status, 401);
  const attempts = await Promise.all([previewCall(signIn), previewCall(signIn)]);
  assert.deepEqual(attempts.map(item => item.status).sort(), [200, 401]);
  const setCookie = attempts.find(item => item.status === 200).headers["set-cookie"];
  assert.match(setCookie, /^__Host-pathflow-exodus-editor=/);
  assert.match(setCookie, /; HttpOnly; Secure; SameSite=Strict/);
  const signedIn = { ...previewHeaders, cookie: setCookie.split(";")[0] };
  assert.equal((await previewCall({ action: "save-listing" }, signedIn)).status, 400);
  assert.equal((await call(adminStorefront, null, { ...signedIn, "x-tenant-id": tenantId }, { section: "orders" })).status, 401);
});

test("Website overview counts scoped browser sessions, quote requests, and paid sales for the reporting period", async t => {
  configure(t);
  const tables = memoryTables(t);
  const visitor = randomUUID();
  const view = { action: "page-view", page: "shop", sessionId: visitor, tenantId: "another-shop", email: "ignored@example.test" };
  assert.equal((await call(publicStorefront, view, { ...jsonHeaders, origin: "https://elsewhere.example" })).status, 403);
  assert.equal((await call(publicStorefront, { ...view, page: "/quote?email=private" })).status, 400);
  assert.equal((await call(publicStorefront, view)).status, 202);
  const [recorded] = tables.get("exoduspageviews").values();
  assert.equal(recorded.partitionKey, tenantId);
  assert.equal(recorded.email, undefined);
  tables.get("exoduspageviews").clear();

  const now = new Date("2026-12-10T19:00:00Z");
  await recordPageView(tenantId, view, now);
  await recordPageView(tenantId, { ...view, page: "home" }, new Date("2026-12-04T06:00:00Z"));
  await recordPageView(tenantId, { ...view, sessionId: randomUUID() }, now);
  await recordPageView(tenantId, { ...view, sessionId: randomUUID() }, new Date("2026-12-04T05:59:00Z"));
  await recordPageView("another-shop", { ...view, sessionId: randomUUID() }, now);

  const orders = TableClient.fromConnectionString("", "exodusorders");
  for (const [rowKey, fields] of [
    ["customer-paid", {}], ["customer-pending", { paymentStatus: "pending" }],
    ["sandbox", { isTest: true }], ["outside-period", { placedAt: "2026-12-04T05:59:00Z" }],
    ["other-shop", { partitionKey: "another-shop" }]
  ]) {
    await orders.createEntity({ partitionKey: tenantId, rowKey, placedAt: now.toISOString(), paymentStatus: "paid",
      totalMinor: 12500, currency: "USD", ...fields });
  }
  const workItems = TableClient.fromConnectionString("", "workitems");
  await workItems.createEntity({ partitionKey: tenantId, rowKey: "exodus-real-quote", createdAt: now.toISOString(), intakeSource: "Exodus 4x4 website" });
  await workItems.createEntity({ partitionKey: tenantId, rowKey: "widget-quote", createdAt: now.toISOString(), intakeSource: "website-widget" });

  assert.equal((await call(adminStorefront, null, jsonHeaders, { section: "overview" })).status, 401);
  assert.equal((await call(adminStorefront, null, adminHeaders, { section: "overview", days: "365" })).status, 400);
  assert.equal((await call(adminStorefront, null, adminHeaders, { section: "overview", days: "90" })).status, 200);
  const report = await readOverview(tenantId, "staff-reviewer", "7", now);
  assert.deepEqual({
    views: report.pageViews, visitors: report.visitors, sales: report.paidSalesMinor,
    orders: report.orderCount, tests: report.testOrderCount, quotes: report.quoteRequests
  }, { views: 3, visitors: 2, sales: 12500, orders: 2, tests: 1, quotes: 1 });
  assert.deepEqual(report.dailyViews[0], { day: "2026-12-04", views: 1 });
  assert.equal(report.dailyViews.length, 7);
  assert.equal(report.topPages[0].page, "shop");
  assert.equal(report.recentOrders.length, 3);
});

test("Website overview excludes pre-launch activity even for the longest range", async t => {
  configure(t, { REPORTING_START_DATES_JSON: JSON.stringify({ [tenantId]: "2026-12-21" }) });
  memoryTables(t);
  const before = new Date("2026-12-21T05:59:59Z");
  const now = new Date("2026-12-21T06:00:00Z");
  for (const date of [before, now]) {
    await recordPageView(tenantId, { page: "home", sessionId: randomUUID() }, date);
    await TableClient.fromConnectionString("", "exodusorders").createEntity({
      partitionKey: tenantId, rowKey: randomUUID(), placedAt: date.toISOString(), paymentStatus: "paid",
      totalMinor: 2000, currency: "USD"
    });
    await TableClient.fromConnectionString("", "workitems").createEntity({
      partitionKey: tenantId, rowKey: "exodus-" + randomUUID(), createdAt: date.toISOString(), intakeSource: "Exodus 4x4 website"
    });
  }
  const report = await readOverview(tenantId, "staff", "90", now);
  assert.deepEqual(report.dailyViews, [{ day: "2026-12-21", views: 1 }]);
  assert.equal(report.visitors, 1);
  assert.equal(report.paidSalesMinor, 2000);
  assert.equal(report.quoteRequests, 1);
  assert.equal(report.recentOrders.length, 1);
});

test("manual product photos are private until publishing and follow the current listing", async t => {
  configure(t);
  const tables = memoryTables(t);
  const blobs = new Map();
  const missing = () => Object.assign(new Error("Not found"), { statusCode: 404 });
  t.mock.method(BlobServiceClient, "fromConnectionString", () => ({
    getContainerClient(name) {
      assert.equal(name, "storefront-product-photos");
      return { async createIfNotExists() {}, getBlockBlobClient(path) {
        assert(path.startsWith(`${tenantId}/`));
        return {
          async uploadData(bytes, options) {
            assert.equal(options.conditions.ifNoneMatch, "*");
            if (blobs.has(path)) throw Object.assign(new Error("Already uploaded"), { statusCode: 412 });
            blobs.set(path, bytes);
          },
          async getProperties() {
            if (!blobs.has(path)) throw missing();
            return { contentLength: blobs.get(path).length };
          },
          async downloadToBuffer() { return blobs.get(path); }
        };
      } };
    }
  }));
  const id = "lift-1";
  const dataUrl = bytes => `data:image/jpeg;base64,${bytes.toString("base64")}`;
  const jpegBytes = Buffer.concat([Buffer.from("ffd8ffe0", "hex"), Buffer.alloc(26000), Buffer.from("ffd9", "hex")]);
  const listing = { action: "save-listing", id, newInventory: true, onHand: 1, name: "Lift kit", brand: "Brand",
    sku: "LIFT-1", category: "Suspension", price: 10000, universal: true, applications: [] };
  const upload = { ...listing, photoDataUrl: dataUrl(jpegBytes) };
  assert.equal((await call(adminStorefront, upload)).status, 401);
  assert.equal((await call(adminStorefront, { ...listing, photoDataUrl: dataUrl(Buffer.from("not an image")) }, adminHeaders)).status, 400);
  assert.equal(tables.has("inventoryitems"), false);
  assert.equal(blobs.size, 0);
  const draft = (await call(adminStorefront, upload, adminHeaders)).body.listing;
  assert(!draft.published);
  assert.equal((await call(adminStorefront, upload, adminHeaders)).body.listing.photo, draft.photo);
  assert.equal(blobs.size, 1);
  const firstPhoto = Object.fromEntries(new URL(draft.photo, origin).searchParams);
  const preview = { section: "photo", id, v: firstPhoto.v };
  assert.equal((await call(adminStorefront, null, jsonHeaders, preview)).status, 401);
  assert.equal((await call(publicStorefront, null, jsonHeaders, firstPhoto)).status, 404);
  const adminPhoto = await call(adminStorefront, null, adminHeaders, preview);
  assert.equal(adminPhoto.headers["content-type"], "image/jpeg");
  assert.deepEqual(adminPhoto.body, jpegBytes);

  const published = { action: "save-listing", ...draft, published: true };
  assert.equal((await call(adminStorefront, published, adminHeaders)).status, 200);
  assert.deepEqual((await call(publicStorefront, null, jsonHeaders, firstPhoto)).body, jpegBytes);
  assert.equal((await call(publicStorefront)).body.products[0].photo, draft.photo);
  const replacementBytes = Buffer.from("ffd8ffe00102ffd9", "hex");
  const replacement = (await call(adminStorefront, { ...published, photoDataUrl: dataUrl(replacementBytes) }, adminHeaders)).body.listing;
  const updatedPhoto = Object.fromEntries(new URL(replacement.photo, origin).searchParams);
  assert.notEqual(replacement.photo, draft.photo);
  assert.equal((await call(publicStorefront, null, jsonHeaders, firstPhoto)).status, 404);
  assert.equal((await call(adminStorefront, published, adminHeaders)).status, 409);
  assert.deepEqual((await call(publicStorefront, null, jsonHeaders, updatedPhoto)).body, replacementBytes);

  const supplierUrl = "https://images.example.test/lift.jpg";
  assert.equal((await call(adminStorefront, { ...published, photo: supplierUrl }, adminHeaders)).body.listing.photo, supplierUrl);
  assert.equal((await call(publicStorefront, null, jsonHeaders, updatedPhoto)).status, 404);
});

test("Storefront contacts require a VIN and create or update a customer linked to a lead", async t => {
  configure(t);
  const tables = memoryTables(t);
  const vin = "1HGCM82633A004352";
  let lookupAvailable = true;
  const lookup = t.mock.method(globalThis, "fetch", async (url, { signal }) => {
    assert.equal(url, `https://vpic.nhtsa.dot.gov/api/vehicles/DecodeVinValuesExtended/${vin}?format=json`);
    assert.ok(signal instanceof AbortSignal);
    if (!lookupAvailable) throw new Error("Vehicle lookup unavailable");
    return Response.json({ Results: [{ ModelYear: "2003", Make: "HONDA", Model: "Accord", Trim: "EX" }] });
  });

  const message = { requestId: randomUUID(), name: "Test Contact", email: "contact@example.test", message: "Can you help?" };
  for (const vin of [undefined, "   ", "123", "1HGCM82633Q004352"]) {
    const invalid = await call(publicStorefront, { ...message, vin });
    assert.equal(invalid.status, 400);
    assert.match(invalid.body.error, /17-character VIN/);
  }
  assert.equal(lookup.mock.callCount(), 0);
  assert.equal(tables.has("workitems"), false);
  assert.equal(tables.has("customers"), false);

  const withVin = { ...message, vin: vin.toLowerCase() };
  assert.deepEqual((await call(publicStorefront, withVin)).body, { ok: true });
  assert.deepEqual((await call(publicStorefront, withVin)).body, { ok: true });
  assert.equal(lookup.mock.callCount(), 1);
  const leads = TableClient.fromConnectionString("", "workitems");
  const customers = TableClient.fromConnectionString("", "customers");
  const lead = await leads.getEntity(tenantId, `exodus-${message.requestId}`);
  const customer = await customers.getEntity(tenantId, lead.customerId);
  const lanes = TableClient.fromConnectionString("", "lanes");
  assert.equal((await lanes.getEntity(tenantId, lead.laneId)).name, "Leads");
  const savedVehicle = JSON.parse(customer.vehiclesJson).find(vehicle => vehicle.id === lead.vehicleId);
  for (const record of [lead, savedVehicle]) {
    assert.equal(record.vin, vin);
    assert.equal(record.vehicleYear, "2003");
    assert.equal(record.vehicleMake, "HONDA");
    assert.equal(record.vehicleModel, "Accord");
    assert.equal(record.vehicleTrim, "EX");
  }

  const followUp = { ...withVin, requestId: randomUUID(), phone: "5125550100", message: "Can I bring it in next week?" };
  assert.deepEqual((await call(publicStorefront, followUp)).body, { ok: true });
  const nextLead = await leads.getEntity(tenantId, `exodus-${followUp.requestId}`);
  assert.equal(nextLead.customerId, lead.customerId);
  assert.equal(nextLead.vehicleId, lead.vehicleId);
  assert.equal(nextLead.laneId, lead.laneId);
  assert.equal((await customers.getEntity(tenantId, lead.customerId)).phone, "+15125550100");
  assert.equal(tables.get("customers").size, 1);
  assert.equal(tables.get("workitems").size, 2);

  lookupAvailable = false;
  const unanswered = { ...withVin, requestId: randomUUID(), name: "Second Contact", email: "second@example.test" };
  assert.deepEqual((await call(publicStorefront, unanswered)).body, { ok: true });
  const unmatched = await leads.getEntity(tenantId, `exodus-${unanswered.requestId}`);
  assert.equal(unmatched.vin, vin);
  assert.equal(unmatched.vehicleModel, "");
  assert.equal(unmatched.message, message.message);
});

test("Exodus keeps storefront listings, lead capture, and order notifications scoped to their intended workflows", async t => {
  const ownerPreviewUrl = "https://lemon-desert-0aa54e110.5.azurestaticapps.net/exodus";
  configure(t, { EXODUS_STOREFRONT_PREVIEW_URL: ownerPreviewUrl });
  const orderSummary = unreadCount => ({ unreadCount, ownerPreviewUrl, websiteUrl: `${origin}/exodus`, websiteEnabled: true });
  const tables = memoryTables(t);
  const inventory = TableClient.fromConnectionString("", "inventoryitems");
  await inventory.createEntity({ partitionKey: tenantId, rowKey: "lift", name: "Internal lift", onHand: 5, cost: 50, vendor: "Private supplier" });
  await inventory.createEntity({ partitionKey: "another-shop", rowKey: "outside", name: "Another lift" });

  const form = { action: "save-form", buttonLabel: "Send a quote", confirmation: "Thanks!", includeBudget: false };
  assert.equal((await call(adminStorefront, form)).status, 401);
  assert.equal((await call(adminStorefront, form, { ...adminHeaders, "x-dev-user-roles": "user" })).status, 403);
  assert.equal((await call(adminStorefront, form, adminHeaders)).status, 200);

  const listing = {
    action: "save-listing", id: "lift", name: "Trail Lift", brand: "Brand", sku: "SKU-101", category: "Suspension",
    spec: "Check trim", price: 159900, filterAttributes: { liftHeight: "2.5 in" },
    applications: [{ from: 2020, through: 2023, make: "Jeep", model: "Wrangler" }]
  };
  assert.equal((await call(adminStorefront, { ...listing, id: "outside" }, adminHeaders)).status, 404);
  assert.equal((await call(adminStorefront, { ...listing, applications: [], published: true }, adminHeaders)).status, 400);
  assert.equal((await call(adminStorefront, listing, adminHeaders)).status, 200);
  const draftCatalog = await call(publicStorefront);
  assert.deepEqual(draftCatalog.body, {
    form: { buttonLabel: form.buttonLabel, confirmation: form.confirmation, includeBudget: false }, products: []
  });

  const { filterAttributes, ...olderEdit } = listing;
  assert.equal((await call(adminStorefront, { ...olderEdit, published: true }, adminHeaders)).status, 200);
  const catalog = await call(publicStorefront, null, { ...jsonHeaders, "x-tenant-id": "another-shop" });
  assert.deepEqual(catalog.body.products, [{
    id: "lift", name: "Trail Lift", brand: "Brand", sku: "SKU-101", category: "Suspension",
    unit: "", description: "", spec: "Check trim", photo: "", price: 159900, universal: false,
    applications: listing.applications, availability: "In stock", filterAttributes
  }]);

  const requestId = randomUUID();
  t.mock.method(globalThis, "fetch", async url => {
    assert.match(url, /DecodeVinValuesExtended\/1C4HJXDG7MW000001\?/);
    return Response.json({ Results: [{ ModelYear: "2021", Make: "JEEP", Model: "Wrangler" }] });
  });
  const quote = {
    requestId, name: "Test Lead", email: "quote@example.test", vin: "1C4HJXDG7MW000001",
    message: "Can you install this?", budget: "$10,000+", productId: "lift", tenantId: "another-shop", smsOptIn: true
  };
  assert.equal((await call(publicStorefront, quote, { ...jsonHeaders, origin: "https://elsewhere.example" })).status, 403);
  const responses = await Promise.all([
    call(publicStorefront, quote),
    call(publicStorefront, quote, { ...jsonHeaders, "x-tenant-id": "another-shop" })
  ]);
  assert.ok(responses.every(response => response.status === 200 && response.body.ok === true));
  assert.deepEqual(responses.map(response => response.body), [{ ok: true }, { ok: true }]);
  const leads = [...tables.get("workitems").values()];
  const customers = [...tables.get("customers").values()];
  assert.equal(leads.length, 1);
  assert.equal(customers.length, 1);
  assert.equal(leads[0].partitionKey, tenantId);
  assert.equal(leads[0].intakeSource, "Exodus 4x4 website");
  assert.equal(leads[0].vehicleYear, "2021");
  assert.equal(leads[0].storefrontInventoryItemId, "lift");
  assert.equal(leads[0].message, "Can you install this?\n\nRequested part: Trail Lift (SKU-101)");
  assert.equal(tables.has("smsmessages"), false);

  const countQuery = { section: "order-count" };
  const orderQuery = { section: "order", id: "order-01" };
  assert.deepEqual((await call(adminStorefront, null, adminHeaders, countQuery)).body, orderSummary(0));
  assert.equal((await call(adminStorefront, null, jsonHeaders, countQuery)).status, 401);
  assert.equal((await call(adminStorefront, null, { ...adminHeaders, "x-dev-user-roles": "user" }, orderQuery)).status, 403);
  const orderStore = TableClient.fromConnectionString("", "exodusorders");
  const detail = {
    customer: { email: "buyer@example.test" },
    shippingAddress: { recipient: "Order Buyer", line1: "100 Example Way" },
    lines: [{ name: "Trail Lift", sku: "SKU-101", quantity: 1, totalMinor: 159900 }],
    shipments: [{ carrier: "Parcel Carrier", trackingNumber: "SHIP-01", trackingUrl: "https://carrier.example/SHIP-01" }],
    vendorOrders: [{ vendorName: "Parts Vendor", orderNumber: "VEND-01", orderUrl: "javascript:invalid" }]
  };
  await orderStore.createEntity({
    partitionKey: tenantId, rowKey: "order-01", number: "EX-1001", placedAt: "2026-12-09T17:00:00Z",
    status: "submitted", customerName: "Order Buyer", currency: "USD", totalMinor: 170000,
    paymentStatus: "paid", fulfillmentStatus: "shipped", detailsJson: JSON.stringify(detail)
  });
  await orderStore.createEntity({ partitionKey: tenantId, rowKey: "unfinished-cart" });
  await orderStore.createEntity({ partitionKey: "another-shop", rowKey: "external-order", placedAt: "2026-12-09T17:00:00Z" });

  const list = await call(adminStorefront, null, adminHeaders, { section: "orders" });
  assert.equal(list.body.orders.length, 1);
  assert.equal(list.body.orders[0].number, "EX-1001");
  assert.equal(list.body.orders[0].isNew, true);
  assert.equal("shippingAddress" in list.body.orders[0], false);
  const selected = await call(adminStorefront, null, adminHeaders, orderQuery);
  assert.equal(selected.body.order.shippingAddress.line1, "100 Example Way");
  assert.equal(selected.body.order.lines[0].sku, "SKU-101");
  assert.equal(selected.body.order.shipments[0].trackingUrl, detail.shipments[0].trackingUrl);
  assert.equal(selected.body.order.vendorOrders[0].orderUrl, "");
  assert.equal((await call(adminStorefront, null, adminHeaders, { ...orderQuery, id: "external-order" })).status, 404);
  assert.equal((await call(adminStorefront, { action: "mark-order-read", id: "external-order" }, adminHeaders)).status, 404);
  assert.deepEqual((await call(adminStorefront, null, adminHeaders, countQuery)).body, orderSummary(1));
  const markRequest = { action: "mark-order-read", id: "order-01" };
  const reads = await Promise.all([call(adminStorefront, markRequest, adminHeaders), call(adminStorefront, markRequest, adminHeaders)]);
  assert.ok(reads.every(read => read.status === 200));
  assert.deepEqual((await call(adminStorefront, null, adminHeaders, countQuery)).body, orderSummary(0));
  assert.equal((await call(adminStorefront, null, adminHeaders, orderQuery)).body.order.isNew, false);
  const secondAdmin = { ...adminHeaders, "x-dev-user-email": "another-admin@example.test" };
  assert.deepEqual((await call(adminStorefront, null, secondAdmin, countQuery)).body, orderSummary(1));
  assert.equal(tables.get("workitems").size, 1);


  assert.equal((await call(adminStorefront, { action: "unpublish", id: "lift" }, adminHeaders)).status, 200);
  assert.deepEqual((await call(publicStorefront)).body.products, []);
  assert.equal((await call(publicStorefront, { ...quote, requestId: randomUUID() })).status, 409);
});

test("Website settings stage a domain, require DNS and HTTPS proof, and keep admin available while the site is off", async t => {
  const target = "exodus-prod-host.5.azurestaticapps.net";
  const domain = "shop.example.com";
  configure(t, { EXODUS_WEBSITE_DNS_TARGET: target });
  memoryTables(t);
  const edit = body => call(adminStorefront, body, adminHeaders);
  const siteStatus = () => call(publicStorefront, null, jsonHeaders, { section: "website-status" });
  const settings = () => call(adminStorefront, null, adminHeaders, { section: "website-settings" });
  assert.equal((await settings()).body.website.enabled, true);
  assert.equal((await settings()).body.website.websiteUrl, `${origin}/exodus`);
  assert.equal((await call(adminStorefront, { action: "save-website-status", enabled: false })).status, 401);
  assert.equal((await edit({ action: "save-website-domain", domain: "https://localhost/private" })).status, 400);
  assert.equal((await edit({ action: "save-website-domain", domain: "other.azurestaticapps.net" })).status, 400);
  const saved = await edit({ action: "save-website-domain", domain });
  const { ownershipRecord } = saved.body.website;
  assert.equal(ownershipRecord.name, "_pathflow-verify.shop.example.com");
  assert.match(ownershipRecord.value, /^pathflow-/);
  assert.equal(saved.body.website.websiteUrl, `${origin}/exodus`);
  assert.deepEqual((await siteStatus()).body, { enabled: true, customDomain: "" });
  assert.equal((await call(publicStorefront, { website: "example" }, { ...jsonHeaders, origin: `https://${domain}` })).status, 403);

  let ownership = false;
  let routed = false;
  let proof = "other-site";
  t.mock.method(Resolver.prototype, "resolveTxt", async name => {
    assert.equal(name, ownershipRecord.name);
    return ownership ? [[ownershipRecord.value]] : [];
  });
  t.mock.method(Resolver.prototype, "resolveCname", async name => {
    assert.equal(name, domain);
    return routed ? [target] : [];
  });
  t.mock.method(Resolver.prototype, "resolve4", async () => []);
  t.mock.method(Resolver.prototype, "resolve6", async () => []);
  const httpsCheck = t.mock.method(https, "get", (options, callback) => {
    assert.equal(options.hostname, target);
    assert.equal(options.servername, domain);
    assert.equal(options.headers.host, domain);
    const response = Readable.from([JSON.stringify({ proof })]);
    response.statusCode = 200;
    queueMicrotask(() => callback(response));
    return new EventEmitter();
  });
  assert.equal((await edit({ action: "check-website-domain", domain: "another.example.com" })).status, 409);
  assert.equal((await edit({ action: "check-website-domain", domain })).body.website.checks.ownership, false);
  ownership = true;
  assert.equal((await edit({ action: "check-website-domain", domain })).body.website.checks.routing, false);
  assert.equal(httpsCheck.mock.callCount(), 0);
  routed = true;
  assert.equal((await edit({ action: "activate-website-domain", domain })).status, 400);
  proof = ownershipRecord.value;
  assert.equal((await edit({ action: "check-website-domain", domain })).body.website.checks.https, true);
  assert.equal((await settings()).body.website.websiteUrl, `${origin}/exodus`);
  assert.equal((await edit({ action: "activate-website-domain", domain })).body.website.websiteUrl, `https://${domain}/`);
  assert.equal((await call(publicStorefront, null, { ...jsonHeaders, host: domain }, { section: "domain-proof" })).body.proof, proof);
  assert.equal((await call(publicStorefront, null, jsonHeaders, { section: "domain-proof" })).status, 404);
  assert.deepEqual((await siteStatus()).body, { enabled: true, customDomain: domain });
  assert.equal((await call(publicStorefront, { website: "example" }, { ...jsonHeaders, origin: `https://${domain}` })).status, 200);

  const off = await edit({ action: "save-website-status", enabled: false });
  assert.equal(off.body.website.enabled, false);
  assert.equal((await call(publicStorefront)).body.code, "website-disabled");
  assert.equal((await call(publicStorefront, { website: "example" })).status, 503);
  assert.deepEqual((await call(checkout)).body, { enabled: false });
  assert.equal((await call(checkout, { action: "pay" })).status, 503);
  assert.equal((await call(checkout, { action: "status", requestId: randomUUID() })).body.state, "not-submitted");
  assert.equal((await call(adminStorefront, null, adminHeaders, { section: "products" })).status, 200);
  assert.equal((await edit({ action: "use-temporary-website-url" })).body.website.websiteUrl, `${origin}/exodus`);
  assert.equal((await edit({ action: "save-website-status", enabled: true })).body.website.enabled, true);
  assert.equal((await call(publicStorefront)).status, 200);
});

for (const sqlStyle of [false, true]) {
  test(`Exodus checkout and admin updates work with the ${sqlStyle ? "SQL" : "Table Storage"} adapter interface`, async t => {
    configure(t, {
      EXODUS_CHECKOUT_MODE: "sandbox",
      EMAIL_MODE: "sendgrid",
      PAYLYNX_ACCOUNTS_JSON: JSON.stringify({ [tenantId]: { test: { sourceKey: "fixture", tokenizationKey: "pk_fixture" } } })
    });
    const tables = memoryTables(t, { sqlStyle });
    const settings = TableClient.fromConnectionString("", "appsettings");
    const configured = mode => settings.upsertEntity({
      partitionKey: tenantId, rowKey: "billing.paymentProviders", valueJson: JSON.stringify({
        defaultProvider: "paylynx", providers: [{ key: "paylynx", connected: true, mode }]
      })
    }, "Replace");
    await configured("live");
    assert.deepEqual((await call(checkout)).body, { enabled: false });
    await configured("test");
    assert.deepEqual((await call(checkout)).body, { enabled: true, tokenizationKey: "pk_fixture" });

    const id = randomUUID();
    const part = {
      action: "save-listing", id, newInventory: true, onHand: 5, name: "Test Wheel",
      brand: "Test Brand", sku: "QA-WHEEL", category: "Wheels", unit: "wheel",
      price: 19999, sale: { price: 15999 }, published: true,
      applications: [{ from: 2020, through: 2023, make: "Jeep", model: "Wrangler" }]
    };
    assert.equal((await call(adminStorefront, part)).status, 401);
    assert.equal((await call(adminStorefront, { ...part, onHand: -1 }, adminHeaders)).status, 400);
    for (const invalid of [
      { ...part, price: null },
      { ...part, sale: { price: 19999 } },
      { ...part, sale: { price: 0 } },
      { ...part, sale: { price: 15999, startsOn: "2026-02-30" } },
      { ...part, sale: { price: 15999, startsOn: "2026-12-10", endsOn: "2026-12-09" } },
    ]) {
      assert.equal((await call(adminStorefront, invalid, adminHeaders)).status, 400);
    }
    const scheduled = { ...part, sale: { price: 15999, startsOn: "2026-12-09", endsOn: "2026-12-09" } };
    assert.equal((await call(adminStorefront, scheduled, adminHeaders)).status, 200);
    const publishedAt = time => readPublishedListing(tenantId, id, shopDate(new Date(time)));
    assert.equal((await publishedAt("2026-12-09T05:59:59Z")).price, 19999);
    assert.equal((await publishedAt("2026-12-09T06:00:00Z")).price, 15999);
    assert.equal((await publishedAt("2026-12-10T05:59:59Z")).regularPrice, 19999);
    assert.equal((await publishedAt("2026-12-10T06:00:00Z")).price, 19999);
    assert.equal((await call(adminStorefront, part, adminHeaders)).status, 200);
    const { sale, ...legacyUpdate } = part;
    assert.equal((await call(adminStorefront, legacyUpdate, adminHeaders)).body.listing.sale.price, 15999);
    const publicProduct = (await call(publicStorefront)).body.products[0];
    assert.equal(publicProduct.price, 15999);
    assert.equal(publicProduct.regularPrice, 19999);
    assert.equal(publicProduct.sale, undefined);
    assert.equal(tables.get("inventoryitems").size, 1);
    assert.equal(tables.get("inventoryitems").get(tenantId + "|" + id).category, "Wheels");
    assert.equal(tables.get("inventoryitems").get(tenantId + "|" + id).price, 199.99);

    const createPromo = {
      action: "save-promotion", code: "off10", type: "percentage", amount: 1000,
      startsOn: "2026-12-09", endsOn: "2026-12-09", enabled: true
    };
    assert.equal((await call(adminStorefront, createPromo, jsonHeaders)).status, 401);
    assert.equal((await call(adminStorefront, { ...createPromo, startsOn: "2026-02-30" }, adminHeaders)).status, 400);
    assert.equal((await call(adminStorefront, { ...createPromo, amount: 10001 }, adminHeaders)).status, 400);
    const newPromo = await call(adminStorefront, createPromo, adminHeaders);
    assert.equal(newPromo.status, 200);
    assert.equal(newPromo.body.promotion.code, "OFF10");
    assert.equal((await call(adminStorefront, createPromo, adminHeaders)).status, 400);
    assert.deepEqual(await discountFor(tenantId, "OFF10", 15999, new Date("2026-12-10T05:59:59Z")),
      { promoCode: "OFF10", discountMinor: 1600 });
    await assert.rejects(() => discountFor(tenantId, "OFF10", 15999, new Date("2026-12-10T06:00:00Z")), /outside its valid dates/);
    const activePromo = { ...createPromo, editing: true, startsOn: "2000-01-01", endsOn: "2099-12-31" };
    assert.equal((await call(adminStorefront, activePromo, adminHeaders)).status, 200);
    assert.equal((await call(adminStorefront, null, adminHeaders, { section: "promotions" })).body.promotions.length, 1);
    assert.equal((await call(adminStorefront, { ...activePromo, code: "FREE", type: "fixed", amount: 20000, editing: false }, adminHeaders)).status, 200);

    const charges = [];
    let pauseSurcharge;
    t.mock.method(globalThis, "fetch", async (url, options) => {
      assert.match(url, /^https:\/\/api\.sandbox\.paylynxgateway\.com\/api\/v2\//);
      if (url.endsWith("/surcharge")) {
        const hold = pauseSurcharge;
        pauseSurcharge = undefined;
        if (hold) await hold();
        return Response.json({ card: { value: 0 } });
      }
      assert.ok(url.endsWith("/transactions/charge"));
      const payment = JSON.parse(options.body);
      charges.push(payment);
      if (payment.source === "nonce-uncertain") return Response.json(null, { status: 503 });
      if (payment.source === "nonce-declined") return Response.json({ status: "Declined", status_code: "D" });
      return Response.json({ status: "Approved", status_code: "A", reference_number: 1234567, auth_amount: payment.amount });
    });

    const requestId = randomUUID();
    const cart = [{ id, quantity: 1, vehicle: { year: "2021", make: "Jeep", model: "Wrangler" } }];
    const pay = {
      action: "pay", requestId, cart, promoCode: "off10", name: "Sandbox Buyer",
      email: "sandbox@example.test", expectedTotalMinor: 14399,
      source: "nonce-testtoken", expiryMonth: 12, expiryYear: 99, billingZip: "78130"
    };
    assert.equal((await call(checkout, pay, { ...jsonHeaders, origin: "https://other.example" })).status, 403);
    assert.equal((await call(checkout, { ...pay, promoCode: "EXPIRED" })).status, 400);
    const stale = await call(checkout, { ...pay, cart: [{ ...cart[0], expectedUnitPriceMinor: 19999 }] });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.state, "price-changed");
    assert.deepEqual(stale.body.itemPrices, [{ id, price: 15999 }]);
    assert.equal((await call(checkout, { ...pay, expectedTotalMinor: 1 })).status, 409);
    assert.equal((await call(checkout, { ...pay, cart: [{ ...cart[0], vehicle: { ...cart[0].vehicle, year: "2018" } }] })).status, 400);
    assert.equal((await call(checkout, { ...pay, cart: [{ ...cart[0], quantity: 6 }] })).status, 400);
    assert.equal(charges.length, 0);
    const price = await call(checkout, { action: "price", cart, promoCode: "off10" });
    assert.deepEqual(price.body, {
      subtotalMinor: 15999, discountMinor: 1600, promoCode: "OFF10", totalMinor: 14399, itemPrices: [{ id, price: 15999 }],
      shippingMinor: 0, shippingEligible: false, shippingRates: [], shippingRateId: ""
    });

    const results = await Promise.all([call(checkout, pay), call(checkout, pay)]);
    assert.ok(results.every(result => [200, 202].includes(result.status)));
    const prior = await call(checkout, { action: "status", requestId });
    assert.equal(prior.body.state, "paid");
    assert.equal(prior.body.totalMinor, 14399);
    assert.equal("email" in prior.body, false);
    assert.equal(charges.length, 1);
    assert.equal(charges[0].amount, 143.99);
    assert.equal(charges[0].expiry_year, 2099);
    const list = await call(adminStorefront, null, adminHeaders, { section: "orders" });
    const order = list.body.orders[0];
    assert.equal(order.isNew, true);
    assert.equal(order.isTest, true);
    const details = (await call(adminStorefront, null, adminHeaders, { section: "order", id: order.id })).body.order;
    assert.equal(details.lines[0].inventoryItemId, id);
    assert.equal(details.promoCode, "OFF10");
    assert.equal(details.discountMinor, 1600);
    assert.equal(details.transactionId, "1234567");
    const orderLine = JSON.parse(tables.get("exodusorders").get(tenantId + "|" + order.id).detailsJson).lines[0];
    assert.equal(orderLine.unitPriceMinor, 15999);
    assert.equal(orderLine.regularUnitPriceMinor, 19999);
    assert.equal(tables.has("workitems"), false);
    assert.equal(tables.get("inventoryitems").get(tenantId + "|" + id).onHand, 5);
    assert.equal(JSON.stringify([...tables.get("exodusorders").values()]).includes(pay.source), false);

    const uncertain = { ...pay, requestId: randomUUID(), source: "nonce-uncertain" };
    assert.equal((await call(checkout, uncertain)).body.state, "pending");
    assert.equal((await call(checkout, uncertain)).body.state, "pending");
    assert.equal(charges.length, 2);
    const free = { ...pay, requestId: randomUUID(), promoCode: "FREE", expectedTotalMinor: 0, source: undefined };
    assert.equal((await call(checkout, free)).body.state, "paid");
    assert.equal(charges.length, 2);
    assert.equal(prior.body.receiptRecorded, true);
    const messages = [...tables.get("emailmessages").values()];
    assert.equal(messages.length, 2);
    const paidReceipt = messages.find(message => message.subject.includes(prior.body.number));
    assert.equal(paidReceipt.simulated, true);
    assert.equal(paidReceipt.toEmail, "sandbox@example.test");
    assert.match(paidReceipt.message, /QA-WHEEL/);
    assert.match(paidReceipt.message, /OFF10/);
    assert.match(paidReceipt.message, /Total \$143\.99/);
    assert.equal(details.receiptStatus, "recorded");
    assert.equal(details.reservationState, "reserved");

    const declinedId = randomUUID();
    const declined = { ...pay, requestId: declinedId, source: "nonce-declined" };
    assert.equal((await call(checkout, declined)).body.state, "declined");
    assert.equal(charges.length, 3);
    assert.equal(tables.get("emailmessages").size, 2);
    const stock = TableClient.fromConnectionString("", "exodussandboxstock");
    const reservations = () => stock.getEntity(tenantId, id).then(row => JSON.parse(row.holdsJson));
    assert.equal((await reservations()).length, 3);
    assert.ok(!(await reservations()).some(hold => hold.orderId === "exodus-" + declinedId));

    const shopPay = { ...pay, cart: [{ ...cart[0], quantity: 2 }], expectedTotalMinor: 28798 };
    const races = await Promise.all([
      call(checkout, { ...shopPay, requestId: randomUUID() }),
      call(checkout, { ...shopPay, requestId: randomUUID() })
    ]);
    assert.deepEqual(races.map(result => result.status).sort(), [200, 409]);
    assert.equal(charges.length, 4);
    assert.equal((await reservations()).reduce((total, hold) => total + hold.quantity, 0), 5);
    assert.equal(tables.get("emailmessages").size, 3);

    assert.equal((await call(adminStorefront, { action: "release-test-stock", id: order.id }, jsonHeaders)).status, 401);
    const protectedOrder = "exodus-" + uncertain.requestId;
    assert.equal((await call(adminStorefront, { action: "release-test-stock", id: protectedOrder }, adminHeaders)).status, 409);
    assert.equal((await call(adminStorefront, { action: "release-test-stock", id: order.id }, adminHeaders)).status, 200);
    assert.equal((await call(adminStorefront, { action: "release-test-stock", id: order.id }, adminHeaders)).status, 200);
    const released = (await call(adminStorefront, null, adminHeaders, { section: "order", id: order.id })).body.order;
    assert.equal(released.reservationState, "released");
    assert.equal(released.paymentStatus, "paid");
    assert.equal((await reservations()).reduce((total, hold) => total + hold.quantity, 0), 4);

    const orders = TableClient.fromConnectionString("", "exodusorders");
    const staleId = "exodus-" + randomUUID();
    await orders.createEntity({
      partitionKey: tenantId, rowKey: staleId, paymentState: "reserving", reservationState: "reserving",
      isTest: true, reservationExpiresAt: new Date(Date.now() - 1000).toISOString()
    });
    await stock.upsertEntity({
      partitionKey: tenantId, rowKey: id, holdsJson: JSON.stringify([...(await reservations()), { orderId: staleId, quantity: 1 }])
    }, "Merge");
    const available = await call(checkout, { action: "price", cart, promoCode: "OFF10" });
    assert.equal(available.status, 200);
    assert.equal((await orders.getEntity(tenantId, staleId)).paymentState, "expired");
    assert.equal((await call(adminStorefront, { action: "record-test-receipt", id: order.id }, adminHeaders)).status, 200);
    assert.equal(tables.get("emailmessages").size, 3);

    for (const itemId of ["a-multi-item", "z-multi-item"]) {
      assert.equal((await call(adminStorefront, { ...part, id: itemId, onHand: 1 }, adminHeaders)).status, 200);
    }
    let entered;
    let resume;
    const reached = new Promise(resolve => { entered = resolve; });
    const gate = new Promise(resolve => { resume = resolve; });
    pauseSurcharge = () => { entered(); return gate; };
    const multiPartOrder = call(checkout, {
      ...pay, requestId: randomUUID(), expectedTotalMinor: 28798,
      cart: [{ ...cart[0], id: "a-multi-item" }, { ...cart[0], id: "z-multi-item" }]
    });
    await reached;
    try {
      const rival = await call(checkout, { ...pay, requestId: randomUUID(), cart: [{ ...cart[0], id: "z-multi-item" }] });
      assert.equal(rival.status, 200);
    } finally {
      resume();
    }
    assert.equal((await multiPartOrder).body.state, "stock-unavailable");
    assert.deepEqual(JSON.parse((await stock.getEntity(tenantId, "a-multi-item")).holdsJson), []);
    assert.equal(charges.length, 5);
    assert.equal(tables.get("emailmessages").size, 4);

    const interrupted = "exodus-" + randomUUID();
    await orders.createEntity({
      partitionKey: tenantId, rowKey: interrupted, isTest: true, paymentState: "processing",
      reservationState: "reserved", paymentStatus: "pending", fulfillmentStatus: "reserved",
      submittedAt: new Date(Date.now() - 31000).toISOString()
    });
    const detailResponse = await call(adminStorefront, null, adminHeaders, { section: "order", id: interrupted });
    assert.equal(detailResponse.body.order.status, "on-hold");
    assert.equal(detailResponse.body.order.receiptStatus, "");
    assert.equal((await call(adminStorefront, { ...part, sale: null }, adminHeaders)).status, 200);
    const cleared = await readPublishedListing(tenantId, id);
    assert.equal(cleared.price, 19999);
    assert.equal(cleared.regularPrice, undefined);
    assert.equal((await call(adminStorefront, { action: "unpublish", id }, adminHeaders)).status, 200);
    assert.equal((await call(checkout, { action: "price", cart, promoCode: "OFF10" })).status, 400);
  });
}

test("Admin ZIP rates, payment totals, and shipment records use confirmed shipping details", async t => {
  configure(t, {
    EXODUS_CHECKOUT_MODE: "sandbox", EMAIL_MODE: "mock",
    PAYLYNX_ACCOUNTS_JSON: JSON.stringify({ [tenantId]: { test: { sourceKey: "fixture", tokenizationKey: "pk_fixture" } } })
  });
  const tables = memoryTables(t, { sqlStyle: true });
  await TableClient.fromConnectionString("", "appsettings").createEntity({
    partitionKey: tenantId, rowKey: "billing.paymentProviders",
    valueJson: JSON.stringify({ defaultProvider: "paylynx", providers: [{ key: "paylynx", connected: true, mode: "test" }] })
  });
  const ground = {
    action: "save-shipping-rate", id: randomUUID(), name: "Ground", amount: 1250, prefixes: ["781", "02108"], enabled: true
  };
  const express = { ...ground, id: randomUUID(), name: "Express", amount: 2200, prefixes: ["78130"] };
  const inactive = { ...ground, id: randomUUID(), name: "Inactive", enabled: false, amount: 0 };
  assert.equal((await call(adminStorefront, ground)).status, 401);
  assert.equal((await call(adminStorefront, { ...ground, prefixes: ["78"] }, adminHeaders)).status, 400);
  assert.equal((await call(adminStorefront, { ...ground, amount: -1 }, adminHeaders)).status, 400);
  const createRate = rate => call(adminStorefront, rate, adminHeaders);
  let { rate } = (await createRate(ground)).body;
  assert.equal((await createRate(express)).status, 200);
  assert.equal((await createRate(inactive)).status, 200);
  assert.equal((await call(adminStorefront, null, adminHeaders, { section: "shipping" })).body.rates.length, 3);
  await TableClient.fromConnectionString("", "exodusshippingrates").createEntity({
    partitionKey: "other-tenant", rowKey: randomUUID(), name: "Other workspace", amount: 0, enabled: true, prefixesJson: '["781"]'
  });

  const part = {
    action: "save-listing", id: randomUUID(), newInventory: true, onHand: 2, name: "Test shippable item",
    brand: "Test", sku: "SHIP-1", category: "Parts", price: 5000, published: true,
    universal: true, applications: [], shippingEligible: true
  };
  assert.equal((await call(adminStorefront, part, adminHeaders)).status, 200);
  const pickupOnly = { ...part, id: randomUUID(), shippingEligible: false };
  assert.equal((await call(adminStorefront, pickupOnly, adminHeaders)).status, 200);
  const cart = [{ id: part.id, quantity: 1 }];
  const quote = (postalCode, extra = {}) => call(checkout, { action: "price", cart, postalCode, ...extra });
  const matching = (await quote("78130")).body;
  assert.deepEqual(matching.shippingRates.map(item => item.name), ["Ground", "Express"]);
  assert.deepEqual(matching.shippingRates.map(item => Object.keys(item).sort()), [["amount", "id", "name"], ["amount", "id", "name"]]);
  assert.deepEqual((await quote("02108")).body.shippingRates.map(item => item.name), ["Ground"]);
  assert.deepEqual((await quote("90210")).body.shippingRates, []);
  assert.equal((await quote("781")).status, 400);
  const mixed = await quote("78130", { cart: [...cart, { id: pickupOnly.id, quantity: 1 }], shippingRateId: ground.id });
  assert.equal(mixed.body.state, "shipping-unavailable");
  assert.equal(mixed.body.shippingEligible, false);

  const promo = {
    action: "save-promotion", code: "FREE", type: "fixed", amount: 7500,
    startsOn: "2000-01-01", endsOn: "2099-12-31", enabled: true
  };
  assert.equal((await call(adminStorefront, promo, adminHeaders)).status, 200);
  const price = (await quote("78130", { promoCode: "FREE", shippingRateId: ground.id })).body;
  assert.equal(price.subtotalMinor, 5000);
  assert.equal(price.discountMinor, 5000);
  assert.equal(price.shippingMinor, 1250);
  assert.equal(price.totalMinor, 1250);
  assert.equal((await createRate({ ...rate, action: ground.action, revision: "stale", amount: 33 })).status, 409);
  rate = (await createRate({ ...rate, action: ground.action, amount: 1750 })).body.rate;
  const charges = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url.endsWith("/surcharge")) return Response.json({ card: { value: 0 } });
    assert.match(url, /^https:\/\/api\.sandbox\.paylynxgateway\.com\/api\/v2\/transactions\/charge$/);
    const payment = JSON.parse(options.body);
    charges.push(payment.amount);
    return Response.json({ status: "Approved", status_code: "A", reference_number: 1234567, auth_amount: payment.amount });
  });
  const requestId = randomUUID();
  const pay = {
    action: "pay", requestId, cart, postalCode: "78130", shippingRateId: rate.id, promoCode: "FREE",
    name: "Test Buyer", email: "delivery@example.test",
    shippingAddress: { line1: "100 Example Road", city: "New Braunfels", region: "tx" },
    expectedShippingMinor: 1250, expectedTotalMinor: 1250,
    source: "nonce-testtoken", expiryMonth: 12, expiryYear: 99
  };
  assert.equal((await call(checkout, { ...pay, shippingRateId: "" })).status, 400);
  assert.equal((await call(checkout, { ...pay, shippingAddress: { ...pay.shippingAddress, region: "ZZ" } })).status, 400);
  const changed = await call(checkout, pay);
  assert.equal(changed.body.state, "price-changed");
  assert.equal(changed.body.shippingMinor, 1750);
  assert.deepEqual(charges, []);
  const confirmed = { ...pay, expectedShippingMinor: 1750, expectedTotalMinor: 1750 };
  assert.equal((await call(checkout, confirmed)).body.deliveryMethod, "ship-to-customer");
  assert.equal((await call(checkout, confirmed)).body.shippingRateName, "Ground");
  assert.deepEqual(charges, [17.5]);

  const id = "exodus-" + requestId;
  const read = async () => (await call(adminStorefront, null, adminHeaders, { section: "order", id })).body.order;
  let order = await read();
  assert.equal(order.shippingRateName, "Ground");
  assert.equal(order.shippingAddress.postalCode, "78130");
  assert.equal(order.shippingAddress.region, "TX");
  assert.equal(order.shippingMinor, 1750);
  assert.equal(order.canEditShipments, true);
  assert.match([...tables.get("emailmessages").values()][0].message, /Shipping \(Ground\) · \$17\.50/);
  assert.equal((await createRate({ ...rate, action: ground.action, enabled: false })).status, 200);
  assert.equal((await quote("78130", { shippingRateId: ground.id })).body.state, "shipping-unavailable");
  assert.equal((await read()).shippingMinor, 1750);

  const shipment = { id: randomUUID(), carrier: "Test Carrier", trackingNumber: "EXODUS-TRACK", status: "in-transit", trackingUrl: "https://tracking.example.test/package" };
  const save = item => call(adminStorefront, { action: "save-shipment", id, shipment: item }, adminHeaders);
  assert.equal((await save({ ...shipment, trackingUrl: "javascript:alert(1)" })).status, 400);
  assert.equal((await save(shipment)).status, 200);
  assert.equal((await save(shipment)).status, 200);
  assert.equal((await save({ ...shipment, id: randomUUID() })).status, 400);
  order = await read();
  assert.equal(order.shipments.length, 1);
  assert.equal(order.shipments[0].trackingNumber, shipment.trackingNumber);
  assert.equal((await save({ ...shipment, status: "delivered" })).status, 409);
  assert.equal((await save({ ...shipment, revision: order.shipments[0].revision, status: "delivered" })).status, 200);
  assert.equal((await read()).shipments[0].status, "delivered");
});
