const { randomUUID } = require("node:crypto");
const { getTableClient } = require("./auth");
const { field, InvalidInput, STOREFRONT_LEAD_SOURCE } = require("./exodus-storefront");
const { reportingStartFor } = require("./reporting-start");
const { readOrders } = require("./exodus-orders");

const TRAFFIC_TABLE = "exoduspageviews";
const shopDate = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit"
});
const pages = new Map([
  ["home", "Home"], ["shop", "Shop"], ["product", "Product pages"],
  ["services", "Services"], ["builds", "Our builds"], ["checkout", "Checkout"]
]);

async function recordPageView(tenantId, body, now = new Date()) {
  const sessionId = field(body.sessionId, "Browser session", 36, true).toLowerCase();
  const page = field(body.page, "Page", 12, true);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(sessionId) || !pages.has(page)) {
    throw new InvalidInput("Send a valid session and storefront page.");
  }
  const day = shopDate.format(now);
  const client = await getTableClient(TRAFFIC_TABLE);
  await client.createEntity({
    partitionKey: tenantId, rowKey: `${day}-${randomUUID()}`, day, month: day.slice(0, 7), page, sessionId
  });
}

function reportDays(days, now, reportingStart) {
  const today = new Date(shopDate.format(now) + "T00:00:00Z");
  const result = new Map();
  for (let offset = days - 1; offset >= 0; offset--) {
    const date = new Date(today);
    date.setUTCDate(today.getUTCDate() - offset);
    const day = date.toISOString().slice(0, 10);
    if (day >= reportingStart) result.set(day, 0);
  }
  return result;
}

async function readTraffic(tenantId, dailyViews) {
  if (!dailyViews.size) return { visitors: 0, pageViews: 0, dailyViews: [], topPages: [] };
  const client = await getTableClient(TRAFFIC_TABLE);
  const months = [...new Set([...dailyViews.keys()].map(day => day.slice(0, 7)))];
  const filter = `PartitionKey eq '${tenantId}' and (${months.map(month => `month eq '${month}'`).join(" or ")})`;
  const sessions = new Set();
  const pageViews = new Map();
  let totalPageViews = 0;
  for await (const view of client.listEntities({ queryOptions: { filter } })) {
    if (!dailyViews.has(view.day) || !pages.has(view.page)) continue;
    sessions.add(view.sessionId);
    totalPageViews++;
    dailyViews.set(view.day, dailyViews.get(view.day) + 1);
    pageViews.set(view.page, (pageViews.get(view.page) || 0) + 1);
  }
  return {
    visitors: sessions.size,
    pageViews: totalPageViews,
    dailyViews: [...dailyViews].map(([day, views]) => ({ day, views })),
    topPages: [...pageViews].map(([page, views]) => ({ page, label: pages.get(page), views }))
      .sort((first, second) => second.views - first.views || first.label.localeCompare(second.label))
  };
}

async function countQuotes(tenantId, includesDate) {
  const client = await getTableClient("workitems");
  const filter = `PartitionKey eq '${tenantId}' and intakeSource eq '${STOREFRONT_LEAD_SOURCE}'`;
  let count = 0;
  for await (const item of client.listEntities({ queryOptions: { filter } })) {
    if (item.rowKey.startsWith("exodus-") && includesDate(item.createdAt)) count++;
  }
  return count;
}

async function readOverview(tenantId, staffId, range, now = new Date()) {
  const days = Number(range ?? 30);
  if (![7, 30, 90].includes(days)) throw new InvalidInput("Choose a 7-, 30-, or 90-day range.");
  const dailyViews = reportDays(days, now, reportingStartFor(tenantId));
  const includesDate = value => {
    const date = Date.parse(value);
    return Number.isFinite(date) && dailyViews.has(shopDate.format(date));
  };
  const [orders, traffic, quoteRequests] = await Promise.all([
    readOrders(tenantId, staffId), readTraffic(tenantId, dailyViews), countQuotes(tenantId, includesDate)
  ]);
  const recent = orders.filter(order => includesDate(order.placedAt));
  const customerOrders = recent.filter(order => !order.isTest);
  const paidSalesMinor = customerOrders.reduce((total, order) =>
    order.paymentStatus === "paid" && order.currency === "USD" ? total + (order.totalMinor ?? 0) : total, 0);
  return {
    ...traffic, paidSalesMinor, orderCount: customerOrders.length, testOrderCount: recent.length - customerOrders.length,
    quoteRequests, recentOrders: recent.slice(0, 5)
  };
}

module.exports = { recordPageView, readOverview };
