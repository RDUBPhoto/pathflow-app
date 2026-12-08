const test = require("node:test");
const assert = require("node:assert/strict");
const { makeShopCalendar, normalizeScheduleSettings } = require("../_shared/shop-hours");
const { workshopStatus } = require("../_shared/job-portal-jobs");

const calendar = makeShopCalendar(normalizeScheduleSettings({ timeZone: "America/Chicago" }));
const checkedInAt = "2026-12-07T22:00:00.000Z";
const completedAt = "2026-12-08T22:00:00.000Z";
const pickedUpAt = "2026-12-09T01:00:00.000Z";
const now = "2026-12-09T04:00:00.000Z";
const status = (work, date = now, invoice = { stage: "paid" }) => workshopStatus(work, invoice, calendar, Date.parse(date));

test("the shop list requires physical check-in, not an upcoming or expired appointment", () => {
  assert.equal(status({ scheduledStart: "2026-12-09T15:00:00Z" }), null);
  assert.equal(status({ scheduledStart: "2026-12-01T15:00:00Z" }), null);
  assert.equal(status({ checkedInAt: "garbled" }), null);
  assert.equal(status({ checkedInAt }).stage, "In the shop");
  assert.equal(status({ checkedInAt }, now, { stage: "canceled" }), null);
});

test("pickup removes a completed job the next shop day, not at UTC midnight", () => {
  const job = { checkedInAt, completedAt, pickedUpAt };
  assert.deepEqual(status(job), { stage: "Completed", closed: true, completedAt, pickedUpAt });
  assert.equal(status(job, "2026-12-09T05:59:59.999Z").stage, "Completed");
  assert.equal(status(job, "2026-12-09T06:00:00.000Z"), null);
  assert.equal(status({ checkedInAt, completedAt }, "2026-12-11T06:00:00.000Z").stage, "Completed",
    "the vehicle is still at the shop until pickup is recorded");
});
