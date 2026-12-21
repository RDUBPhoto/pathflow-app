const test = require("node:test");
const assert = require("node:assert/strict");

const { TableClient } = require("../_shared/table-client");

function createInMemoryTables(failingTables = new Set()) {
  const tables = new Map();

  function tableRows(tableName) {
    if (!tables.has(tableName)) tables.set(tableName, new Map());
    return tables.get(tableName);
  }

  function client(tableName) {
    if (failingTables.has(tableName)) throw new Error(`Injected ${tableName} outage`);
    const rows = tableRows(tableName);
    return {
      async createTable() {},
      async getEntity(partitionKey, rowKey) {
        const entity = rows.get(`${partitionKey}|${rowKey}`);
        if (!entity) throw new Error("Entity not found");
        return { ...entity };
      },
      async upsertEntity(entity) {
        const key = `${entity.partitionKey}|${entity.rowKey}`;
        rows.set(key, { ...(rows.get(key) || {}), ...entity });
      },
      listEntities() {
        return (async function* () {
          for (const entity of rows.values()) yield { ...entity };
        })();
      }
    };
  }

  return { client, tables };
}

async function runWidgetLead({ failingTables = new Set(), tenantId = "Widget Test Shop", formBody, memory = createInMemoryTables(failingTables) } = {}) {
  const originalFromConnectionString = TableClient.fromConnectionString;
  const originalStorageConnection = process.env.STORAGE_CONNECTION_STRING;
  const originalSmsMode = process.env.SMS_MODE;

  TableClient.fromConnectionString = (_connectionString, tableName) => memory.client(tableName);
  process.env.STORAGE_CONNECTION_STRING = "UseDevelopmentStorage=true";
  process.env.SMS_MODE = "mock";

  delete require.cache[require.resolve("../widget-lead")];
  const widgetLead = require("../widget-lead");
  const errors = [];
  const warnings = [];
  const context = {
    log: {
      warn(...args) { warnings.push(args); },
      error(...args) { errors.push(args); }
    },
    res: null
  };

  try {
    await widgetLead(context, {
      method: "POST",
      headers: {
        host: "localhost:7071",
        "x-tenant-id": tenantId
      },
      body: formBody || {
        source: "admin-widget-test",
        name: "Regression Lead",
        email: "widget-regression@example.test",
        phone: "+15555550123",
        message: "Widget handler regression check",
        smsOptIn: true,
        consentMethod: "web-checkbox",
        smsConsentVersion: "v1"
      }
    });
    return { context, errors, warnings, memory };
  } finally {
    TableClient.fromConnectionString = originalFromConnectionString;
    if (originalStorageConnection === undefined) delete process.env.STORAGE_CONNECTION_STRING;
    else process.env.STORAGE_CONNECTION_STRING = originalStorageConnection;
    if (originalSmsMode === undefined) delete process.env.SMS_MODE;
    else process.env.SMS_MODE = originalSmsMode;
    delete require.cache[require.resolve("../widget-lead")];
  }
}

test("opted-in widget lead completes the real handler path", async () => {
  const { context, errors, warnings } = await runWidgetLead();

  assert.equal(context.res.status, 200);
  assert.equal(context.res.body.ok, true);
  assert.equal(context.res.body.tenantId, "widget-test-shop");
  assert.equal(context.res.body.customerCreated, true);
  assert.equal(context.res.body.leadCreated, true);
  assert.equal(context.res.body.sms.confirmationAttempted, true);
  assert.equal(context.res.body.sms.confirmationSent, true);
  assert.equal(context.res.body.sms.confirmationSimulated, true);
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings, []);
});

test("SMS dependency failure cannot turn a captured lead into an HTTP 500", async () => {
  const { context, errors, warnings } = await runWidgetLead({
    failingTables: new Set(["smssenders"]),
    tenantId: "Widget SMS Outage Shop"
  });

  assert.equal(context.res.status, 200);
  assert.equal(context.res.body.ok, true);
  assert.equal(context.res.body.customerCreated, true);
  assert.equal(context.res.body.leadCreated, true);
  assert.equal(context.res.body.sms.confirmationAttempted, true);
  assert.equal(context.res.body.sms.confirmationSent, false);
  assert.equal(context.res.body.sms.confirmationStatus, "failed");
  assert.match(context.res.body.sms.confirmationError, /Injected smssenders outage/);
  assert.deepEqual(errors, []);
  assert.equal(warnings.length, 1);
});

test("a cross-origin form can request a callback without VIN or SMS consent", async () => {
  const formBody = Buffer.from(new URLSearchParams({
    firstName: "Callback", lastName: "Customer", phone: "+15555550123",
    message: "Please call about a lift kit.", smsOptIn: "false"
  }).toString());
  const { context, memory } = await runWidgetLead({ formBody });
  assert.equal(context.res.status, 200);
  assert.equal(context.res.body.leadCreated, true);
  assert.equal(context.res.body.sms.confirmationAttempted, false);
  const lead = [...memory.tables.get("workitems").values()][0];
  assert.equal(lead.message, "Please call about a lift kit.");
  assert.equal(lead.vin, "");
});

test('a returning website customer gains a second vehicle and the lead points to that vehicle', async () => {
  const memory = createInMemoryTables();
  const originalFetch = global.fetch;
  global.fetch = async () => ({ ok: false });
  const contact = { name: 'Returning Customer', email: 'returning@example.test', phone: '+15555550123', smsOptIn: false };
  try {
    const first = await runWidgetLead({ memory, tenantId: 'returning-shop', formBody: { ...contact,
      vin: '1FTFW1R60DFA00001', vehicleYear: '2013', vehicleMake: 'Ford', vehicleModel: 'Raptor', message: 'First visit' } });
    assert.equal(first.context.res.status, 200);
    const id = first.context.res.body.customerId;
    const body = { ...contact, vin: '1FMDE5BH0MLA00001', vehicleYear: '2021', vehicleMake: 'Ford', vehicleModel: 'Bronco', message: 'Second vehicle visit' };
    const second = await runWidgetLead({ memory, tenantId: 'returning-shop', formBody: body });
    const again = await runWidgetLead({ memory, tenantId: 'returning-shop', formBody: body });
    assert.equal(second.context.res.status, 200);
    assert.equal(second.context.res.body.customerCreated, false);
    assert.equal(second.context.res.body.customerId, id);
    assert.equal(again.context.res.body.customerId, id);
    const customer = [...memory.tables.get('customers').values()][0];
    const vehicles = JSON.parse(customer.vehiclesJson);
    assert.equal(memory.tables.get('customers').size, 1);
    assert.equal(vehicles.length, 2);
    assert.equal(customer.vin, '1FTFW1R60DFA00001');
    assert.equal(customer.vehicleModel, 'Raptor');
    assert.equal(vehicles[1].vin, body.vin);
    const lead = [...memory.tables.get('workitems').values()].find(row => row.vin === body.vin);
    assert.equal(lead.vehicleId, vehicles[1].id);
    assert.equal(lead.vehicleModel, 'Bronco');
    assert.equal([...memory.tables.get('workitems').values()].filter(row => row.vin === body.vin).length, 1);
  } finally { global.fetch = originalFetch; }
});

test("Exodus rejects missing or malformed VINs before lookup, storage, or SMS, and accepts a valid form once", async t => {
  const previous = process.env.EXODUS_STOREFRONT_TENANT_ID;
  const tenantId = "exodus-widget";
  process.env.EXODUS_STOREFRONT_TENANT_ID = tenantId;
  t.after(() => {
    if (previous === undefined) delete process.env.EXODUS_STOREFRONT_TENANT_ID;
    else process.env.EXODUS_STOREFRONT_TENANT_ID = previous;
  });
  const lookup = t.mock.method(globalThis, "fetch", async () => Response.json({
    Results: [{ ModelYear: "2021", Make: "FORD", Model: "Bronco" }]
  }));
  const metadata = {};
  await require("../widget-lead")(metadata, { method: "GET", headers: { "x-tenant-id": tenantId } });
  assert.equal(metadata.res.body.vinRequired, true);
  assert.equal(metadata.res.body.policyProfile, "exodus4x4");
  assert.match(metadata.res.body.requiredFields.join(" "), /vin \(required/);
  const memory = createInMemoryTables();
  const contact = { name: "VIN Test", email: "synthetic@example.test", phone: "+15555550123",
    message: "Service request", source: "website-widget", smsOptIn: true };
  for (const vin of [undefined, "  ", "123", "1FMDE5BH0MLA0000Q", "1FMDE5BH0MLA0000I", "1FMDE5BH0MLA0000O"]) {
    for (const formBody of [{ ...contact, vin, vinRequired: false }, Buffer.from(new URLSearchParams({ ...contact, vin: vin || "" }).toString())]) {
      const { context } = await runWidgetLead({ tenantId, memory, formBody });
      assert.equal(context.res.status, 400);
      assert.match(context.res.body.error, /VIN/);
    }
  }
  assert.equal(memory.tables.size, 0);
  assert.equal(lookup.mock.callCount(), 0);
  const formBody = Buffer.from(new URLSearchParams({ ...contact, vin: "1fmde5bh0mla00001", smsOptIn: "false" }).toString());
  for (let attempt = 0; attempt < 2; attempt++) {
    const { context } = await runWidgetLead({ tenantId, memory, formBody });
    assert.equal(context.res.status, 200);
    assert.equal(context.res.body.sms.confirmationAttempted, false);
  }
  assert.equal(memory.tables.get("customers").size, 1);
  assert.equal(memory.tables.get("workitems").size, 1);
  const [lead] = memory.tables.get("workitems").values();
  assert.equal(lead.vin, "1FMDE5BH0MLA00001");
  assert.equal(lead.vehicleModel, "Bronco");
  const other = {};
  await require("../widget-lead")(other, { method: "GET", headers: { "x-tenant-id": "another-shop" } });
  assert.equal(other.res.body.vinRequired, false);
  assert.equal(other.res.body.policyProfile, null);
});

test("the current Squarespace payload keeps first referral on the profile and one answer per lead", async t => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ Results: [] }));
  const memory = createInMemoryTables();
  const submit = async (message, referralSource = "") => {
    const formBody = Buffer.from(new URLSearchParams({
      source: "website-widget", name: "Referral Check", email: "source@example.invalid", phone: "+12105550150",
      vin: "1FMDE5BH0MLA00001", smsOptIn: "false", message, referralSource
    }).toString());
    const { context } = await runWidgetLead({ memory, formBody });
    assert.equal(context.res.status, 200);
    return context.res.body;
  };
  const text = "Lift kit\n\nVehicle: Ford Bronco\nModel and year: 2024 Ford Bronco\nHeard about us: Google Search";
  const lead = await submit(text);
  assert.equal((await submit(text)).leadId, lead.leadId);
  assert.equal((await submit("Second visit", "YouTube")).customerId, lead.customerId);
  assert.equal((await submit("No referral on this visit")).customerId, lead.customerId);
  const customers = [...memory.tables.get("customers").values()];
  const leads = [...memory.tables.get("workitems").values()];
  assert.equal(customers.length, 1);
  assert.equal(customers[0].referralSource, "Google Search");
  assert.deepEqual(leads.map(row => row.referralSource), ["Google Search", "YouTube", ""]);
  assert.equal(leads[0].message, text);
  assert.ok(leads.every(row => row.leadSource === "web" && row.intakeSource === "website-widget"));
});

test("only known referral choices become labels, including existing widget notes", () => {
  const { leadReferral, customerReferral } = require("../_shared/referral-source");
  const block = "[Web Lead - website-widget • 12/21/2026, 9:01 AM]\nLift\nHeard about us: Friend";
  for (const choice of ["YouTube", "Facebook", "Instagram", "Google Search", "Friend", "Drove By", "Other"]) {
    assert.equal(leadReferral({ intakeSource: "website-widget", message: "Test\r\nHeard about us: " + choice + "\r\n" }), choice);
  }
  assert.equal(leadReferral({ source: "phone", message: "Heard about us: Facebook" }), "");
  assert.equal(leadReferral({ source: "website-widget", message: "Heard about us: YouTube\nFree text" }), "");
  assert.equal(leadReferral({ referralSource: "untrusted input" }), "");
  assert.equal(customerReferral({ notes: "I saw a YouTube video" }), "");
  assert.equal(customerReferral({ notes: block + "\n\n" + block.replace("Friend", "Instagram") }), "Friend");
  assert.equal(customerReferral({ notes: "New note", notesHistory: JSON.stringify([{ text: block }]) }), "Friend");
});
