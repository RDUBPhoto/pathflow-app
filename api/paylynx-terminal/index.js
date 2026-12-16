const { createHmac, timingSafeEqual, randomUUID } = require("node:crypto");
const { gatewayConfig, readTransaction } = require("../_shared/paylynx");
const { TableClient } = require("../_shared/table-client");
const { resolveTenantId, sanitizeTenantId } = require("../_shared/tenant");
const { resolveStaff } = require("../_shared/staff-access");
const { acquireInvoicePaymentLock } = require("../_shared/invoice-payment-lock");
const { getEntityIfExists } = require("../invoice-response");
const { reconcileTerminalInvoice } = require("../payment-charge");

const PAYMENTS = "paylynxterminalpayments";

function respond(context, status, body) {
  context.res = { status, headers: { "cache-control": "no-store" }, ...(body ? { body } : {}) };
}

async function table(name) {
  const client = TableClient.fromConnectionString(process.env.STORAGE_CONNECTION_STRING || "sql-backend", name);
  await client.createTable().catch(() => {});
  return client;
}

function validSignature(req, secret) {
  const signature = req.headers?.["x-signature"];
  const raw = req.rawBody;
  if (!secret || !/^[a-f0-9]{64}$/i.test(signature || "") ||
      !(typeof raw === "string" || Buffer.isBuffer(raw))) return false;
  const expected = createHmac("sha256", secret).update(raw).digest();
  return timingSafeEqual(expected, Buffer.from(signature, "hex"));
}

function emailValue(value) {
  const email = typeof value === "string" ? value.trim().toLowerCase() : "";
  return /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(email) && email.length <= 254 ? email : "";
}

function phoneValue(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!/^\+?[\d(). -]+$/.test(raw)) return "";
  const digits = raw.replace(/\D/g, "");
  if (digits.length === 10 && !raw.startsWith("+")) return `+1${digits}`;
  if ((digits.length === 11 && digits.startsWith("1")) ||
      (raw.startsWith("+") && digits.length >= 8 && digits.length <= 15)) return `+${digits}`;
  return "";
}

function nameValue(value) {
  return typeof value === "string" ? value.replace(/[\p{Cc}\p{Cf}]/gu, "").trim().slice(0, 100) : "";
}

function customerLabel(value) {
  return /\p{L}/u.test(value) && !/^(customer|valued customer|cardholder|guest|unknown|walk.in|n\/a)$/i.test(value) ? value : "";
}

async function ingestWalkIn(tenantId, mode, transaction) {
  const payments = await table(PAYMENTS);
  const rowKey = `${mode}-${transaction.id}`;
  if (await getEntityIfExists(payments, tenantId, rowKey)) return;
  const release = await acquireInvoicePaymentLock(payments, tenantId, "customer-matching");
  if (!release) throw new Error("A terminal customer match is in progress.");
  try {
    if (await getEntityIfExists(payments, tenantId, rowKey)) return;
    const amount = transaction.amount_details?.amount;
    if (typeof amount !== "number" || amount <= 0) throw new Error("Invalid terminal payment amount.");
    const customers = await table("customers");
    const filter = `PartitionKey eq '${tenantId}'`;
    const email = emailValue(transaction.customer?.email);
    const phone = phoneValue(transaction.billing_info?.phone);
    const firstName = nameValue(transaction.billing_info?.first_name);
    const lastName = nameValue(transaction.billing_info?.last_name);
    const billingName = customerLabel([firstName, lastName].filter(Boolean).join(" "));
    const name = billingName || customerLabel(nameValue(transaction.customer?.identifier));
    const providerId = transaction.customer?.customer_id;
    const gatewayCustomerId = Number.isSafeInteger(providerId) && providerId > 0 ? String(providerId) : "";
    const matches = new Set();
    if (gatewayCustomerId) {
      for await (const payment of payments.listEntities({ queryOptions: {
        filter: `${filter} and mode eq '${mode}' and gatewayCustomerId eq '${gatewayCustomerId}'`
      } })) {
        if (!payment.customerId || payment.mode !== mode || payment.gatewayCustomerId !== gatewayCustomerId) continue;
        if (await getEntityIfExists(customers, tenantId, payment.customerId)) matches.add(payment.customerId);
      }
    }
    if (email || phone) {
      for await (const customer of customers.listEntities({ queryOptions: { filter } })) {
        if ((email && [customer.email, customer.secondaryEmail].some(value => emailValue(value) === email)) ||
            (phone && [customer.phone, customer.mobile].some(value => phoneValue(value) === phone))) {
          matches.add(customer.rowKey);
        }
        if (matches.size > 1) break;
      }
    }

    let customerId = matches.size === 1 ? [...matches][0] : "";
    if (!matches.size && (email || phone)) {
      customerId = randomUUID();
      const now = new Date().toISOString();
      await customers.createEntity({ partitionKey: tenantId, rowKey: customerId,
        name: name || email || phone, firstName: billingName ? firstName : "", lastName: billingName ? lastName : "",
        email, phone, createdAt: now, updatedAt: now, creator: "PayLynx terminal" });
    }
    const date = Date.parse(transaction.created_at);
    await payments.createEntity({ partitionKey: tenantId, rowKey, mode,
      reference: String(transaction.id), amount, surcharge: Number(transaction.amount_details.surcharge || 0),
      paidAt: Number.isFinite(date) ? new Date(date).toISOString() : new Date().toISOString(),
      gatewayCustomerId, customerId, name, email, phone, state: customerId ? "linked" : "review" });
  } finally {
    await release();
  }
}

async function webhook(context, req) {
  const { tenantId, mode } = req.params || {};
  const config = tenantId === sanitizeTenantId(tenantId) ? gatewayConfig(tenantId, mode) : null;
  if (!validSignature(req, config?.terminal?.webhookSecret)) return respond(context, 401);
  const event = JSON.parse(req.rawBody);
  if (event?.event !== "transaction" || event.subType !== "charge" ||
      !["succeeded", "declined"].includes(event.type)) return respond(context, 204);
  const reference = event.data?.reference_number;
  if (!Number.isSafeInteger(reference) || reference <= 0) return respond(context, 400);
  const transaction = await readTransaction(config, reference);
  if (!transaction) return respond(context, 503);
  const details = transaction.transaction_details;
  if (details?.type !== "charge" || details.terminal_id !== config.terminal.id) return respond(context, 204);
  const status = transaction.status_details?.status;
  if (["captured", "settled", "declined"].includes(status)) {
    const invoicePayment = await reconcileTerminalInvoice(context, tenantId, mode, transaction);
    if (!invoicePayment && status !== "declined") await ingestWalkIn(tenantId, mode, transaction);
  } else if (event.type === "succeeded" && !["voided", "returned", "cancelled"].includes(status)) {
    return respond(context, 503);
  }
  return respond(context, 204);
}

async function review(context, req) {
  const tenantId = resolveTenantId(req, req.body);
  const staff = await resolveStaff(req, await table("useraccess"), tenantId);
  if (!staff.authorized) return respond(context, staff.actor ? 403 : 401);
  const configured = ["live", "test"].some(mode => gatewayConfig(tenantId, mode)?.terminal);
  if (!configured) return respond(context, 200, { items: [] });
  const payments = await table(PAYMENTS);
  if (req.method === "GET") {
    const items = [];
    for await (const row of payments.listEntities({ queryOptions: {
      filter: `PartitionKey eq '${tenantId}' and state eq 'review'`
    } })) {
      if (row.state !== "review") continue;
      const { rowKey: id, mode, reference, paidAt, amount, name, email, phone } = row;
      items.push({ id, mode, reference, paidAt, amount, name, email, phone });
    }
    return respond(context, 200, { items: items.sort((a, b) => b.paidAt.localeCompare(a.paidAt)).slice(0, 50) });
  }

  const { id, customerId } = req.body || {};
  if (typeof id !== "string" || !/^(live|test)-\d+$/.test(id) ||
      typeof customerId !== "string" || !/^[\w.:-]{1,160}$/.test(customerId)) return respond(context, 400);
  const release = await acquireInvoicePaymentLock(payments, tenantId, "customer-matching");
  if (!release) return respond(context, 409);
  try {
    const payment = await getEntityIfExists(payments, tenantId, id);
    const customer = await getEntityIfExists(await table("customers"), tenantId, customerId);
    if (!payment || !customer) return respond(context, 404);
    if (payment.customerId && payment.customerId !== customerId) return respond(context, 409);
    await payments.upsertEntity({ partitionKey: tenantId, rowKey: id, customerId,
      state: "linked", linkedBy: staff.actor.email }, "Merge");
    return respond(context, 200, { ok: true });
  } finally {
    await release();
  }
}

module.exports = async function (context, req) {
  try {
    if (req.method === "POST") return await webhook(context, req);
    return await review(context, req);
  } catch {
    context.log.warn("PayLynx terminal payment could not be processed.");
    return respond(context, 503);
  }
};
