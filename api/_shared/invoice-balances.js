function sanitizeAmount(value) {
  const normalized = String(value ?? "").trim().replace(/[^0-9.\-]/g, "");
  const parsed = Number(normalized);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.round((parsed + Number.EPSILON) * 100) / 100;
}

function invoicePublishedTotal(invoice) {
  let total;
  try { total = JSON.parse(invoice?.invoiceDataJson || "{}")?.total; } catch {}
  return Math.max(0, Math.round((sanitizeAmount(total) - sanitizeAmount(invoice?.returnCreditAmount)) * 100) / 100);
}

function invoicePreviouslyPaid(invoice) {
  const atPublication = Math.max(0, invoicePublishedTotal(invoice) - sanitizeAmount(invoice.amount));
  return Math.round(Math.max(atPublication, sanitizeAmount(invoice.paidAmount)) * 100) / 100;
}

function invoiceBalance(invoice) {
  const publishedTotal = invoicePublishedTotal(invoice);
  if (!publishedTotal) return invoice.paidAt ? 0 : sanitizeAmount(invoice.amount);
  return Math.max(0, Math.round((publishedTotal - invoicePreviouslyPaid(invoice)) * 100) / 100);
}

function isIssuedInvoice(document) {
  return document?.documentType === "invoice" && ["sent", "accepted", "completed"].includes(document.stage);
}

function isPartsThenLabor(document) {
  return document?.documentType === "invoice" && document.billingPlan === "parts-then-labor";
}

function hasBilledLabor(document) {
  return Array.isArray(document?.lineItems) && document.lineItems.some(line => line?.type === "labor");
}

function isSchedulableInvoice(document) {
  return isIssuedInvoice(document) || (isPartsThenLabor(document) && document.stage === "draft" &&
    sanitizeAmount(document.total) === 0 && !hasBilledLabor(document));
}

function savedInvoiceSnapshot(document, previous = {}) {
  const total = sanitizeAmount(document.total);
  const savedCredit = sanitizeAmount(document.returnCreditAmount);
  const credit = previous.paymentRevision ? sanitizeAmount(previous.returnCreditAmount) : savedCredit;
  const gross = Math.round((total + savedCredit) * 100) / 100;
  const net = Math.max(0, Math.round((gross - credit) * 100) / 100);
  const paid = previous.paymentRevision ? sanitizeAmount(previous.paidAmount) : Math.max(
    invoicePreviouslyPaid(previous), document.paidAmount == null && ["accepted", "completed"].includes(document.stage)
      ? total : sanitizeAmount(document.paidAmount)
  );
  // Keep the confirmed-attempt key stable when reading the same checkout again.
  const unchanged = previous.invoiceDataJson && net === invoicePublishedTotal(previous) && paid === invoicePreviouslyPaid(previous);
  const lineItems = Array.isArray(document.lineItems) ? document.lineItems.filter(line => line && typeof line === "object").map(line => {
    const { id, jobPartId, relatedInventoryItemId, type, code, description, quantity, unitPrice, lineSubtotal, taxAmount, lineTotal, partStatus, trackingNumber } = line;
    return { id, jobPartId, relatedInventoryItemId, type, code, description, quantity, unitPrice, lineSubtotal, taxAmount, lineTotal, partStatus, trackingNumber };
  }) : [];
  const contact = previous.customerId === document.customerId ? previous : {};
  return {
    ...previous, rowKey: document.id, invoiceId: document.id,
    invoiceNumber: document.invoiceNumber || previous.invoiceNumber, customerId: document.customerId,
    customerName: document.customerName ?? contact.customerName, customerEmail: document.customerEmail ?? contact.customerEmail,
    businessName: document.businessName || previous.businessName, vehicle: document.vehicle ?? contact.vehicle, dueDate: document.dueDate,
    amount: unchanged ? previous.amount : Math.max(0, Math.round((net - paid) * 100) / 100).toFixed(2),
    paidAmount: paid, returnCreditAmount: credit,
    invoiceDataJson: JSON.stringify({ customerId: document.customerId, jobNumber: document.jobNumber,
      billingPlan: isPartsThenLabor(document) ? document.billingPlan : undefined,
      total: gross, subtotal: document.subtotal, taxTotal: document.taxTotal, lineItems,
      customerNote: document.customerNote, issueDate: document.issueDate, businessAddress: document.businessAddress,
      businessEmail: document.businessEmail, businessPhone: document.businessPhone })
  };
}

module.exports = { sanitizeAmount, invoicePublishedTotal, invoicePreviouslyPaid, invoiceBalance, isIssuedInvoice,
  isPartsThenLabor, hasBilledLabor, isSchedulableInvoice, savedInvoiceSnapshot };
