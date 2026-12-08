const { randomUUID } = require("node:crypto");
const { makeShopCalendar, normalizeScheduleSettings } = require("./shop-hours");
const { schedulePartition } = require("./appointment-calendar");
const { configuredBays, appointmentInterval, bayOverlaps, matchesJobAppointment, editableAppointment,
  portalAppointment, anchorLiftNotice } = require("./schedule-bays");
const { fail } = require("./parts-request-workflow");

async function optional(client, tenant, id) {
  try { return await client.getEntity(tenant, id); }
  catch (error) { if (error.statusCode !== 404) throw error; return null; }
}

async function liftSettings(table, tenant) {
  const settings = await table("appsettings");
  const row = await optional(settings, tenant, "schedule.settings") ||
    (tenant === "primary-location" ? await optional(settings, "main", "schedule.settings") : null);
  const raw = JSON.parse(row?.valueJson || "{}");
  const hours = normalizeScheduleSettings(raw);
  return { bays: configuredBays(raw), calendar: makeShopCalendar(hours), timeZone: hours.timeZone };
}

function jobClosed(work, invoice) {
  return !!(work.completedAt || work.pickedUpAt || ["completed", "canceled", "cancelled", "expired", "declined"].includes(invoice?.stage));
}

function jobStage(work, invoice, upcoming, appointments) {
  if (work.pickedUpAt || work.completedAt || invoice?.stage === "completed") return "Completed";
  if (jobClosed(work, invoice)) return "Closed";
  if (work.checkedInAt) return "In progress";
  if (upcoming) return "Scheduled";
  return appointments.length ? "Appointment ended" : "Not scheduled";
}

function workshopStatus(work, invoice, calendar, now = Date.now()) {
  if (!work || ["canceled", "cancelled", "expired", "declined"].includes(invoice?.stage)) return null;
  const checkedIn = Date.parse(work.checkedInAt || "");
  const completed = Date.parse(work.completedAt || "");
  const pickedUp = Date.parse(work.pickedUpAt || "");
  const today = calendar.dayKey(now);
  if (pickedUp <= now && calendar.dayKey(pickedUp) !== today) return null;
  if (completed <= now || pickedUp <= now) {
    if (!(checkedIn <= now) && calendar.dayKey(pickedUp <= now ? pickedUp : completed) !== today) return null;
    return { stage: "Completed", closed: true,
      completedAt: completed <= now ? new Date(completed).toISOString() : "",
      pickedUpAt: pickedUp <= now ? new Date(pickedUp).toISOString() : "" };
  }
  return checkedIn <= now && invoice?.stage !== "completed"
    ? { stage: "In the shop", closed: false, completedAt: "", pickedUpAt: "" } : null;
}

async function listWorkOrders(table, tenant, workRows, documents, jobInfo, { inShopOnly = false, now = Date.now() } = {}) {
  const { bays, calendar, timeZone } = await liftSettings(table, tenant);
  const partition = schedulePartition(tenant);
  const client = await table("schedule");
  const byJob = new Map();
  const byInvoice = new Map();
  const byBay = new Map();
  const append = (map, key, item) => {
    if (!key) return;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(item);
  };
  for await (const row of client.listEntities({ queryOptions: { filter: `PartitionKey eq '${partition}'` } })) {
    const interval = appointmentInterval(row, calendar);
    if (!(interval.start < interval.end)) continue;
    append(byBay, row.resource, interval);
    if (row.workItemId) append(byJob, row.workItemId, { row, interval });
    else append(byInvoice, row.invoiceId, { row, interval });
  }
  const jobs = [];
  for (const work of workRows) {
    const invoice = documents.get(work.invoiceId);
    if (!work.jobId && invoice?.documentType !== "invoice") continue;
    if (invoice?.customerId && work.customerId && invoice.customerId !== work.customerId) continue;
    const status = inShopOnly && workshopStatus(work, invoice, calendar, now);
    if (inShopOnly && !status) continue;
    const closed = jobClosed(work, invoice);
    const appointments = [...(byJob.get(work.rowKey) || []), ...(byInvoice.get(invoice?.id) || [])]
      .filter(({ row }) => matchesJobAppointment(row, work, invoice))
      .sort((a, b) => a.interval.start - b.interval.start)
      .map(({ row, interval }) => portalAppointment(row, interval, editableAppointment(row, interval, closed, now), bays, byBay));
    const upcoming = appointments.find(appointment => appointment.editable);
    const next = upcoming || appointments.at(-1);
    jobs.push({
      ...jobInfo(work, invoice), stage: jobStage(work, invoice, upcoming, appointments),
      closed, ...status, next, appointments, timeZone, updatedAt: work.updatedAt || work.createdAt || ""
    });
  }
  return jobs.sort((a, b) => Number(a.closed) - Number(b.closed) || Number(!!b.next?.editable) - Number(!!a.next?.editable) ||
    (a.next?.editable && b.next?.editable ? a.next.start.localeCompare(b.next.start) : b.updatedAt.localeCompare(a.updatedAt)));
}

async function moveLift({ table, tenant, work, invoice, input }) {
  const partition = schedulePartition(tenant);
  const client = await table("schedule");
  const row = await optional(client, partition, input.appointmentId);
  if (!row || !matchesJobAppointment(row, work, invoice)) fail(404, "This appointment isn't linked to the job.");
  const { bays, calendar } = await liftSettings(table, tenant);
  const slot = appointmentInterval(row, calendar);
  if (!editableAppointment(row, slot, jobClosed(work, invoice))) fail(409, "This appointment is no longer open for a lift change.");
  if (row.resource !== input.expectedResource || row.start !== input.expectedStart || row.end !== input.expectedEnd) {
    fail(409, "The appointment changed. Refresh and try again.");
  }
  if (row.resource === input.resource) return null;
  if (!bays.some(bay => bay.id === input.resource)) fail(400, "Choose a lift configured for this location.");
  const resource = input.resource.replace(/'/g, "''");
  const bookings = client.listEntities({ queryOptions: { filter: `PartitionKey eq '${partition}' and resource eq '${resource}'` } });
  for await (const booking of bookings) {
    if (bayOverlaps(slot, appointmentInterval(booking, calendar))) fail(409, "That lift is already booked for this appointment.");
  }
  const patch = {
    partitionKey: partition, rowKey: row.rowKey, resource: input.resource,
    updatedAt: new Date().toISOString(), revision: randomUUID(), ...anchorLiftNotice(row, input.resource)
  };
  if (typeof client.replaceIfRevision === "function") {
    const { timestamp, etag, ...stored } = row;
    if (!await client.replaceIfRevision({ ...stored, ...patch }, row.revision, timestamp)) {
      fail(409, "The appointment changed. Refresh and try again.");
    }
  } else {
    await client.updateEntity(patch, "Merge", { etag: row.etag });
  }
  return { ...row, ...patch, id: row.rowKey };
}

module.exports = { listWorkOrders, liftSettings, moveLift, workshopStatus };
