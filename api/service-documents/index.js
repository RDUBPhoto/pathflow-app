const { randomUUID } = require("crypto");
const { TableClient, isSqlBackendEnabled } = require("../_shared/table-client");
const { resolveTenantId } = require("../_shared/tenant");
const { resolveStaff } = require("../_shared/staff-access");
const { sanitizeAmount, isPartsThenLabor, hasBilledLabor } = require("../_shared/invoice-balances");

const TABLE = "servicedocuments";
const RESET_KEY = "business.dataResetVersion";

async function dataResetVersion(tenantId) {
  try {
    const row = await (await table("appsettings")).getEntity(tenantId, RESET_KEY);
    return String(JSON.parse(row.valueJson || '""') || "");
  } catch (error) {
    if (error.statusCode === 404) return "";
    throw error;
  }
}

function response(status, body) {
  return { status, headers: { "content-type": "application/json", "cache-control": "no-store" }, body };
}

async function table(name) {
  const connection = process.env.STORAGE_CONNECTION_STRING || (isSqlBackendEnabled() ? "sql-backend" : "");
  if (!connection) throw new Error("Document storage is not configured.");
  const client = TableClient.fromConnectionString(connection, name);
  try { await client.createTable(); } catch (error) { if (error.statusCode !== 409) throw error; }
  return client;
}

async function completedInvoiceWork(tenantId, document) {
  if (!document.customerId) return false;
  const client = await table("workitems");
  const filter = `PartitionKey eq '${tenantId}' and customerId eq '${String(document.customerId).replace(/'/g, "''")}'`;
  for await (const item of client.listEntities({ queryOptions: { filter } })) {
    const id = item.invoiceId?.trim() || item.title?.match(/\[doc=([^\]]+)\]/i)?.[1]?.trim();
    const checkedInAt = Date.parse(item.checkedInAt || "");
    if (id === document.id && Number.isFinite(checkedInAt) && Date.parse(item.completedAt || "") >= checkedInAt) return true;
  }
  return false;
}

async function listDocuments(tenantId) {
  return (await readDocumentSnapshot(tenantId)).documents;
}

// Reports and invoice balances must use the same ledger read during payment processing.
async function readDocumentSnapshot(tenantId) {
  const [client, quotes, invoices, ledger, events] = await Promise.all([
    table(TABLE), table("quoteresponses"), table("invoiceresponses"), table("paymentledger"), table("invoicepaymentactivity")
  ]);
  const documents = [];
  const filter = `PartitionKey eq '${tenantId}'`;
  async function byId(source) {
    const result = new Map();
    for await (const row of source.listEntities({ queryOptions: { filter } })) result.set(row.rowKey, row);
    return result;
  }
  const [rows, quoteResponses, invoiceResponses, payments, activity] = await Promise.all([
    byId(client), byId(quotes), byId(invoices), byId(ledger), byId(events)
  ]);
  const parsedDocuments = new Map([...rows].map(([id, row]) => [id, row.deleted ? null : JSON.parse(row.documentJson)]));
  const paymentActivity = new Map();
  for (const event of activity.values()) {
    if (!["payment-error", "payment-pending"].includes(event.activityKind)) continue;
    const items = paymentActivity.get(event.invoiceId) || [];
    items.push(event);
    paymentActivity.set(event.invoiceId, items);
  }
  const paymentsByInvoice = new Map();
  for (const payment of payments.values()) {
    const items = paymentsByInvoice.get(payment.invoiceId) || [];
    items.push(payment);
    paymentsByInvoice.set(payment.invoiceId, items);
  }
  for (const row of rows.values()) {
    const document = parsedDocuments.get(row.rowKey);
    const sourceQuoteId = document?.documentType === "quote" ? document.id
      : document?.sourceQuoteId || (document?.id?.startsWith("invoice-") ? document.id.slice(8) : "");
    const quote = parsedDocuments.get(sourceQuoteId);
    if (quote?.documentType === "quote" && document && (document.id === quote.id ||
        (quote.customerId && quote.customerId === document.customerId))) {
      const decision = quoteResponses.get(sourceQuoteId);
      const decidedAt = decision?.decidedAt || decision?.updatedAt;
      if (["accepted", "declined"].includes(decision?.stage)) {
        if (document.documentType === "quote" && ["sent", "accepted", "declined"].includes(document.stage)) document.stage = decision.stage;
        if (decidedAt) {
          const id = `quote-decision-${sourceQuoteId}`;
          document.timeline = (document.timeline || []).filter(entry => entry?.id !== id &&
            !(entry?.actorType === "customer" && /^Customer (accepted|declined) quote from public link\.$/i.test(entry.message)));
          document.timeline.push({ id, createdAt: decidedAt, actorType: "customer", kind: `quote-${decision.stage}`,
            message: `Customer ${decision.stage} quote ${quote.invoiceNumber || ""}.`.replace(/ \.$/, ".") });
        }
      }
    }
    if (document?.documentType === "invoice" && !["canceled", "expired"].includes(document.stage)) {
      const payment = invoiceResponses.get(row.rowKey);
      if (payment?.paymentRevision) {
        const gross = Number(document.total || 0) + Number(document.returnCreditAmount || 0);
        document.returnCreditAmount = Number(payment.returnCreditAmount || 0);
        document.total = Math.max(0, Math.round((gross - document.returnCreditAmount) * 100) / 100);
        document.paidAmount = payment.paidAmount;
        const balanceDue = Math.round((Number(document.total) - Number(payment.paidAmount)) * 100) > 0;
        document.paymentDate = balanceDue ? "" : payment.paidAt?.slice(0, 10);
        document.stage = balanceDue ? "sent" : document.stage === "completed" ? "completed" : "accepted";
        document.refundTransactions ||= [];
        document.timeline ||= [];
        for (const reversal of JSON.parse(payment.reversalHistoryJson || "[]")) {
          if (!document.refundTransactions.some(item => item.provider === reversal.provider && item.transactionId === reversal.transactionId)) {
            document.refundTransactions.push(reversal);
          }
          if (!document.timeline.some(item => item.id === reversal.id)) {
            document.timeline.push({
              id: reversal.id, createdAt: reversal.createdAt, actorType: "system", createdBy: reversal.recordedBy,
              message: `PayLynx payment ${reversal.operation === "void" ? "voided" : "refunded"} for $${reversal.amount.toFixed(2)}.` +
                (reversal.creditInvoice ? " Invoice credited." : "") +
                (reversal.retainedFee ? ` Fee retained $${reversal.retainedFee.toFixed(2)}.` : "") +
                (reversal.reason ? ` ${reversal.reason}` : "")
            });
          }
        }
      } else if (payment?.paidAt && sanitizeAmount(payment.paidAmount) > 0) {
        const recorded = sanitizeAmount(payment.paidAmount);
        const saved = document.paidAmount == null && ["accepted", "completed"].includes(document.stage)
          ? sanitizeAmount(document.total) : sanitizeAmount(document.paidAmount);
        if (recorded >= saved) {
          document.paidAmount = recorded;
          const hasBalance = recorded < sanitizeAmount(document.total);
          document.stage = hasBalance ? "sent" : document.stage === "completed" ? "completed" : "accepted";
          document.paymentDate = hasBalance ? "" : payment.paidAt.slice(0, 10);
        }
      }
      const history = paymentsByInvoice.get(row.rowKey) || [];
      if (history.some(entry => entry.paidAt && sanitizeAmount(entry.amount) > 0)) {
        // Replace old polling-generated messages with the original ledger amounts and timestamps.
        document.timeline = (Array.isArray(document.timeline) ? document.timeline : [])
          .filter(entry => entry && entry.message !== "Payment recorded on invoice.");
        const ids = new Set(document.timeline.map(entry => entry.id));
        for (const entry of history) {
          const id = `ledger-payment-${entry.rowKey}`;
          const amount = sanitizeAmount(entry.amount);
          if (!entry.paidAt || !amount || ids.has(id)) continue;
          const method = entry.paymentMethod === "other" ? "offline"
            : ["cash", "check"].includes(entry.paymentMethod) ? entry.paymentMethod : "";
          document.timeline.push({ id, createdAt: entry.paidAt, kind: "payment-received",
            message: `${new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(amount)} ${method ? method + " " : ""}payment received.`,
            actorType: entry.provider === "manual" || entry.recordedBy ? "system" : "customer", createdBy: entry.recordedBy || "" });
        }
      }
      const transactions = history.filter(entry => entry.provider === "paylynx").map(entry => ({
        provider: entry.provider, transactionId: entry.transactionId, amount: entry.amount,
        accountNumber: entry.accountNumber, createdAt: entry.paidAt
      }));
      if (payment?.paidAt && payment.paymentProvider === "paylynx" && payment.paymentTransactionId &&
          !transactions.some(item => item.transactionId === payment.paymentTransactionId)) {
        transactions.push({ provider: "paylynx", transactionId: payment.paymentTransactionId, amount: payment.paymentAmount,
          accountNumber: payment.paymentAccountNumber, createdAt: payment.paidAt });
      }
      for (const transaction of transactions) {
        document.paymentTransactions ||= [];
        if (!document.paymentTransactions.some(item => item.provider === transaction.provider && item.transactionId === transaction.transactionId)) {
          document.paymentTransactions.push(transaction);
        }
      }
      if (payment?.paidAt && payment.paymentProvider === "authorize-net" && payment.paymentTransactionId) {
        document.paymentTransactions ||= [];
        if (!document.paymentTransactions.some(item => item.transactionId === payment.paymentTransactionId)) {
          document.paymentTransactions.push({
            provider: payment.paymentProvider, transactionId: payment.paymentTransactionId,
            amount: payment.paymentAmount, accountNumber: payment.paymentAccountNumber, createdAt: payment.paidAt
          });
        }
      }
    }
    if (document?.documentType === "invoice") {
      for (const event of paymentActivity.get(row.rowKey) || []) {
        document.timeline ||= [];
        if (document.timeline.some(entry => entry.id === event.rowKey)) continue;
        const amount = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(sanitizeAmount(event.amount));
        const label = event.activityKind === "payment-error" ? "Payment failed" : "Payment not confirmed";
        document.timeline.push({ id: event.rowKey, createdAt: event.createdAt, kind: event.activityKind,
          actorType: event.recordedBy ? "system" : "customer", createdBy: event.recordedBy || "",
          message: `${label} (${amount}). ${event.reason}` });
      }
    }
    documents.push({
      id: row.rowKey,
      revision: row.revision,
      document
    });
  }
  return { documents, payments };
}

async function failedDocumentTexts(tenantId, id) {
  let row;
  try { row = await (await table(TABLE)).getEntity(tenantId, id); }
  catch (error) { if (error.statusCode !== 404) throw error; }
  if (!row || row.deleted) return [];
  const document = JSON.parse(row.documentJson);
  const ids = [...new Set((document.timeline || []).flatMap(entry =>
    Array.isArray(entry?.deliveries) ? entry.deliveries.filter(item => item?.channel === "sms").map(item => item.smsId) : []
  ))].filter(id => typeof id === "string" && /^[0-9a-f-]{36}$/i.test(id)).slice(0, 20);
  if (!ids.length) return [];
  const sms = await table("smsmessages");
  const rows = await Promise.all(ids.map(async messageId => {
    try { return await sms.getEntity(tenantId, messageId); }
    catch (error) { if (error.statusCode !== 404) throw error; }
  }));
  return rows.filter(row => row?.direction === "outbound" && row.deliveryStatus === "failed" &&
    row.customerId === (document.customerId || document.id))
    .map(row => ({ id: row.rowKey, reason: String(row.providerErrorMessage || row.providerErrorCode || "").slice(0, 240) }));
}

module.exports = async function (context, req) {
  const tenantId = resolveTenantId(req, req.body);
  try {
    const { actor, authorized } = await resolveStaff(req, await table("useraccess"), tenantId);
    if (!authorized) {
      context.res = response(actor ? 403 : 401, { error: "Authorized staff session required." });
      return;
    }
    if (req.method === "GET") {
      const id = req.query?.timelineDocumentId;
      if (id !== undefined) {
        if (typeof id !== "string" || !/^[a-zA-Z0-9._:-]{1,128}$/.test(id)) {
          context.res = response(400, { error: "A valid document ID is required." });
          return;
        }
        context.res = response(200, { failedTexts: await failedDocumentTexts(tenantId, id) });
        return;
      }
      context.res = response(200, { items: await listDocuments(tenantId), resetVersion: await dataResetVersion(tenantId) });
      return;
    }
    const resetVersion = await dataResetVersion(tenantId);
    if (resetVersion && req.body?.resetVersion !== resetVersion) {
      context.res = response(409, { code: "BUSINESS_DATA_RESET", error: "The business data was reset. Refresh before creating a new document." });
      return;
    }
    const { id, revision, document } = req.body || {};
    const deleted = document === null;
    if (typeof id !== "string" || !/^[a-zA-Z0-9._:-]{1,128}$/.test(id) || id in Object.prototype ||
        (!deleted && (!document || document.id !== id ||
          !["quote", "invoice"].includes(document.documentType))) ||
        (revision != null && (typeof revision !== "string" || !/^[0-9a-f-]{36}$/.test(revision)))) {
      context.res = response(400, { error: "A valid quote or invoice and revision are required." });
      return;
    }
    if (isPartsThenLabor(document) && hasBilledLabor(document)) {
      if (!await completedInvoiceWork(tenantId, document)) {
        context.res = response(409, { error: "Mark this job complete before adding labor charges." });
        return;
      }
      const partsTotal = document.lineItems.reduce((total, line) => total + (line?.type === "part" ? sanitizeAmount(line.lineTotal) : 0), 0);
      const partsBalance = Math.round((partsTotal - sanitizeAmount(document.returnCreditAmount) - sanitizeAmount(document.paidAmount)) * 100);
      if (partsBalance > 0) {
        context.res = response(409, { error: "Collect the outstanding parts balance before adding labor charges." });
        return;
      }
    }
    const documentJson = deleted ? "" : JSON.stringify(document);
    if (Buffer.byteLength(documentJson, "utf16le") > 64000) {
      context.res = response(400, { error: "This document exceeds the shared storage limit." });
      return;
    }
    const client = await table(TABLE);
    const entity = {
      partitionKey: tenantId, rowKey: id, revision: randomUUID(), documentJson, deleted,
      changedAt: new Date().toISOString(), changedBy: String(actor.email || actor.userId)
    };
    try {
      if (!revision) {
        await client.createEntity(entity);
      } else if (typeof client.replaceIfRevision === "function") {
        if (!await client.replaceIfRevision(entity, revision)) throw Object.assign(new Error("Conflict"), { statusCode: 412 });
      } else {
        const current = await client.getEntity(tenantId, id);
        if (current.revision !== revision) throw Object.assign(new Error("Conflict"), { statusCode: 412 });
        await client.updateEntity(entity, "Replace", { etag: current.etag });
      }
    } catch (error) {
      if (![404, 409, 412].includes(error.statusCode)) throw error;
      context.res = response(409, { error: "Another session changed this document. Your local edit has been kept." });
      return;
    }
    context.res = response(200, { id, revision: entity.revision });
  } catch (error) {
    context.log?.error?.("Shared document operation failed.");
    context.res = response(503, { error: "Shared documents are temporarily unavailable." });
  }
};

module.exports.listDocuments = listDocuments;
module.exports.readDocumentSnapshot = readDocumentSnapshot;
