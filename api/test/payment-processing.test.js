const test = require("node:test");
const assert = require("node:assert/strict");
const https = require("node:https");
const { EventEmitter } = require("node:events");
const { createHmac } = require("node:crypto");
const { TableClient } = require("../_shared/table-client");
const charge = require("../payment-charge");
const refund = require("../payment-refund");
const invoiceResponse = require("../invoice-response");
const terminal = require("../paylynx-terminal");
const { listDocuments } = require("../service-documents");

async function fixture(run, provider = "authorize-net", hostedMode = "") {
  const originalTable = TableClient.fromConnectionString;
  const originalRequest = https.request;
  const originalFetch = global.fetch;
  const tenant = "shop-a";
  const environment = {
    STORAGE_CONNECTION_STRING: "UseDevelopmentStorage=true", EMAIL_MODE: "mock", SMS_MODE: "mock",
    SENDGRID_API_KEY: "synthetic-email-key", EMAIL_FROM: "sender@example.test",
    PUBLIC_APP_BASE_URL: "https://app.example.test",
    PATHFLOW_ENVIRONMENT: hostedMode ? "production" : "development", PAYLYNX_SANDBOX_TENANT_ID: tenant,
    PAYLYNX_SANDBOX_SOURCE_KEY: "synthetic-private", PAYLYNX_SANDBOX_TOKENIZATION_KEY: "pk_syntheticPublic",
    PAYLYNX_SANDBOX_PIN: "", WEBSITE_SITE_NAME: hostedMode ? "hosted-fixture" : "",
    PAYLYNX_ACCOUNTS_JSON: hostedMode ? JSON.stringify({ [tenant]: { [hostedMode]: {
      sourceKey: "synthetic-private", tokenizationKey: "pk_syntheticPublic",
      terminal: { id: "reader-3381", name: "Shop card reader", webhookSecret: "synthetic-webhook-secret" }
    } } }) : ""
  };
  const previous = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]));
  Object.assign(process.env, environment);
  const tables = new Map();
  const rows = name => {
    if (!tables.has(name)) tables.set(name, new Map());
    return tables.get(name);
  };
  function put(table, row) { rows(table).set(`${row.partitionKey}|${row.rowKey}`, row); }
  const invoice = { partitionKey: tenant, rowKey: "invoice-a", publicToken: "payment-token",
    invoiceNumber: "INV-A", customerId: "customer-a", customerName: "Fixture Customer",
    customerEmail: "fixture@example.test", snapshotPaymentProvider: provider, amount: "125.00",
    invoiceDataJson: JSON.stringify({ total: 125, customerId: "customer-a", lineItems: [] }) };
  put("invoiceresponses", invoice);
  put("lanes", { partitionKey: tenant, rowKey: "invoice-lane", stageKey: "invoiced" });
  put("appsettings", { partitionKey: tenant, rowKey: "billing.paymentProviders",
    valueJson: JSON.stringify({ providers: [{ key: provider, connected: true, mode: hostedMode || "test" }] }) });
  if (hostedMode) {
    const { createHash } = require("node:crypto");
    put("authsessions", { partitionKey: "v1", rowKey: createHash("sha256").update("saved-fixture").digest("hex"),
      email: "staff@example.test", expiresAt: new Date(Date.now() + 60000).toISOString() });
    put("useraccess", { partitionKey: "v1", rowKey: "staff@example.test", email: "staff@example.test",
      status: "active", locationIdsJson: JSON.stringify([tenant]), rolesJson: '["authenticated","admin"]' });
  }
  put("appsettings", { partitionKey: tenant, rowKey: "billing.paymentProviders.authorizeNetCredentials",
    valueJson: JSON.stringify({ apiLoginId: "synthetic", transactionKey: "synthetic" }) });
  TableClient.fromConnectionString = (_, name) => ({
    async createTable() {},
    async getEntity(partitionKey, rowKey) {
      const entity = rows(name).get(`${partitionKey}|${rowKey}`);
      if (!entity) throw Object.assign(new Error("Missing row"), { statusCode: 404 });
      return { ...entity };
    },
    async createEntity(entity) {
      const key = `${entity.partitionKey}|${entity.rowKey}`;
      if (rows(name).has(key)) throw Object.assign(new Error("Row exists"), { statusCode: 409 });
      put(name, { ...entity });
    },
    async upsertEntity(entity) {
      put(name, { ...rows(name).get(`${entity.partitionKey}|${entity.rowKey}`), ...entity });
    },
    async deleteEntity(pk, rk) { rows(name).delete(`${pk}|${rk}`); },
    async *listEntities(options) {
      const partition = options?.queryOptions?.filter?.match(/PartitionKey eq '([^']+)'/)?.[1];
      for (const row of rows(name).values()) if (!partition || row.partitionKey === partition) yield { ...row };
    }
  });
  const processorCalls = [];
  const outboundEmails = [];
  const gatewayTransactions = new Map();
  let surcharge = {};
  let chargeStatus = "captured";
  global.fetch = async (url, options) => {
    if (url === "https://api.sendgrid.com/v3/mail/send") {
      outboundEmails.push(JSON.parse(options.body));
      return new Response(null, { status: 202 });
    }
    assert.equal(new URL(url).hostname, hostedMode === "live" ? "api.paylynxgateway.com" : "api.sandbox.paylynxgateway.com");
    assert.equal(options.headers.authorization, `Basic ${Buffer.from("synthetic-private:").toString("base64")}`);
    if (url.endsWith("/surcharge")) return Response.json(surcharge);
    const operation = new URL(url).pathname.split("/").pop();
    if (options.method === "GET") return Response.json(gatewayTransactions.get(Number(operation)) || {
      id: Number(operation), transaction_details: { type: "charge" },
      amount_details: { amount: 125 }, status_details: { status: chargeStatus }
    });
    assert.ok(["charge", "terminal-charge", "void", "refund"].includes(operation));
    return new Promise(resolve => processorCalls.push({
      operation,
      payload: JSON.parse(options.body),
      respond(body, status = 200) { resolve(Response.json(body, { status })); }
    }));
  };
  https.request = (options, callback) => {
    assert.equal(options.hostname, "apitest.authorize.net");
    const request = new EventEmitter();
    let requestBody;
    request.write = value => { requestBody = JSON.parse(value); };
    request.end = () => processorCalls.push({
      amount: requestBody.createTransactionRequest.transactionRequest.amount,
      respond(responseCode, transId) {
        const response = new EventEmitter();
        response.statusCode = 200;
        callback(response);
        response.emit("data", Buffer.from(JSON.stringify({ messages: { resultCode: "Ok" },
          transactionResponse: { responseCode, transId, accountNumber: "XXXX1111" } })));
        response.emit("end");
      }
    });
    return request;
  };
  const staffHeaders = hostedMode ? { host: "app.example.test", cookie: "pf_session=saved-fixture" }
    : { host: "localhost:4200", "x-dev-user-email": "staff@example.test" };
  const request = async (options = {}, method = "POST", staff = false) => {
    const context = { log: { error() {}, warn() {} } };
    const card = provider === "paylynx"
      ? { source: "nonce-synthetic" }
      : { cardNumber: "4111111111111111", cardCode: "123" };
    const input = { invoiceId: invoice.rowKey, publicToken: invoice.publicToken, amount: "125.00",
      expiryMonth: "12", expiryYear: "2030", ...card, ...options };
    await charge(context, { method, headers: { "x-tenant-id": tenant, ...(staff ? staffHeaders : {}) },
      ...(method === "GET" ? { query: input } : { body: input }) });
    return context.res;
  };
  const reverse = async (body = {}, staff = true, method = "POST") => {
    const context = { log: { error() {}, warn() {} } };
    const input = { invoiceId: invoice.rowKey, provider: "paylynx", originalTransactionId: "83001", amount: "125.00", ...body };
    await refund(context, { method, headers: { "x-tenant-id": tenant, ...(staff ? staffHeaders : {}) },
      ...(method === "GET" ? { query: input } : { body: input }) });
    return context.res;
  };
  const snapshot = async (publicToken = invoice.publicToken) => {
    const context = { log: { error() {} } };
    await invoiceResponse(context, { method: "GET", headers: { "x-tenant-id": tenant },
      query: { invoiceId: invoice.rowKey, publicToken } });
    return context.res.body.item;
  };
  const addSharedInvoice = (overrides = {}) => put("servicedocuments", { partitionKey: tenant, rowKey: invoice.rowKey, revision: "fixture",
    documentJson: JSON.stringify({ id: invoice.rowKey, documentType: "invoice", invoiceNumber: "INV-A",
      stage: "accepted", total: 125, paidAmount: 125, ...overrides }) });
  const configureGateway = async mode => {
    const context = { log: { error() {}, warn() {} } };
    await require('../settings')(context, { method: 'POST', headers: { 'x-tenant-id': tenant, ...staffHeaders },
      body: { key: 'billing.paymentProviders', value: {
        defaultProvider: 'paylynx', providers: [{ key: 'paylynx', connected: true, mode }]
      } } });
    return context.res;
  };
  const hook = async (reference, type = "succeeded", valid = true) => {
    const rawBody = JSON.stringify({ event: "transaction", type, subType: "charge", data: { reference_number: reference } });
    const signature = createHmac("sha256", valid ? "synthetic-webhook-secret" : "fake").update(rawBody).digest("hex");
    const context = { log: { warn() {} } };
    await terminal(context, { method: "POST", params: { tenantId: tenant, mode: hostedMode },
      headers: { "x-signature": signature }, rawBody });
    return context.res;
  };
  const terminalReview = async (body, staff = true) => {
    const context = { log: { warn() {} } };
    await terminal(context, { method: body ? "PATCH" : "GET", body,
      headers: { "x-tenant-id": tenant, ...(staff ? staffHeaders : {}) } });
    return context.res;
  };
  try { await run({ request, rows, put, hook, terminalReview, gatewayTransactions, tenant,
    processorCalls, outboundEmails, reverse, snapshot, invoice, addSharedInvoice,
    configureGateway, setChargeStatus: status => { chargeStatus = status; }, setSurcharge: value => { surcharge = value; },
    setGatewayTransaction: (id, type, amount, fee = 0, status = "captured") => gatewayTransactions.set(id, {
      id, transaction_details: { type }, amount_details: { amount, surcharge: fee }, status_details: { status }
    }) }); }
  finally {
    TableClient.fromConnectionString = originalTable;
    https.request = originalRequest;
    global.fetch = originalFetch;
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("an active visit can pay for a saved add-on without resending the invoice", () => fixture(async ({ request, rows, snapshot, invoice, addSharedInvoice, processorCalls }) => {
  const { managePortal, openPortal, publicSummary } = require("../_shared/customer-portal");
  const firstPaidAt = "2026-11-30T19:04:26.557Z";
  const changes = new Date().toISOString();
  Object.assign(invoice, { paidAmount: 125, paidAt: firstPaidAt, snapshotUpdatedAt: firstPaidAt, stage: "accepted" });
  rows("paymentledger").set("shop-a|original", { partitionKey: "shop-a", rowKey: "original", invoiceId: invoice.rowKey,
    amount: 125, paidAt: firstPaidAt, provider: "manual", paymentKind: "initial" });
  addSharedInvoice({ customerId: "customer-a", stage: "sent", total: 175, subtotal: 175, paidAmount: 125,
    staffNote: "shop-only", updatedAt: changes,
    lineItems: [{ id: "original-work", description: "Original work", type: "labor", quantity: 1, unitPrice: 125, lineTotal: 125 },
      { id: "add-on", description: "Requested add-on", type: "part", quantity: 1, unitPrice: 50, lineTotal: 50, staffNote: "shop-only" }],
    timeline: [{ id: "poll", message: "Payment recorded on invoice.", createdAt: changes }] });
  const { path } = await managePortal("shop-a", "invoice-a", "issue");
  const publicToken = path.split("#")[1];
  const summary = await publicSummary("shop-a", await openPortal("shop-a", publicToken));
  assert.equal(summary.invoice.balance, 50);
  assert.equal(summary.invoice.canPay, true);
  assert.equal(summary.invoice.lines[1].description, "Requested add-on");
  assert.doesNotMatch(JSON.stringify(summary), /shop-only/);
  assert.equal((await snapshot(publicToken)).amount, "50");
  assert.equal((await snapshot()).amount, "0", "the older email link still has the original settled amount before portal checkout");
  assert.equal((await request({ publicToken, amount: "25" })).status, 409);
  assert.equal(processorCalls.length, 0);
  const pending = request({ publicToken, amount: "50" });
  await new Promise(resolve => setImmediate(resolve));
  if (!processorCalls.length) assert.fail(JSON.stringify(await pending));
  assert.equal(processorCalls[0].payload.amount, 50);
  processorCalls[0].respond({ status: "Approved", status_code: "A", reference_number: 83001, auth_amount: 50, last_4: "1111" });
  assert.equal((await pending).body.paidAmount, 175);
  const settled = await publicSummary("shop-a", await openPortal("shop-a", publicToken));
  assert.equal(settled.invoice.balance, 0);
  assert.equal(settled.invoice.canPay, false);
  const documents = await listDocuments("shop-a");
  assert.equal(documents[0].document.stage, "accepted");
  assert.equal(documents[0].document.paidAmount, 175);
  assert.deepEqual(documents[0].document.timeline.map(entry => entry.message), ["$125.00 payment received.", "$50.00 payment received."]);
  assert.equal(documents[0].document.timeline[0].createdAt, firstPaidAt);
  assert.equal((await request({ publicToken, amount: "50" })).status, 200);
  assert.equal(processorCalls.length, 1);
  assert.equal((await request({ publicToken, invoiceId: "unrelated-invoice", amount: "50" })).status, 404);
  await managePortal("shop-a", "invoice-a", "revoke");
  assert.equal((await request({ publicToken, amount: "50" })).status, 404);
}, "paylynx"));

test("an issued invoice can start portal checkout without a previous payment link; drafts cannot", () => fixture(async ({ rows, snapshot, addSharedInvoice, request }) => {
  const { managePortal, openPortal, publicSummary } = require("../_shared/customer-portal");
  rows("invoiceresponses").clear();
  addSharedInvoice({ customerId: "customer-a", stage: "sent", paidAmount: 0 });
  const { path } = await managePortal("shop-a", "invoice-a", "issue");
  const publicToken = path.split("#")[1];
  const visit = await publicSummary("shop-a", await openPortal("shop-a", publicToken));
  assert.equal(visit.invoice.canPay, true);
  assert.equal((await snapshot(publicToken)).amount, "125");
  assert.equal((await request({ publicToken }, "GET")).status, 200);
  addSharedInvoice({ customerId: "customer-a", stage: "draft", paidAmount: 0 });
  assert.equal(await snapshot(publicToken), undefined);
  assert.equal((await request({ publicToken }, "GET")).status, 404);
}, "paylynx"));

test("staff recording an add-on payment without an emailed link keeps the original paid amount", () => fixture(async ({ rows, invoice, addSharedInvoice }) => {
  delete invoice.publicToken;
  Object.assign(invoice, { paidAmount: 125, paymentAmount: 125, paymentProvider: "manual", paidAt: "2026-11-30T19:04:26.557Z", stage: "accepted" });
  addSharedInvoice({ customerId: "customer-a", stage: "sent", total: 175, paidAmount: 125 });
  const body = { op: "record-manual-payment", action: "pay", invoiceId: "invoice-a", invoiceNumber: "INV-A", customerId: "customer-a", paymentAmount: 50 };
  for (let attempt = 0; attempt < 2; attempt++) {
    const context = { log: { error() {} } };
    await invoiceResponse(context, { method: "POST", body, headers: { host: "localhost:4200",
      "x-dev-user-email": "staff@example.test", "x-tenant-id": "shop-a" } });
    assert.equal(context.res.status, 200);
  }
  const saved = rows("invoiceresponses").get("shop-a|invoice-a");
  assert.equal(saved.paidAmount, 175);
  assert.equal(saved.paymentKind, "final");
  assert.equal(rows("paymentledger").size, 1);
}, "paylynx"));

test("charge uses the published balance and a confirmed response creates one job and ledger entry", () => fixture(async ({ request, rows, processorCalls }) => {
  assert.equal((await request({ amount: "124.99" })).status, 409);
  assert.equal(processorCalls.length, 0);
  const first = request();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(processorCalls[0].amount, "125.00");
  assert.equal((await request()).status, 409);
  processorCalls[0].respond("1", "83001");
  const confirmed = await first;
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.body.paidAmount, 125);
  assert.equal(confirmed.body.receiptSent, false);
  assert.equal((await request()).status, 200);
  assert.equal(processorCalls.length, 1);
  assert.equal(rows("paymentledger").size, 1);
  assert.equal(rows("servicejobs").size, 1);
  assert.equal(rows("workitems").size, 1);
  assert.equal(rows("emailmessages").size, 1);
}));

test("PayLynx tokenized checkout records one payment, job and receipt", () => fixture(async ({ request, rows, processorCalls }) => {
  assert.equal((await request({ publicToken: "wrong" }, "GET")).status, 404);
  const config = await request({}, "GET");
  assert.deepEqual(config.body, { ok: true, tokenizationKey: "pk_syntheticPublic", mode: "test" });
  assert.equal((await request({ cardNumber: "4111111111111111" })).status, 400);
  assert.equal((await request({ amount: "1.00" })).status, 409);
  assert.equal(processorCalls.length, 0);

  const first = request();
  await new Promise(resolve => setImmediate(resolve));
  const { payload, respond } = processorCalls[0];
  assert.equal(payload.source, "nonce-synthetic");
  assert.equal(payload.amount, 125);
  assert.equal(payload.card, undefined);
  assert.equal(payload.cvv2, undefined);
  assert.equal(payload.transaction_details.invoice_number, "INV-A");
  assert.equal((await request()).status, 409);
  respond({ status: "Approved", status_code: "A", reference_number: 83001, auth_amount: 125, last_4: "1111" });
  const approved = await first;
  assert.equal(approved.body.provider, "paylynx");
  assert.equal(approved.body.transactionId, "83001");
  assert.equal((await request()).status, 200);
  assert.equal(processorCalls.length, 1);
  assert.equal(rows("paymentledger").size, 1);
  assert.equal(rows("servicejobs").size, 1);
  assert.equal(rows("emailmessages").size, 1);
}, "paylynx"));

test("payment receipt embeds the invoice logo, disables link rewriting, and sends once", () => fixture(async ({
  request, rows, processorCalls, outboundEmails, invoice, addSharedInvoice
}) => {
  const { BlobServiceClient } = require("@azure/storage-blob");
  const { Readable } = require("node:stream");
  const { managePortal } = require("../_shared/customer-portal");
  const originalBlob = BlobServiceClient.fromConnectionString;
  const loadedLogos = [];
  BlobServiceClient.fromConnectionString = () => ({
    getContainerClient(container) {
      assert.equal(container, "branding");
      return { getBlobClient(name) {
        loadedLogos.push(name);
        return { async exists() { return true; }, async download() {
          return { contentType: "image/png", readableStreamBody: Readable.from([Buffer.from("synthetic-logo")]) };
        } };
      } };
    }
  });

  try {
    process.env.EMAIL_MODE = "sendgrid";
    invoice.snapshotUpdatedAt = new Date().toISOString();
    addSharedInvoice({ customerId: "customer-a", stage: "sent", paidAmount: 0,
      businessName: "Exodus 4x4", businessLogoUrl: "/api/brandingUpload?blob=shop-a%2Finvoice-logo.png",
      businessPhone: "512-555-0100", businessAddress: "123 Test Street" });
    rows("appsettings").set("shop-a|branding.logoUrl", { partitionKey: "shop-a", rowKey: "branding.logoUrl",
      valueJson: JSON.stringify("/api/brandingUpload?blob=shop-a%2Fnew-logo.png") });
    rows("appsettings").set("shop-a|business.profile", { partitionKey: "shop-a", rowKey: "business.profile",
      valueJson: JSON.stringify({ companyName: "Exodus 4x4" }) });
    const portal = await managePortal("shop-a", "invoice-a", "open");
    const publicToken = portal.path.split("#")[1];
    const pending = request({ publicToken });
    await new Promise(resolve => setImmediate(resolve));
    if (!processorCalls.length) assert.fail(JSON.stringify(await pending));
    processorCalls[0].respond({ status: "Approved", status_code: "A", reference_number: 83001,
      auth_amount: 125, last_4: "1111" });
    const confirmed = await pending;
    assert.equal(confirmed.body.receiptSent, true);
    assert.equal(outboundEmails.length, 1);
    const sent = outboundEmails[0];
    assert.equal(sent.from.name, "Exodus 4x4");
    assert.deepEqual(sent.tracking_settings, { click_tracking: { enable: false, enable_text: false } });
    const html = sent.content.find(item => item.type === "text/html").value;
    const plain = sent.content.find(item => item.type === "text/plain").value;
    assert.match(html, /Exodus 4x4 logo/);
    assert.match(html, /123 Test Street/);
    assert.match(html, /src="cid:branding-/);
    assert.ok(html.includes(`href="https://app.example.test${portal.path}"`));
    assert.ok(plain.includes(`View your visit: https://app.example.test${portal.path}`));
    assert.equal(sent.attachments[0].disposition, "inline");
    assert.equal(sent.attachments[0].type, "image/png");
    assert.equal(sent.attachments[0].content, Buffer.from("synthetic-logo").toString("base64"));
    assert.deepEqual(loadedLogos, ["shop-a/invoice-logo.png"]);
    assert.equal((await request({ publicToken })).body.receiptSent, true);
    assert.equal(outboundEmails.length, 1, "retry must not send another receipt");
    assert.equal(processorCalls.length, 1, "retry must not charge again");
    assert.equal(rows("emailmessages").size, 1);

    await require("../email").sendOutboundEmail({ log() {} }, "shop-a", {
      to: "fixture@example.test", subject: "Regular email", message: "Hello", html: "<p>Hello</p>", skipFooterTerms: true
    });
    assert.equal(outboundEmails[1].tracking_settings, undefined, "other email tracking follows existing settings");
  } finally {
    BlobServiceClient.fromConnectionString = originalBlob;
  }
}, "paylynx", "test"));

test("older invoices use their own location's branding profile for receipts", () => fixture(async ({ request, rows, processorCalls }) => {
  rows("appsettings").set("shop-a|business.profile", { partitionKey: "shop-a", rowKey: "business.profile",
    valueJson: JSON.stringify({ companyName: "Location A", companyPhone: "512-555-0100" }) });
  rows("appsettings").set("shop-b|business.profile", { partitionKey: "shop-b", rowKey: "business.profile",
    valueJson: JSON.stringify({ companyName: "Location B", companyPhone: "999-555-9999" }) });
  await confirmPaylynxCharge(request, processorCalls);
  const saved = [...rows("emailmessages").values()][0];
  assert.match(saved.html, /Location A/);
  assert.match(saved.html, /512-555-0100/);
  assert.doesNotMatch(saved.html, /Location B|999-555-9999/);
}, "paylynx"));

test("PayLynx requires surcharge review and shows declines and pending approvals to staff", () => fixture(async ({ request, rows, processorCalls, setSurcharge, addSharedInvoice }) => {
  addSharedInvoice({ stage: "sent", paidAmount: 0 });
  setSurcharge({ card: { type: "percent", value: 3 } });
  assert.equal((await request()).body.code, "surcharge_review");
  assert.equal(processorCalls.length, 0);
  setSurcharge({});

  const first = request();
  await new Promise(resolve => setImmediate(resolve));
  processorCalls[0].respond({ status: "Declined", status_code: "D" });
  assert.equal((await first).status, 400);
  const retry = request();
  await new Promise(resolve => setImmediate(resolve));
  processorCalls[1].respond({ status: "Approved", status_code: "A", reference_number: 83002, auth_amount: 126 });
  assert.equal((await retry).status, 409);
  assert.equal((await request()).status, 409);
  assert.equal(processorCalls.length, 2);
  assert.equal(rows("paymentledger").size, 0);
  const [{ document }] = await listDocuments("shop-a");
  assert.equal(document.stage, "sent");
  assert.equal(document.paidAmount, 0);
  assert.equal(document.timeline.length, 2);
  assert.ok(document.timeline.some(event => event.kind === "payment-error" && event.actorType === "customer" && /card was declined/i.test(event.message)));
  assert.ok(document.timeline.some(event => event.kind === "payment-pending" && /before retrying/i.test(event.message)));
  assert.doesNotMatch(JSON.stringify(document.timeline), /nonce-synthetic|4111111111111111/);
}, "paylynx"));

test("PayLynx adds the reviewed surcharge and the invoice, receipt and partial refunds retain both amounts", () => fixture(async ({
  request, reverse, rows, invoice, processorCalls, setSurcharge, setGatewayTransaction, configureGateway
}) => {
  invoice.amount = "100.00";
  invoice.invoiceDataJson = JSON.stringify({ total: 100, lineItems: [] });
  setSurcharge({ card: { type: "percent", value: 3 } });
  assert.equal((await configureGateway("live")).status, 200);
  assert.equal((await request({}, "GET")).body.surchargeBasisPoints, 300);
  const payment = { amount: "100.00", surchargeApproval: { basisPoints: 300, feeCents: 300, mode: "live", binType: "C" } };
  assert.equal((await request({ ...payment, surchargeApproval: { ...payment.surchargeApproval, feeCents: 301 } })).body.code, "surcharge_review");
  assert.equal((await request({ ...payment, surchargeApproval: { ...payment.surchargeApproval, binType: "D" } })).body.code, "surcharge_review");
  assert.equal(processorCalls.length, 0);
  setGatewayTransaction(83001, "charge", 103, 3, "settled");
  const charge = request(payment);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(processorCalls[0].payload.amount, 100);
  assert.equal(processorCalls[0].payload.amount_details, undefined);
  processorCalls[0].respond({ status: "Approved", status_code: "A", reference_number: 83001, auth_amount: 103 });
  const result = await charge;
  assert.equal(result.status, 200);
  assert.equal(result.body.paidAmount, 100);
  assert.equal(result.body.chargedAmount, 103);
  assert.equal(result.body.surchargeAmount, 3);
  const [ledger] = rows("paymentledger").values();
  assert.equal(ledger.amount, 100);
  assert.equal(ledger.surchargeAmount, 3);
  assert.equal(ledger.chargedAmount, 103);
  const [receipt] = rows("emailmessages").values();
  assert.match(receipt.html, /Credit card surcharge[\s\S]*\$3\.00/);
  assert.match(receipt.html, /Total charged[\s\S]*\$103\.00/);
  const preview = await reverse({}, true, "GET");
  assert.equal(preview.body.originalSurcharge, 3);
  for (const [index, [amount, alreadyReversed, gross, fee, remaining]] of [
    ["33.33", 0, 34.33, 1, 66.67],
    ["66.67", 33.33, 68.67, 2, 0]
  ].entries()) {
    const reference = 93001 + index;
    setGatewayTransaction(reference, "credit", gross, 0, "settled");
    const pending = reverse({ amount, alreadyReversed });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(processorCalls[index + 1].payload, { reference_number: 83001, amount: gross });
    processorCalls[index + 1].respond({ status: "Approved", status_code: "A", reference_number: reference });
    const refunded = await pending;
    assert.equal(refunded.body.paidAmount, remaining);
    assert.equal(refunded.body.gatewayAmount, gross);
    assert.equal(refunded.body.reversal.surchargeRefunded, fee);
  }
}, "paylynx", "live"));

test("PayLynx voids the full card charge and restores only the invoice principal", () => fixture(async ({
  request, reverse, processorCalls, setSurcharge, setGatewayTransaction
}) => {
  setSurcharge({ card: { type: "percent", value: 3 } });
  setGatewayTransaction(83001, "charge", 128.75, 3.75);
  const payment = request({ surchargeApproval: { basisPoints: 300, feeCents: 375, mode: "live", binType: "C" } });
  await new Promise(resolve => setImmediate(resolve));
  processorCalls[0].respond({ status: "Approved", status_code: "A", reference_number: 83001, auth_amount: 128.75 });
  assert.equal((await payment).body.paidAmount, 125);
  const preview = await reverse({}, true, "GET");
  assert.equal(preview.body.operation, "void");
  assert.equal(preview.body.originalSurcharge, 3.75);
  const pending = reverse();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(processorCalls[1].payload, { reference_number: 83001 });
  processorCalls[1].respond({ status: "Approved", status_code: "A" });
  const result = await pending;
  assert.equal(result.body.paidAmount, 0);
  assert.equal(result.body.gatewayAmount, 128.75);
  assert.equal(result.body.reversal.amount, 125);
  assert.equal(result.body.reversal.surchargeRefunded, 3.75);
}, "paylynx", "live"));

for (const observedFee of [0, 3.75]) {
  test(`PayLynx handles a zero-fee quote with a recorded surcharge of ${observedFee}`, () => fixture(async ({
    request, rows, processorCalls, setSurcharge, setGatewayTransaction
  }) => {
    setSurcharge({ card: { type: "percent", value: 3 } });
    setGatewayTransaction(83001, "charge", 125 + observedFee, observedFee);
    const input = { surchargeApproval: { basisPoints: 300, feeCents: 0, mode: "live", binType: "D" } };
    const payment = request(input);
    await new Promise(resolve => setImmediate(resolve));
    processorCalls[0].respond({ status: "Approved", status_code: "A", reference_number: 83001, auth_amount: 125 + observedFee });
    const result = await payment;
    assert.equal(result.status, observedFee ? 409 : 200);
    assert.equal(rows("paymentledger").size, observedFee ? 0 : 1);
    if (observedFee) {
      assert.equal((await request(input)).body.code, "payment_pending");
      assert.equal(processorCalls.length, 1);
      assert.ok([...rows("invoicepaymentattempts").values()].some(row => row.gatewayTransactionId === "83001"));
    }
  }, "paylynx", "live"));
}

test("staff timelines use the actual quote decision timestamp and attach it only to the linked customer invoice", () => fixture(async ({ rows, invoice, addSharedInvoice }) => {
  const decidedAt = "2026-12-08T19:00:00.000Z";
  const store = (table, id, data) => rows(table).set(`shop-a|${id}`, {
    partitionKey: "shop-a", rowKey: id, ...data
  });
  const quote = { documentType: "quote", id: "quote-a", stage: "sent", customerId: "customer-a", invoiceNumber: "QTE-A",
    timeline: [{ id: "polling-quote", actorType: "customer", message: "Customer accepted quote from public link." }] };
  store("servicedocuments", quote.id, { documentJson: JSON.stringify(quote) });
  store("quoteresponses", quote.id, { stage: "accepted", decidedAt, updatedAt: "2026-12-08T19:05:00.000Z" });
  addSharedInvoice({ sourceQuoteId: quote.id, customerId: quote.customerId });
  store("servicedocuments", "other-invoice", { documentJson: JSON.stringify({
    ...quote, id: "other-invoice", documentType: "invoice", customerId: "another-customer",
    sourceQuoteId: quote.id, timeline: []
  }) });
  const documents = new Map((await listDocuments("shop-a")).map(row => [row.id, row.document]));
  for (const id of [quote.id, invoice.rowKey]) {
    const timeline = documents.get(id).timeline;
    assert.equal(timeline.length, 1);
    assert.equal(timeline[0].createdAt, decidedAt);
    assert.equal(timeline[0].kind, "quote-accepted");
    assert.equal(timeline[0].message, "Customer accepted quote QTE-A.");
  }
  assert.equal(documents.get("other-invoice").timeline.length, 0);
}));

test("late SMS failures are visible only to staff for messages linked to the document and customer", () => fixture(async ({ rows, invoice, addSharedInvoice }) => {
  const { randomUUID } = require("node:crypto");
  const owned = randomUUID();
  const unrelated = randomUUID();
  const otherCustomer = randomUUID();
  addSharedInvoice({ customerId: invoice.customerId, timeline: [{ deliveries: [owned, otherCustomer]
    .map(smsId => ({ channel: "sms", smsId })) }] });
  for (const id of [owned, unrelated, otherCustomer]) {
    rows("smsmessages").set(`shop-a|${id}`, {
      partitionKey: "shop-a", rowKey: id, deliveryStatus: "failed", direction: "outbound",
      customerId: id === otherCustomer ? "other-customer" : invoice.customerId,
      providerErrorMessage: "Recipient unavailable", message: "private message body"
    });
  }
  const read = async staff => {
    const context = { log: { error() {} } };
    await require("../service-documents")(context, {
      method: "GET", query: { timelineDocumentId: invoice.rowKey },
      headers: { host: "localhost:4200", "x-tenant-id": "shop-a", ...(staff ? { "x-dev-user-email": "staff@example.test" } : {}) }
    });
    return context.res;
  };
  assert.equal((await read(false)).status, 401);
  assert.deepEqual((await read(true)).body, { failedTexts: [{ id: owned, reason: "Recipient unavailable" }] });
}));

test("PayLynx sandbox checkout is scoped to its configured development tenant", () => fixture(async ({ request, processorCalls }) => {
  process.env.PAYLYNX_SANDBOX_TENANT_ID = "shop-b";
  assert.equal((await request({}, "GET")).status, 503);
  process.env.PAYLYNX_SANDBOX_TENANT_ID = "shop-a";
  process.env.WEBSITE_SITE_NAME = "hosted-fixture";
  assert.equal((await request()).status, 503);
  assert.equal(processorCalls.length, 0);
}, "paylynx"));

test("an indeterminate processor response leaves the balance pending without another charge", () => fixture(async ({ request, rows, processorCalls }) => {
  const first = request();
  await new Promise(resolve => setImmediate(resolve));
  processorCalls[0].respond("4", "83002");
  assert.equal((await first).status, 409);
  assert.equal((await request()).status, 409);
  assert.equal(processorCalls.length, 1);
  assert.equal(rows("paymentledger").size, 0);
  assert.equal(rows("servicejobs").size, 0);
}));

async function confirmPaylynxCharge(request, calls, reference = 83001) {
  const pending = request();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.at(-1).operation, "charge");
  calls.at(-1).respond({ status: "Approved", status_code: "A", reference_number: reference, auth_amount: 125 });
  const response = await pending;
  assert.equal(response.status, 200);
  return response;
}

test("a full PayLynx void reopens the public and staff invoice and allows repayment", () => fixture(async ({
  request, reverse, snapshot, rows, processorCalls, addSharedInvoice, invoice
}) => {
  const { managePortal, openPortal, publicSummary } = require("../_shared/customer-portal");
  await confirmPaylynxCharge(request, processorCalls);
  addSharedInvoice({ customerId: invoice.customerId });
  const access = await managePortal("shop-a", invoice.rowKey, "issue");
  const token = access.path.split("#")[1];
  assert.equal((await reverse({}, false)).status, 401);
  assert.equal((await reverse({ originalTransactionId: "83002" })).status, 404);
  assert.match((await reverse({ amount: "20.00" })).body.error, /only void the full charge/);
  assert.equal(processorCalls.length, 1);

  const denied = reverse();
  await new Promise(resolve => setImmediate(resolve));
  processorCalls[1].respond({ status: "Error" }, 403);
  assert.match((await denied).body.error, /Void permission/);
  assert.equal((await snapshot()).paidAmount, 125);

  const voiding = reverse();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(processorCalls[2].operation, "void");
  assert.deepEqual(processorCalls[2].payload, { reference_number: 83001 });
  assert.equal((await reverse()).status, 409);
  assert.equal((await request()).status, 409);
  processorCalls[2].respond({ status: "Approved", status_code: "A" });
  const completed = await voiding;
  assert.equal(completed.body.operation, "void");
  assert.equal(completed.body.paidAmount, 0);
  assert.deepEqual((await reverse()).body, completed.body);
  const publicInvoice = await snapshot();
  assert.equal(publicInvoice.paidAt, "");
  assert.equal(publicInvoice.paidAmount, 0);
  assert.equal(publicInvoice.amount, "125");
  const [{ document }] = await listDocuments("shop-a");
  assert.equal(document.stage, "sent");
  assert.equal(document.paidAmount, 0);
  assert.equal(document.refundTransactions[0].operation, "void");
  assert.match(document.timeline[0].message, /voided/);
  const portal = await publicSummary("shop-a", await openPortal("shop-a", token));
  assert.deepEqual(portal.payments.map(entry => [entry.kind, entry.amount]), [["Payment", 125], ["Void", 125]]);

  await confirmPaylynxCharge(request, processorCalls, 83002);
  assert.equal(rows("servicejobs").size, 1);
  assert.equal(rows("paymentledger").size, 2);
  assert.equal((await reverse()).body.paidAmount, 125);
  assert.equal(processorCalls.length, 4);
}, "paylynx"));

test("settled PayLynx charges support scoped partial refunds and stop on indeterminate results", () => fixture(async ({
  request, reverse, snapshot, processorCalls, setChargeStatus
}) => {
  await confirmPaylynxCharge(request, processorCalls);
  setChargeStatus("settled");
  const refunding = reverse({ amount: "10.00" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(processorCalls[1].operation, "refund");
  assert.deepEqual(processorCalls[1].payload, { reference_number: 83001, amount: 10 });
  processorCalls[1].respond({ status: "Approved", status_code: "A", reference_number: 93001 });
  const refunded = await refunding;
  assert.equal(refunded.body.operation, "refund");
  assert.equal(refunded.body.refundTransactionId, "93001");
  assert.equal(refunded.body.paidAmount, 115);
  assert.equal((await snapshot()).amount, "10");
  assert.equal((await reverse({ amount: "10.00" })).body.refundTransactionId, "93001");
  assert.equal((await reverse({ amount: "116.00", alreadyReversed: 10 })).status, 409);

  const pending = reverse({ amount: "10.00", alreadyReversed: 10 });
  await new Promise(resolve => setImmediate(resolve));
  processorCalls[2].respond({ status: "Error" }, 502);
  assert.equal((await pending).status, 409);
  assert.equal((await reverse({ amount: "20.00", alreadyReversed: 10 })).status, 409);
  assert.equal((await request({ amount: "10.00" })).status, 409);
  assert.equal((await snapshot()).paidAmount, 115);
  assert.equal(processorCalls.length, 3);
}, "paylynx"));

test("a valid published legacy link checks out with the current PayLynx default", () => fixture(async ({
  request, snapshot, invoice, processorCalls
}) => {
  invoice.snapshotPaymentProvider = "authorize-net";
  invoice.paymentUrl = "https://pay.pathflow.com/authorize-net/checkout";
  assert.equal((await snapshot()).paymentProvider, "paylynx");
  assert.equal((await request({}, "GET")).body.tokenizationKey, "pk_syntheticPublic");
  await confirmPaylynxCharge(request, processorCalls);
}, "paylynx"));

test("staff can charge a saved invoice securely before sharing a checkout link", () => fixture(async ({
  request, invoice, rows, addSharedInvoice, processorCalls
}) => {
  rows("invoiceresponses").clear();
  addSharedInvoice({ stage: "draft", paidAmount: 0 });
  const options = { staffCharge: true, publicToken: undefined };
  assert.equal((await request(options, "GET")).status, 401);
  const checkout = await request(options, "GET", true);
  assert.equal(checkout.body.amount, 125);
  assert.equal(checkout.body.tokenizationKey, "pk_syntheticPublic");
  assert.equal(rows("invoiceresponses").size, 0);
  assert.equal((await request({ ...options, cardNumber: "4111111111111111" }, "POST", true)).status, 400);

  const failed = request(options, "POST", true);
  await new Promise(resolve => setImmediate(resolve));
  processorCalls[0].respond({ status: "Declined", status_code: "D", cvv2_result_code: "N" });
  assert.equal((await failed).body.code, "security_code");
  const pending = request(options, "POST", true);
  await new Promise(resolve => setImmediate(resolve));
  processorCalls[1].respond({ status: "Approved", status_code: "A", reference_number: 83001, auth_amount: 125 });
  assert.equal((await pending).body.paidAmount, 125);
  const saved = rows("invoiceresponses").get(`${invoice.partitionKey}|${invoice.rowKey}`);
  assert.equal(saved.paymentRecordedBy, "staff@example.test");
  assert.equal(saved.publicToken, undefined);
  assert.equal((await request({}, "GET")).status, 404);
}, "paylynx"));

test("a settled return retains the selected fee and credits the net refund without reopening the invoice", () => fixture(async ({
  request, reverse, snapshot, processorCalls, addSharedInvoice, setChargeStatus, invoice
}) => {
  const { managePortal, openPortal, publicSummary } = require("../_shared/customer-portal");
  await confirmPaylynxCharge(request, processorCalls);
  addSharedInvoice({ customerId: invoice.customerId });
  const access = await managePortal("shop-a", invoice.rowKey, "issue");
  assert.equal((await reverse({}, false, "GET")).status, 401);
  setChargeStatus("settled");
  const preview = await reverse({}, true, "GET");
  assert.equal(preview.body.operation, "refund");
  assert.equal(preview.body.refundableAmount, 125);
  assert.equal((await reverse({ amount: "125.00", creditInvoice: true, retainedFee: 3, reason: "Return" })).status, 409);
  assert.equal((await reverse({ amount: "122.00", creditInvoice: true, retainedFee: 3 })).status, 400);
  const body = { amount: "122.00", creditInvoice: true, retainedFee: 3, reason: "Returned parts", expectedOperation: "refund" };
  const pending = reverse(body);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(processorCalls[1].payload, { reference_number: 83001, amount: 122 });
  processorCalls[1].respond({ status: "Approved", status_code: "A", reference_number: 93001 });
  const result = await pending;
  assert.equal(result.body.returnCreditAmount, 122);
  assert.equal((await reverse(body)).body.refundTransactionId, "93001");
  assert.equal(processorCalls.length, 2);
  assert.equal((await snapshot()).amount, "0");
  const [{ document }] = await listDocuments("shop-a");
  assert.equal(document.stage, "accepted");
  assert.equal(document.total, 3);
  assert.equal(document.paidAmount, 3);
  assert.equal(document.refundTransactions[0].retainedFee, 3);
  const portal = await publicSummary("shop-a", await openPortal("shop-a", access.path.split("#")[1]));
  assert.equal(portal.invoice.balance, 0);
  assert.deepEqual(portal.payments.map(entry => [entry.kind, entry.amount]), [["Payment", 125], ["Refund", 122]]);
  assert.equal(portal.payments[1].retainedFee, 3);
  assert.equal(portal.payments[1].invoiceCredit, 122);
  assert.doesNotMatch(JSON.stringify(portal), /Returned parts/);
}, "paylynx"));

for (const mode of ['test', 'live']) {
  test(`hosted PayLynx ${mode} mode charges and reverses using its original merchant mode`, () => fixture(async ({ request, rows, processorCalls, reverse, setChargeStatus }) => {
    const config = await request({}, 'GET');
    assert.equal(config.status, 200);
    assert.equal(config.body.mode, mode);
    assert.equal(config.body.sourceKey, undefined);
    const confirmed = await confirmPaylynxCharge(request, processorCalls);
    assert.equal(confirmed.body.mode, mode);
    assert.equal([...rows('paymentledger').values()][0].mode, mode);
    rows('appsettings').get('shop-a|billing.paymentProviders').valueJson = JSON.stringify({
      providers: [{ key: 'paylynx', connected: true, mode: mode === 'live' ? 'test' : 'live' }]
    });
    if (mode === 'live') setChargeStatus('settled');
    const input = mode === 'live'
      ? { amount: '24.00', alreadyReversed: 0, retainedFee: 1, creditInvoice: true, reason: 'Returned part' }
      : {};
    const pending = reverse(input);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(processorCalls[1].operation, mode === 'live' ? 'refund' : 'void');
    processorCalls[1].respond({ status: 'Approved', status_code: 'A', reference_number: 83002 });
    const response = await pending;
    assert.equal(response.status, 200);
    assert.equal(response.body.mode, mode);
    assert.equal(response.body.paidAmount, mode === 'live' ? 101 : 0);
    const saved = rows('invoiceresponses').get('shop-a|invoice-a');
    assert.equal(saved.amount, mode === 'live' ? '0.00' : '125.00');
    if (mode === 'live') assert.equal(JSON.parse(saved.reversalHistoryJson)[0].retainedFee, 1);
  }, 'paylynx', mode));
}

test('hosted gateway connection requires admin access and matching location credentials', () => fixture(async ({ configureGateway, rows }) => {
  const connected = await configureGateway('live');
  assert.equal(connected.status, 200);
  assert.doesNotMatch(JSON.stringify(connected.body), /synthetic-private/);
  assert.equal((await configureGateway('test')).status, 400);
  rows('useraccess').get('v1|staff@example.test').rolesJson = '["authenticated"]';
  assert.equal((await configureGateway('live')).status, 403);
  const { gatewayConfig } = require('../_shared/paylynx');
  assert.equal(gatewayConfig('another-location', 'live'), null);
}, 'paylynx', 'live'));

test('offline invoice payments preserve an unspecified processor mode', () => fixture(async ({ rows }) => {
  await invoiceResponse.recordInvoicePayment('shop-a', {
    invoiceId: 'invoice-a', paymentProvider: 'cash', paymentTransactionId: 'offline-receipt',
    paymentAmount: 125, paidAmount: 125, paymentKind: 'initial', invoiceNumber: 'INV-A'
  });
  assert.equal([...rows('paymentledger').values()][0].mode, '');
}));

test('POS cash uses the saved draft balance, retains tender type, and records once', () => fixture(async ({
  addSharedInvoice, rows, processorCalls
}) => {
  const headers = { host: 'localhost:4200', 'x-dev-user-email': 'staff@example.test', 'x-tenant-id': 'shop-a' };
  const pay = async (patch = {}) => {
    const context = { log: { error() {} } };
    await invoiceResponse(context, { method: 'POST', headers, body: {
      op: 'record-manual-payment', action: 'pay', invoiceId: 'invoice-a', paymentMethod: 'cash', paymentAmount: 125,
      customerId: 'wrong-customer', ...patch
    } });
    return context.res;
  };
  assert.equal((await pay()).status, 409, 'a published link alone is not a saved POS invoice');
  addSharedInvoice({ stage: 'canceled', customerId: 'customer-a', paidAmount: 0 });
  assert.equal((await pay()).status, 409);
  addSharedInvoice({ stage: 'draft', customerId: 'customer-a', paidAmount: 0 });
  assert.equal((await pay({ paymentMethod: 'card' })).status, 400);
  assert.equal((await pay({ paymentAmount: 124 })).status, 409);
  assert.equal((await pay({ paymentAmount: 150 })).status, 409);
  assert.equal((await pay()).status, 200);
  assert.equal((await pay()).status, 200);
  assert.equal((await pay({ paymentMethod: 'check' })).status, 409, 'a different tender is not a replay');
  assert.equal(rows('paymentledger').size, 1);
  const [payment] = rows('paymentledger').values();
  assert.equal(payment.paymentMethod, 'cash');
  assert.equal(payment.amount, 125);
  assert.equal(payment.recordedBy, 'staff@example.test');
  const saved = rows('invoiceresponses').get('shop-a|invoice-a');
  assert.equal(saved.paidAmount, 125);
  assert.equal(saved.customerId, 'customer-a');
  assert.equal(rows('servicejobs').size, 1);
  assert.equal(processorCalls.length, 0);
  const [{ document }] = await listDocuments('shop-a');
  assert.equal(document.stage, 'accepted');
  assert.ok(document.timeline.some(entry => entry.message === '$125.00 cash payment received.'));
}, 'paylynx'));


test("staff terminal payments reconcile once after the reader outlives the HTTP request", () => fixture(async ({
  request, rows, processorCalls, hook, gatewayTransactions, addSharedInvoice, setSurcharge, reverse
}) => {
  addSharedInvoice({ paidAmount: 0, stage: "draft" });
  setSurcharge({ card: { type: "percent", value: 3 } });
  const input = { staffCharge: true, channel: "terminal", publicToken: undefined, source: undefined };
  assert.equal((await request({ channel: "terminal" })).status, 403);
  assert.equal((await request({ staffCharge: "true" }, "GET", true)).body.terminalName, "Shop card reader");
  const submission = request(input, "POST", true);
  await new Promise(resolve => setImmediate(resolve));
  if (!processorCalls.length) assert.fail(JSON.stringify(await submission));
  const { operation, payload, respond } = processorCalls[0];
  assert.equal(operation, "terminal-charge");
  assert.equal(payload.amount, 125);
  assert.equal(payload.terminal_id, "reader-3381");
  assert.equal(Object.hasOwn(payload, "source"), false);
  respond({ status: "Approved", status_code: "A", reference_number: 85201 });
  assert.equal((await submission).body.code, "payment_pending");
  assert.equal((await request(input, "POST", true)).body.code, "payment_pending");
  assert.equal(processorCalls.length, 1);

  gatewayTransactions.set(85201, {
    id: 85201, transaction_details: { type: "charge", terminal_id: "reader-3381", ...payload.transaction_details },
    amount_details: { amount: 128.75, surcharge: 0 }, status_details: { status: "captured" }
  });
  assert.equal((await hook(85201, "succeeded", false)).status, 401);
  assert.equal(rows("paymentledger").size, 0);
  assert.equal((await hook(85201)).status, 204);
  assert.equal((await hook(85201)).status, 204);
  assert.equal(rows("paymentledger").size, 1);
  const [ledger] = rows("paymentledger").values();
  assert.equal(ledger.amount, 125);
  assert.equal(ledger.surchargeAmount, 3.75);
  assert.equal(ledger.terminalId, "reader-3381");
  assert.equal((await reverse({ originalTransactionId: "85201" }, true, "GET")).body.originalSurcharge, 3.75);
  assert.equal((await request({ staffCharge: "true" }, "GET", true)).body.amount, 0);
}, "paylynx", "live"));

test("walk-in terminal payments match contacts, deduplicate and leave conflicts for review", () => fixture(async ({
  rows, put, hook, terminalReview, gatewayTransactions, tenant
}) => {
  const transaction = (id, email, phone, terminalId = "reader-3381") => ({
    id, transaction_details: { type: "charge", terminal_id: terminalId },
    amount_details: { amount: 20 }, status_details: { status: "settled" },
    customer: { email }, billing_info: { first_name: "Pat", last_name: "Fixture", phone }
  });
  put("customers", { partitionKey: tenant, rowKey: "existing", email: "existing@example.test" });
  gatewayTransactions.set(90201, transaction(90201, "EXISTING@example.test", ""));
  gatewayTransactions.set(90202, transaction(90202, "walkin@example.test", "830-555-0100"));
  gatewayTransactions.get(90202).billing_info.first_name = "";
  gatewayTransactions.get(90202).billing_info.last_name = "";
  gatewayTransactions.get(90202).customer.identifier = "Pat Fixture";
  gatewayTransactions.set(90203, transaction(90203, "walkin@example.test", "+18305550100"));
  gatewayTransactions.set(90204, transaction(90204, "existing@example.test", "+18305550100"));
  gatewayTransactions.set(90205, transaction(90205, "", ""));
  gatewayTransactions.set(90206, transaction(90206, "another@example.test", "", "reader-elsewhere"));
  gatewayTransactions.set(90207, transaction(90207, "name-missing@example.test", ""));
  gatewayTransactions.get(90207).billing_info = {};
  assert.equal((await hook(90201)).status, 204);
  assert.equal((await hook(90202)).status, 204);
  assert.equal((await hook(90202)).status, 204);
  assert.equal((await hook(90203)).status, 204);
  assert.equal((await hook(90204)).status, 204);
  assert.equal((await hook(90205)).status, 204);
  assert.equal((await hook(90206)).status, 204);
  assert.equal((await hook(90207)).status, 204);
  assert.equal(rows("customers").size, 3);
  assert.ok([...rows("customers").values()].some(customer => customer.name === "Pat Fixture"));
  assert.ok([...rows("customers").values()].some(customer => customer.name === "name-missing@example.test"));
  assert.equal(rows("paylynxterminalpayments").size, 6);
  assert.equal(rows("paymentledger").size, 0);
  assert.equal(rows("paylynxterminalpayments").get(`${tenant}|live-90201`).customerId, "existing");
  assert.equal((await terminalReview(null, false)).status, 401);
  assert.deepEqual((await terminalReview()).body.items.map(item => item.reference).sort(), ["90204", "90205"]);
  assert.equal((await terminalReview({ id: "live-90205", customerId: "existing" })).status, 200);
  assert.equal((await terminalReview()).body.items.length, 1);
}, "paylynx", "live"));
