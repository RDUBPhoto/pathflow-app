const { createHash } = require("node:crypto");

function schedulePartition(tenant) {
  // Primary Location uses the original schedule partition.
  return tenant === "primary-location" ? "main" : tenant;
}

function isBlockedAppointment(row) {
  return [true, 1, "1", "true"].includes(row.isBlocked);
}

function dateTime(date) {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

function escapedText(value) {
  return String(value ?? "").trim().slice(0, 500).replace(/\\/g, "\\\\")
    .replace(/\r\n|\r|\n/g, "\\n").replace(/[;,]/g, "\\$&")
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "");
}

function foldLine(line) {
  let output = "";
  let bytes = 0;
  for (const character of line) {
    const size = Buffer.byteLength(character);
    if (bytes + size > 75) {
      output += "\r\n ";
      bytes = 1;
    }
    output += character;
    bytes += size;
  }
  return output;
}

function appointmentCalendarFile(tenant, appointment, business = {}) {
  const { id, start, end, updatedAt } = appointment;
  if (!id || !start || !end || !(Number.isFinite(start.getTime()) && start < end)) return "";
  const uid = createHash("sha256").update(JSON.stringify([tenant, id])).digest("hex");
  const updated = updatedAt ? new Date(updatedAt) : new Date(NaN);
  const hasUpdatedAt = Number.isFinite(updated.getTime());
  const title = business.name ? `${business.name} appointment` : "Service appointment";
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Pathflow//Service Appointment//EN",
    "BEGIN:VEVENT",
    `UID:${uid}@pathflow-app.com`,
    `DTSTAMP:${dateTime(hasUpdatedAt ? updated : new Date())}`,
    `DTSTART:${dateTime(start)}`,
    `DTEND:${dateTime(end)}`,
    ...(hasUpdatedAt ? [`LAST-MODIFIED:${dateTime(updated)}`] : []),
    `SUMMARY:${escapedText(title)}`,
    ...(business.address ? [`LOCATION:${escapedText(business.address)}`] : []),
    "STATUS:CONFIRMED",
    "END:VEVENT",
    "END:VCALENDAR",
    ""
  ].map(foldLine).join("\r\n");
}

module.exports = { appointmentCalendarFile, isBlockedAppointment, schedulePartition };
