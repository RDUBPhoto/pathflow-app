const test = require("node:test");
const assert = require("node:assert/strict");
const { managePortal, portalState, publicSummary } = require("../_shared/customer-portal");
const { visitTimeline } = require("../_shared/visit-timeline");
const { TableClient } = require("../_shared/table-client");

const pickup = "2026-11-17T20:00:00Z";
const paid = "2026-11-18T20:00:00Z";
const settledVisit = {
  invoiceDoc: { total: 100, stage: "accepted" },
  invoice: { invoiceDataJson: '{"total":100}', amount: "100.00", paidAmount: 100, paidAt: paid },
  workItem: { pickedUpAt: pickup }
};

test("profile link retrieval requires the document's customer and reuses the existing link", async t => {
  const tenant = "portal-profile-test";
  const document = { id: "invoice-test", customerId: "customer-1", documentType: "invoice", stage: "sent" };
  const records = new Map();
  t.mock.method(TableClient, "fromConnectionString", (_, name) => ({
    async createTable() {},
    async getEntity(partition, id) {
      if (partition === tenant) {
        if (name === "servicedocuments" && id === document.id) return { documentJson: JSON.stringify(document) };
        if (name === "customerportals" && records.has(id)) return records.get(id);
      }
      throw Object.assign(new Error("Not found"), { statusCode: 404 });
    },
    async createEntity(row) { records.set(row.rowKey, row); },
    async upsertEntity(row) { records.set(row.rowKey, { ...records.get(row.rowKey), ...row }); }
  }));
  assert.equal(await managePortal(tenant, document.id, "issue", "another-customer"), null);
  assert.equal(records.size, 0);
  const invoiceLink = await managePortal(tenant, document.id, "issue");
  const profileLink = await managePortal(tenant, document.id, "issue", document.customerId);
  assert.match(profileLink.path, /^\/visit\/portal-profile-test#vp_/);
  assert.equal(profileLink.path, invoiceLink.path);
  assert.equal(await managePortal(tenant, document.id, "issue", "another-customer"), null);
  await managePortal(tenant, document.id, "revoke");
  assert.deepEqual(await managePortal(tenant, document.id, "issue", document.customerId), { status: "revoked", expiresAt: "" });
});

test("portal grace period starts when both pickup and payment are done", () => {
  assert.equal(portalState({}, { ...settledVisit, workItem: {} }).status, "active");
  const unpaid = { ...settledVisit, invoice: { ...settledVisit.invoice, paidAmount: 0, paidAt: "" } };
  assert.equal(portalState({}, unpaid).status, "active");
  assert.equal(portalState({}, {
    ...settledVisit, invoiceDoc: { ...settledVisit.invoiceDoc, total: 125 }
  }).status, "active", "unpublished added work keeps an outstanding balance");
  const now = Date.parse("2026-11-25T00:00:00Z");
  const state = portalState({}, settledVisit, now);
  assert.equal(state.status, "read-only");
  assert.equal(state.expiresAt, "2026-12-18T20:00:00.000Z");
  assert.equal(portalState({}, settledVisit, Date.parse(state.expiresAt)).status, "expired");
  assert.equal(portalState({ revoked: true }, settledVisit, now).status, "revoked");
});

test("an expired link stays closed if the balance subsequently changes", () => {
  const closedAt = paid;
  const unpaid = { ...settledVisit, invoice: { ...settledVisit.invoice, paidAmount: 0, paidAt: "" } };
  assert.equal(portalState({ closedAt }, unpaid, Date.parse("2027-01-01")).status, "expired");
  assert.equal(portalState({ closedAt, extendReadOnlyUntil: "2027-01-31T00:00:00Z" }, unpaid,
    Date.parse("2027-01-01")).status, "read-only", "staff can issue a new link for closed paperwork");
});

const timelineVisit = {
  quoteDoc: { id: 'quote-1' }, quote: { stage: 'accepted', snapshotUpdatedAt: pickup, updatedAt: paid },
  invoiceDoc: { id: 'invoice-1', stage: 'sent' }, invoice: { snapshotUpdatedAt: paid },
  workItem: null, appointment: null, payments: [], total: 125, balance: 125
};
const currentStep = visit => visitTimeline(visit).timeline.find(step => step.state === 'current')?.id;

test('visit timeline advances through payment, scheduling, work and pickup without guessing missing dates', () => {
  assert.equal(currentStep(timelineVisit), 'payment');
  const pending = visitTimeline({ ...timelineVisit, balance: 25 }).timeline;
  assert.equal(pending.find(step => step.state === 'current').label, 'Awaiting scheduling');
  assert.equal(pending.some(step => step.id === 'schedule'), false);
  assert.equal(pending.find(step => step.id === 'payment').state, 'due');
  assert.equal(currentStep({ ...timelineVisit, workItem: {}, appointment: { start: paid } }), 'awaiting-schedule');
  const booked = visitTimeline({ ...timelineVisit, appointment: { start: pickup, end: paid } });
  assert.equal(booked.timeline.find(step => step.state === 'current').id, 'schedule', 'a booking is confirmed even with a balance');
  assert.equal(booked.timeline.some(step => step.id === 'awaiting-schedule'), false);
  assert.equal(currentStep({ ...timelineVisit, workItem: { checkedInAt: paid } }), 'work');
  const ready = visitTimeline({ ...timelineVisit, workItem: { checkedInAt: pickup, completedAt: paid } });
  assert.equal(ready.timeline.find(step => step.id === 'ready').state, 'current');
  assert.match(ready.timeline.find(step => step.id === 'ready').description, /remaining balance/);
  const done = visitTimeline({ ...timelineVisit, balance: 0, workItem: { pickedUpAt: paid } });
  assert.ok(done.timeline.every(step => step.state === 'complete'));
  assert.equal(ready.timeline.some(step => ['schedule', 'awaiting-schedule'].includes(step.id)), false, 'walk-ins have no invented appointment');
});

test('quote-only and closed visits do not imply that the work or payment happened', () => {
  const quoteOnly = { ...timelineVisit, invoiceDoc: null, invoice: null, quote: { stage: 'sent', snapshotUpdatedAt: pickup } };
  assert.equal(currentStep(quoteOnly), 'quote');
  assert.equal(currentStep({ ...quoteOnly, quote: { ...quoteOnly.quote, stage: 'accepted' } }), 'invoice');
  const declined = visitTimeline({ ...quoteOnly, quote: { ...quoteOnly.quote, stage: 'declined', updatedAt: paid } });
  assert.equal(declined.timeline[0].state, 'closed');
  assert.ok(declined.timeline.slice(1).every(step => step.state === 'upcoming'));
  const invoiceOnly = visitTimeline({ ...timelineVisit, quoteDoc: null, quote: null });
  assert.equal(invoiceOnly.timeline[0].id, 'invoice');
  assert.equal(invoiceOnly.timeline.some(step => step.id === 'quote'), false);
});

test('payment timeline preserves individual deposits, final payments and reversal references', () => {
  const payments = [
    { kind: 'Payment', amount: 100, date: pickup },
    { kind: 'Final payment', amount: 25, date: paid },
    { kind: 'Refund', amount: 25, date: '2026-11-19T20:00:00Z' }
  ];
  const result = visitTimeline({ ...timelineVisit, payments, balance: 25 });
  const step = result.timeline.find(step => step.id === 'payment');
  assert.match(step.description, /\$100.00.*\$25.00/);
  assert.deepEqual(step.events.map(event => event.paymentIndex), [0, 1, 2]);
  assert.equal(step.events[2].label, 'Refund');
});

test('public portal paperwork uses published snapshots and excludes unrelated records and staff notes', async t => {
  const tenant = 'portal-paperwork-test';
  t.mock.method(TableClient, 'fromConnectionString', (_, name) => ({
    async createTable() {},
    async getEntity() { throw Object.assign(new Error('Not found'), { statusCode: 404 }); },
    async *listEntities({ queryOptions }) {
      assert.match(queryOptions.filter, new RegExp(`PartitionKey eq '${tenant}'`));
      if (name === 'paymentledger') {
        assert.match(queryOptions.filter, /invoiceId eq 'invoice-1'/);
        yield { amount: 25, paidAt: paid, transactionId: 'public-transaction', paymentKind: 'deposit' };
      }
    }
  }));
  const summary = await publicSummary(tenant, {
    status: 'active', expiresAt: '',
    quoteDoc: { id: 'quote-1', total: 999, staffNote: 'PRIVATE DRAFT' },
    quote: { snapshotUpdatedAt: pickup, stage: 'accepted', updatedAt: paid,
      quoteNumber: 'Q-1', quoteDataJson: JSON.stringify({ total: 100, staffNote: 'PRIVATE QUOTE',
        lineItems: [{ description: 'Published quote work', quantity: 1, lineTotal: 100, staffNote: 'PRIVATE LINE' }] }) },
    invoiceDoc: { id: 'invoice-1', customerId: 'customer-1', total: 999, staffNote: 'PRIVATE INVOICE' },
    invoice: { snapshotUpdatedAt: paid, amount: 75, paidAmount: 25, invoiceNumber: 'INV-1',
      reversalHistoryJson: JSON.stringify([{ operation: 'refund', amount: 5, createdAt: '2026-11-19T20:00:00Z', refundTransactionId: 'refund-reference' }]),
      invoiceDataJson: JSON.stringify({ total: 100, subtotal: 90, taxTotal: 10, customerNote: 'Customer instructions',
        staffNote: 'PRIVATE SNAPSHOT', lineItems: [{ description: 'Published invoice work', quantity: 1, lineTotal: 100 }] }) }
  });
  assert.equal(summary.quote.total, 100);
  assert.equal(summary.quote.subtotal, 100, 'legacy snapshots infer subtotal from published total');
  assert.equal(summary.invoice.total, 100);
  assert.equal(summary.invoice.balance, 75);
  assert.equal(summary.invoice.tax, 10);
  assert.equal(summary.invoice.lines[0].description, 'Published invoice work');
  assert.equal(summary.payments[0].reference, 'public-transaction');
  assert.equal(summary.payments[1].reference, 'refund-reference');
  assert.doesNotMatch(JSON.stringify(summary), /PRIVATE|999/);
});

test("a full return preserves the original payment and counts matching return records only once", async t => {
  const tenant = "portal-return-test";
  const refundDate = "2026-11-20T18:00:00Z";
  const postedReturn = { id: "returned-payment", provider: "paylynx", operation: "refund", amount: 159.07,
    transactionId: "refund-reference", originalTransactionId: "original-charge", createdAt: refundDate,
    creditInvoice: true, reason: "PRIVATE STAFF REASON", recordedBy: "private-staff@example.test" };
  t.mock.method(TableClient, "fromConnectionString", (_, name) => ({
    async createTable() {},
    async getEntity() { throw Object.assign(new Error("Not found"), { statusCode: 404 }); },
    async *listEntities({ queryOptions }) {
      assert.match(queryOptions.filter, /PartitionKey eq 'portal-return-test'/);
      if (name === "paymentledger") assert.match(queryOptions.filter, /invoiceId eq 'invoice-1'/);
    }
  }));
  const visit = { status: "read-only", expiresAt: "2026-12-10T18:00:00Z",
    invoiceDoc: { id: "invoice-1", documentType: "invoice", stage: "completed", customerId: "customer-1",
      invoiceNumber: "INV-1", total: 0, paidAmount: 0, returnCreditAmount: 159.07, refundTransactions: [postedReturn] },
    invoice: { snapshotUpdatedAt: paid, amount: 0, paidAmount: 0, returnCreditAmount: 159.07, paymentRevision: "return-revision",
      paidAt: paid, paymentAmount: 159.07, paymentProvider: "paylynx", paymentTransactionId: "original-charge",
      reversalHistoryJson: JSON.stringify([postedReturn]) }
  };
  const expected = [
    { kind: "Payment", amount: 159.07, reference: "original-charge", date: paid, method: "Card" },
    { kind: "Refund", amount: 159.07, reference: "refund-reference", date: refundDate, invoiceCredit: 159.07 }
  ];
  const summary = await publicSummary(tenant, visit);
  assert.deepEqual(summary.payments, expected);
  assert.equal(summary.invoice.balance, 0);
  assert.equal(summary.invoice.returnCredit, 159.07);
  assert.doesNotMatch(JSON.stringify(summary), /PRIVATE|private-staff/);
  const savedOnly = await publicSummary(tenant, { ...visit, invoice: { ...visit.invoice, reversalHistoryJson: "" } });
  assert.deepEqual(savedOnly.payments, expected);
});

test("a cash snapshot without a reference does not duplicate the ledger receipt", async t => {
  t.mock.method(TableClient, "fromConnectionString", (_, name) => ({
    async createTable() {},
    async getEntity() { throw Object.assign(new Error("Not found"), { statusCode: 404 }); },
    async *listEntities() {
      if (name !== "paymentledger") return;
      yield { rowKey: "first", invoiceId: "invoice-1", amount: 25, paidAt: pickup, provider: "manual", paymentMethod: "cash" };
      yield { rowKey: "second", invoiceId: "invoice-1", amount: 25, paidAt: paid, provider: "manual", paymentMethod: "cash" };
    }
  }));
  const summary = await publicSummary("portal-cash-test", {
    status: "active", expiresAt: "",
    invoiceDoc: { id: "invoice-1", documentType: "invoice", stage: "accepted", total: 50, paidAmount: 50 },
    invoice: { paidAt: paid, paymentAmount: 25, paidAmount: 50, paymentProvider: "manual", paymentMethod: "cash" }
  });
  assert.deepEqual(summary.payments.map(({ date, amount, method }) => [date, amount, method]),
    [[pickup, 25, "Cash"], [paid, 25, "Cash"]]);
});

test("the customer portal only returns a managed logo from its own location", async t => {
  const tenant = "portal-logo-test";
  const proxy = "/api/brandingUpload?blob=portal-logo-test%2Fshop.png";
  let logo;
  t.mock.method(TableClient, "fromConnectionString", (_, name) => ({
    async createTable() {},
    async getEntity(partition, id) {
      if (name === "appsettings" && id === "branding.logoUrl") {
        assert.equal(partition, tenant);
        return { valueJson: JSON.stringify(logo) };
      }
      throw Object.assign(new Error("Not found"), { statusCode: 404 });
    }
  }));
  const summary = () => publicSummary(tenant, { quoteDoc: { id: "doc", businessName: "Test Shop" } });
  assert.equal((await summary()).businessLogoUrl, "");
  logo = proxy;
  assert.equal((await summary()).businessLogoUrl, proxy);
  logo = "https://account.blob.core.windows.net/branding/portal-logo-test/shop.png";
  assert.equal((await summary()).businessLogoUrl, proxy);
  for (const invalid of [
    "/api/brandingUpload?blob=another-location%2Fshop.png",
    "/api/brandingUpload?blob=portal-logo-test%2F..%2Fshop.png",
    "https://unrelated.example.test/shop.png"
  ]) {
    logo = invalid;
    const visit = await summary();
    assert.equal(visit.businessLogoUrl, "");
    assert.equal(visit.businessName, "Test Shop");
  }
});

test("Primary Location visit calendars use the saved appointment from the legacy schedule partition", async t => {
  t.mock.method(TableClient, "fromConnectionString", (_, name) => ({
    async createTable() {},
    async getEntity() { throw Object.assign(new Error("Not found"), { statusCode: 404 }); },
    async *listEntities({ queryOptions }) {
      if (name === "schedule") {
        const slot = { rowKey: "appointment", customerId: "customer", start: "2030-12-01T10:00:00", end: "2030-12-01T11:00:00" };
        if (queryOptions.filter === "PartitionKey eq 'main' and workItemId eq 'visit-job'") {
          yield { ...slot, rowKey: "other-customer", customerId: "other-customer" };
          yield { ...slot, rowKey: "blocked", isBlocked: "true", start: "2030-12-01T09:00:00" };
          yield { ...slot, rowKey: "conflict", invoiceId: "different-visit", start: "2030-12-01T08:00:00" };
        } else {
          assert.equal(queryOptions.filter, "PartitionKey eq 'main' and invoiceId eq 'doc'");
          yield { ...slot, invoiceId: "doc" };
          yield { ...slot, rowKey: "later", invoiceId: "doc", start: "2030-12-02T10:00:00", end: "2030-12-02T11:00:00" };
        }
      }
    }
  }));
  const visit = await publicSummary("primary-location", {
    invoiceDoc: { id: "doc", documentType: "invoice", stage: "sent", customerId: "customer", businessName: "Test Shop", businessAddress: "100 Main St" },
    workItem: { rowKey: "visit-job" }
  });
  assert.equal(visit.appointment.start, "2030-12-01T16:00:00.000Z");
  assert.match(visit.appointment.calendarFile, /DTSTART:20301201T160000Z\r\nDTEND:20301201T170000Z/);
  assert.match(visit.appointment.calendarFile, /LOCATION:100 Main St/);
  assert.equal(visit.appointment.id, undefined);
  assert.equal(visit.timeline.find(step => step.state === "current").id, "schedule");
});
