const { isCalendarDate } = require("./exodus-shop-date");
const { makeShopCalendar } = require("./shop-hours");

// A launch date is an inclusive shop day, independent of the range a caller selects.
function reportingStartFor(tenantId) {
  const raw = process.env.REPORTING_START_DATES_JSON;
  if (!raw) return "";
  let dates;
  try {
    dates = JSON.parse(raw);
  } catch {
    throw new Error("Invalid reporting start configuration.");
  }
  if (!dates || typeof dates !== "object" || Array.isArray(dates)) {
    throw new Error("Invalid reporting start configuration.");
  }
  if (!Object.hasOwn(dates, tenantId)) return "";
  if (!isCalendarDate(dates[tenantId])) throw new Error("Invalid workspace reporting start date.");
  return dates[tenantId];
}

function reportingBoundary(start, settings) {
  const calendar = makeShopCalendar(settings);
  const midnight = day => calendar.parseAppointment(day + "T00:00:00");
  const cutoff = midnight(start);
  function readDate(value) {
    if (value instanceof Date) return value;
    return isCalendarDate(value) ? midnight(value) : calendar.parseAppointment(value);
  }
  const includes = value => {
    const date = readDate(value);
    return !!date && date >= cutoff;
  };

  // Filter before attribution, aging, conversion and forecast calculations. An edit
  // timestamp is not evidence that an old or undated record originated after launch.
  function selectActivity(raw) {
    const created = row => includes(row.createdAt);
    const optional = value => !value || includes(value);
    const selected = {
      ...raw,
      workItems: raw.workItems.filter(row => created(row) && optional(row.invoiceDate)
        && optional(row.closedAt) && optional(row.paidAt) && optional(row.checkedInAt) && optional(row.completedAt)),
      events: raw.events.filter(row => includes(row.at || row.createdAt)),
      emailMessages: raw.emailMessages.filter(created),
      smsMessages: raw.smsMessages.filter(created),
      purchaseOrders: raw.purchaseOrders.filter(row => includes(row.createdAt || row.submittedAt || row.receivedAt)
        && optional(row.submittedAt) && optional(row.receivedAt)),
      schedule: raw.schedule.filter(row => includes(row.start) && optional(row.createdAt)),
      inventoryNeeds: raw.inventoryNeeds.filter(row => includes(row.createdAt || row.scheduleStart)
        && optional(row.scheduleStart))
    };

    // Directory imports can carry today's creation timestamp for years of customers.
    // Count distinct profiles with qualifying activity, including returning customers.
    const active = new Set();
    for (const rows of [selected.workItems, selected.schedule, selected.inventoryNeeds,
      selected.emailMessages, selected.smsMessages]) {
      for (const row of rows) if (row.customerId) active.add(row.customerId);
    }
    selected.customers = raw.customers.filter(row => active.has(row.rowKey));
    return selected;
  }

  return { start, timeZone: settings.timeZone, calendar, midnight, readDate, selectActivity };
}

module.exports = { reportingStartFor, reportingBoundary };
