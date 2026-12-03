const test = require("node:test");
const assert = require("node:assert/strict");
const { EmailClient } = require("@azure/communication-email");
const { TableClient } = require("../_shared/table-client");
const { appointmentCalendarFile } = require("../_shared/appointment-calendar");
const email = require("../email");

const unfold = value => value.replace(/\r\n /g, "");
const eventId = value => unfold(value).match(/^UID:(.+)$/m)[1];

test("calendar files keep a stable visit UID and escape and fold UTF-8 text", () => {
  const slot = {
    id: "appointment",
    start: new Date("2026-12-01T15:00:00Z"),
    end: new Date("2026-12-01T16:00:00Z")
  };
  const address = "Long address, suite 4; " + "\u00E9".repeat(40) + "\nBuilding 2";
  const file = appointmentCalendarFile("shop", slot, { name: "Test Shop", address });
  assert.match(file, /^BEGIN:VCALENDAR\r\nVERSION:2.0/);
  assert.match(unfold(file), /DTSTART:20261201T150000Z\r\nDTEND:20261201T160000Z/);
  assert.ok(unfold(file).includes("LOCATION:Long address\\, suite 4\\; " + "\u00E9".repeat(40) + "\\nBuilding 2"));
  assert.ok(file.split("\r\n").every(line => Buffer.byteLength(line) <= 75));
  assert.equal(eventId(file), eventId(appointmentCalendarFile("shop", { ...slot, end: new Date("2026-12-01T17:00:00Z") })));
  assert.notEqual(eventId(file), eventId(appointmentCalendarFile("other-shop", slot)));
  assert.equal(appointmentCalendarFile("shop", { ...slot, end: slot.start }), "");
});

test("staff appointment emails attach the saved shop-time event with Azure and SendGrid", async t => {
  const env = {
    PATHFLOW_ENVIRONMENT: "development", EMAIL_MODE: "azure", STORAGE_CONNECTION_STRING: "UseDevelopmentStorage=true",
    EMAIL_FROM: "shop@example.test", SENDGRID_API_KEY: "test-key",
    ACS_EMAIL_CONNECTION_STRING: "endpoint=https://test.communication.azure.com/;accesskey=dGVzdA=="
  };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  Object.assign(process.env, env);
  const slot = { id: "appointment", start: "2026-12-01T09:00:00", end: "2026-12-01T11:00:00", resource: "bay-1" };
  const providers = [];
  t.mock.method(TableClient, "fromConnectionString", (_, name) => ({
    async createTable() {},
    async getEntity(partition, id) {
      if (name === "schedule" && partition === "main" && id === slot.id) return { rowKey: id, customerId: "customer", ...slot };
      if (name === "appsettings" && partition === "primary-location" && id === "schedule.settings") {
        return { valueJson: '{"timeZone":"America/Los_Angeles"}' };
      }
      if (name === "appsettings" && partition === "primary-location" && id === "business.profile") {
        return { valueJson: '{"companyName":"Test Shop","companyAddress":"100 Main St, Suite 2"}' };
      }
      if (name === "emailtemplates" && partition === "primary-location" && id === "__sender__") {
        return { fromEmail: "owner@example.test", fromName: "Robert", replyTo: "service@example.test" };
      }
      throw Object.assign(new Error("Not found"), { statusCode: 404 });
    },
    async upsertEntity() {}
  }));
  t.mock.method(EmailClient.prototype, "beginSend", async payload => {
    providers.push(payload);
    return { pollUntilDone: async () => ({ status: "Succeeded", id: "mock-azure-email" }) };
  });
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "https://api.sendgrid.com/v3/mail/send");
    providers.push(JSON.parse(options.body));
    return new Response(null, { status: 202 });
  });
  async function send(patch = {}) {
    const context = { log: { error(error) { throw error; } } };
    await email(context, {
      method: "POST", headers: { host: "localhost", "x-tenant-id": "primary-location", "x-dev-user-email": "test@example.test" },
      body: {
        customerId: "customer", to: "customer@example.test", subject: "Appointment details", message: "Appointment",
        skipFooterTerms: true, calendarAppointment: slot, ...patch
      }
    });
    return context.res;
  }
  assert.equal((await send({ customerId: "different-customer" })).status, 409);
  assert.equal((await send({ calendarAppointment: { ...slot, end: "2026-12-01T12:00:00" } })).status, 409);
  assert.equal(providers.length, 0);
  assert.equal((await send()).status, 200);
  process.env.EMAIL_MODE = "sendgrid";
  assert.equal((await send()).status, 200);
  assert.deepEqual(providers[1].from, { email: "owner@example.test", name: "Test Shop" });
  assert.deepEqual(providers[1].reply_to, { email: "service@example.test" });
  const [azure, sendgrid] = providers.map(provider => provider.attachments[0]);
  assert.equal(azure.name, "appointment.ics");
  assert.equal(azure.contentType, "text/calendar");
  assert.equal(azure.contentId, undefined);
  assert.equal(sendgrid.filename, "appointment.ics");
  assert.equal(sendgrid.type, "text/calendar");
  assert.equal(sendgrid.disposition, "attachment");
  const first = unfold(Buffer.from(azure.contentInBase64, "base64").toString("utf8"));
  const second = unfold(Buffer.from(sendgrid.content, "base64").toString("utf8"));
  assert.equal(eventId(first), eventId(second));
  assert.match(first, /DTSTART:20261201T170000Z\r\nDTEND:20261201T190000Z/);
  assert.match(first, /LOCATION:100 Main St\\, Suite 2/);
});
