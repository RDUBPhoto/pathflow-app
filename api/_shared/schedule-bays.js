const { isBlockedAppointment } = require("./appointment-calendar");

const DEFAULT_BAYS = ["Two-Post Lift 1", "Two-Post Lift 2", "Two-Post Lift 3", "Two-Post Lift 4", "Four-Post Lift"]
  .map((name, index) => ({ id: `bay-${index + 1}`, name }));

function configuredBays(settings) {
  if (!Array.isArray(settings?.bays) || !settings.bays.length) return DEFAULT_BAYS;
  return [...new Map(settings.bays
    .filter(bay => typeof bay?.id === "string" && bay.id.trim())
    .map(bay => [bay.id.trim(), { id: bay.id.trim(), name: String(bay.name || bay.id).trim() }])).values()];
}

function appointmentInterval(row, calendar) {
  const ms = value => calendar.parseAppointment(value)?.getTime() ?? NaN;
  return {
    id: row.rowKey, start: ms(row.start), end: ms(row.end),
    occupiedUntil: Math.min(ms(row.end), ms(row.actualEnd) || Infinity, ms(row.bayReleasedAt) || Infinity)
  };
}

function bayOverlaps(slot, booking) {
  return slot.id !== booking.id && booking.start < slot.end && slot.start < booking.occupiedUntil &&
    booking.start < booking.occupiedUntil;
}

function matchesJobAppointment(row, work, invoice) {
  const customerId = work.customerId || invoice?.customerId;
  return !!customerId && row.customerId === customerId && !isBlockedAppointment(row) &&
    (!row.invoiceId || row.invoiceId === invoice?.id) &&
    (row.workItemId ? row.workItemId === work.rowKey : !!row.invoiceId);
}

function editableAppointment(row, interval, jobClosed, now = Date.now()) {
  return !jobClosed && !row.actualEnd && !row.bayReleasedAt && interval.start < interval.end && interval.end > now;
}

function portalAppointment(row, interval, editable, bays, byBay) {
  const current = bays.find(bay => bay.id === row.resource);
  return {
    id: row.rowKey, resource: row.resource || "", lift: current?.name || row.resource || "No lift",
    start: new Date(interval.start).toISOString(), end: new Date(interval.end).toISOString(),
    savedStart: row.start, savedEnd: row.end, editable,
    lifts: editable ? bays.map(bay => ({
      ...bay, available: !byBay.get(bay.id)?.some(booking => bayOverlaps(interval, booking))
    })) : []
  };
}

function anchorLiftNotice(row, resource) {
  if (!row.appointmentInfoSentAt) return {};
  const previous = row.appointmentInfoSentResource || row.resource;
  // A lift change is internal. Carry forward only a notice that matched before the move.
  const matches = previous === row.resource &&
    (row.appointmentInfoSentScheduleStart || row.start) === row.start &&
    (row.appointmentInfoSentScheduleEnd || row.end) === row.end &&
    (row.appointmentInfoSentCustomerId || row.customerId) === row.customerId;
  return {
    appointmentInfoSentResource: matches ? resource : previous,
    appointmentInfoSentScheduleStart: row.appointmentInfoSentScheduleStart || row.start,
    appointmentInfoSentScheduleEnd: row.appointmentInfoSentScheduleEnd || row.end,
    appointmentInfoSentCustomerId: row.appointmentInfoSentCustomerId || row.customerId
  };
}

module.exports = { configuredBays, appointmentInterval, bayOverlaps, matchesJobAppointment, editableAppointment, portalAppointment, anchorLiftNotice };
