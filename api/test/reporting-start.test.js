const test = require("node:test");
const assert = require("node:assert/strict");
const { TableClient } = require("../_shared/table-client");
const { reportingStartFor } = require("../_shared/reporting-start");
const reports = require("../reports");

const before = "2026-12-21T05:59:59.999Z";
const midnight = "2026-12-21T06:00:00.000Z";
const evening = "2026-12-22T05:59:59.999Z";
const launch = "2026-12-21";

function fixture(t, scans = [], overrides = {}) {
  const original = process.env;
  process.env = { ...original, PATHFLOW_ENVIRONMENT: "development", STORAGE_CONNECTION_STRING: "UseDevelopmentStorage=true",
    REPORTING_START_DATES_JSON: JSON.stringify({ exodus: launch }) };
  delete process.env.WEBSITE_SITE_NAME;
  delete process.env.WEBSITE_HOSTNAME;
  t.after(() => { process.env = original; });
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(evening) });
  const rows = {
    lanes: [{ rowKey: "i", name: "Invoices" }, { rowKey: "l", name: "Leads" }, { rowKey: "q", name: "Quotes" }],
    customers: [{ rowKey: "a", name: "Returning", createdAt: before }, { rowKey: "b", createdAt: midnight },
      { rowKey: "imported", createdAt: midnight }],
    workitems: [
      { rowKey: "old", laneId: "i", amount: 999, createdAt: before, updatedAt: midnight, workDurationMs: 3600000 },
      { rowKey: "undated", laneId: "i", amount: 999, updatedAt: midnight },
      { rowKey: "backdated", laneId: "i", amount: 999, createdAt: midnight, invoiceDate: "2026-12-20" },
      { rowKey: "prior", laneId: "q", amount: 999, createdAt: before, expectedDate: "2026-12-25" },
      { rowKey: "new", laneId: "i", amount: 40, customerId: "a", createdAt: midnight, invoiceDate: launch,
        workDurationMs: 7200000, completedAt: evening },
      { rowKey: "lead", laneId: "l", customerId: "a", createdAt: evening }
    ],
    events: [{ type: "moved", workItemId: "old", at: before, fromLaneId: "l", toLaneId: "q" }],
    emailmessages: [{ customerId: "a", createdAt: before, direction: "inbound" }],
    smsmessages: [{ createdAt: evening, direction: "outbound" }],
    purchaseorders: [{ status: "ordered", createdAt: before, updatedAt: midnight, total: 500 },
      { status: "ordered", createdAt: midnight, total: 10 }],
    inventoryneeds: [{ createdAt: before, scheduleStart: "2026-12-25", qty: 500 }],
    schedule: [{ start: "2026-12-20T12:00" }, { start: "2026-12-21T08:00" }],
    servicedocuments: [
      { rowKey: "older", documentJson: JSON.stringify({ documentType: "invoice", stage: "sent", issueDate: "2026-12-20",
        total: 900, refundTransactions: [{ createdAt: before, amount: 30 }, { createdAt: midnight, amount: 5 }] }) },
      { rowKey: "current", documentJson: JSON.stringify({ documentType: "invoice", stage: "sent", issueDate: launch, total: 40 }) }
    ],
    paymentledger: [{ rowKey: "1", paidAt: before, amount: 300 }, { rowKey: "2", invoiceId: "older", paidAt: evening, amount: 20 }]
  };
  Object.assign(rows, overrides);
  t.mock.method(TableClient, "fromConnectionString", (_, table) => ({
    async createTable() {},
    async getEntity() { throw Object.assign(new Error("Missing"), { statusCode: 404 }); },
    async *listEntities() { scans.push(table); yield* rows[table] || []; }
  }));
  return async (query = {}, tenant = "exodus") => {
    const context = {};
    await reports(context, { method: "GET", query, headers: {
      host: "localhost:7071", "x-tenant-id": tenant, "x-dev-user-email": "staff@example.test",
      "x-dev-user-roles": "authenticated,admin"
    } });
    return context.res;
  };
}

test("the shop launch day bounds every report source even when the server is on tomorrow's date", async t => {
  const request = fixture(t);
  const { status, body } = await request({ scope: "powerbi" });
  assert.equal(status, 200, JSON.stringify(body.error || body.detail));
  assert.equal(body.filters.periodStart, launch);
  assert.equal(body.filters.periodEnd, launch);
  assert.equal(body.filters.reportingStart, launch);
  assert.equal(body.filters.reportingTimeZone, "America/Chicago");
  const tables = body.tables;
  const [kpi] = tables.kpiSummary;
  assert.equal(kpi.active_invoiced, 1);
  assert.equal(kpi.active_quotes, 0);
  assert.equal(kpi.total_customers, 1);
  assert.equal(kpi.leads_created, 1);
  assert.equal(kpi.lead_to_quote_rate_pct, 0);
  assert.equal(kpi.sales_current_amount, 40);
  assert.equal(kpi.sales_past_amount, 0);
  assert.equal(tables.leadSources[0].source_key, "manual");
  assert.deepEqual(tables.communicationVolume, [{ channel: "sms", direction: "outbound", message_count: 1 }]);
  assert.equal(tables.salesTrend.length, 1);
  assert.equal(tables.salesTrend[0].period_start, launch);
  assert.equal(tables.salesTrend[0].gross_profit, 30);
  assert.equal(tables.invoiceAging[0].outstanding_amount, 40);
  assert.equal(tables.jobTiming.length, 1);
  assert.equal(tables.jobTiming[0].customer_name, "Returning");
  assert.equal(tables.productionForecast[0].scheduled_jobs, 1);
  assert.equal(tables.productionForecast[0].committed_po_spend, 10);
  assert.equal(tables.productionForecast[0].pending_need_spend, 0);
  assert.equal(tables.cashflowForecast[0].period_start, launch);
  assert.equal(tables.salesPeriods.length, 3);
  for (const row of tables.salesPeriods) {
    assert.deepEqual([row.invoices, row.invoiced, row.collected, row.refunded], [1, 40, 20, 5]);
  }
});

test("older ranges cannot expose pre-launch data, other workspaces retain history", async t => {
  const request = fixture(t);
  const query = { scope: "export", from: "2026-12-01", to: launch, monthsBack: 36 };
  const { body } = await request(query);
  assert.equal(body.filters.periodStart, launch);
  assert.equal(body.tables.kpiSummary[0].sales_current_amount, 40);
  assert.equal(body.tables.salesTrend.length, 1);
  assert.equal((await request({ ...query, to: "2026-12-20" })).status, 400);
  const later = await request({ scope: "overview", from: "2026-12-22", to: "2026-12-23" });
  assert.equal(later.body.rows[0].sales_past_amount, 40);
  assert.equal(later.body.rows[0].sales_current_amount, 0);
  const other = await request(query, "other");
  assert.equal(other.body.filters.reportingStart, undefined);
  assert.equal(other.body.filters.periodStart, query.from);
  assert.equal(other.body.tables.kpiSummary[0].active_invoiced, 4);
  assert.equal(other.body.tables.salesTrend.length, 36);
  assert.equal(other.body.tables.salesPeriods[0].invoiced, 940);
  process.env.REPORTING_START_DATES_JSON = '{"exodus":"2026-02-31"}';
  assert.throws(() => reportingStartFor("exodus"), /Invalid workspace/);
});

test("sales and invoice totals use one ledger read and no catalog scan without pending SKUs", async t => {
  const scans = [];
  const request = fixture(t, scans);
  const { status, body } = await request({ scope: "powerbi" });
  assert.equal(status, 200);
  assert.equal(scans.filter(name => name === "paymentledger").length, 1);
  assert.equal(scans.includes("inventoryitems"), false);
  assert.equal(body.tables.salesPeriods[0].collected, 20);
});

test("pending parts still use catalog costs in the forecast", async t => {
  const scans = [];
  const request = fixture(t, scans, {
    inventoryneeds: [{ sku: "PART", createdAt: midnight, scheduleStart: launch, qty: 2 }],
    inventoryitems: [{ sku: "part", unitCost: 15 }]
  });
  const { status, body } = await request({ scope: "powerbi" });
  assert.equal(status, 200);
  assert.equal(scans.filter(name => name === "inventoryitems").length, 1);
  assert.equal(body.tables.productionForecast[0].pending_need_spend, 30);
});

test("lead referrals follow the intake date, survive moves, separate channels and count customers once per source", async t => {
  const web = { laneId: "l", createdAt: midnight, customerId: "a", source: "web", leadSource: "web", intakeSource: "website-widget" };
  const request = fixture(t, [], {
    workitems: [
      { ...web, rowKey: "old", createdAt: before, updatedAt: midnight, referralSource: "Facebook" },
      { ...web, rowKey: "one", message: "Service\nHeard about us: YouTube" },
      { ...web, rowKey: "two", laneId: "q", referralSource: "YouTube" },
      { ...web, rowKey: "three", referralSource: "Other", customerId: "b" },
      { ...web, rowKey: "four", message: "No answer" },
      { rowKey: "direct", createdAt: midnight, laneId: "i", customerId: "a" },
      { rowKey: "later", createdAt: "2026-12-22T06:00:00Z", laneId: "l", referralSource: "Drove By" }
    ],
    events: [
      { type: "created", workItemId: "two", at: midnight, laneId: "l" },
      { type: "moved", workItemId: "two", at: evening, fromLaneId: "l", toLaneId: "q" }
    ]
  });
  const { status, body } = await request({ scope: "referral-sources", from: launch, to: launch });
  assert.equal(status, 200);
  assert.equal(body.table, "referralSources");
  assert.deepEqual(body.rows, [
    { referral_source: "YouTube", lead_count: 2, customer_count: 1, share_pct: 50 },
    { referral_source: "Other", lead_count: 1, customer_count: 1, share_pct: 25 },
    { referral_source: "Not provided", lead_count: 1, customer_count: 1, share_pct: 25 }
  ]);
  assert.equal(body.tables.leadSources[0].source_key, "web");
  assert.deepEqual((await request({ scope: "referral-sources", from: "2026-12-23", to: "2026-12-23" })).body.rows, []);
});
