const { randomUUID } = require("node:crypto");
const { rowKeyForInventoryNeed } = require("./invoice-part-need-id");

const LIMIT = 5000;
const MARKUP_PERCENT = 35;
const catalog = [
  { sku: "DEMO-BP101", name: "Front brake pad set, ceramic", brand: "BrakeBest", stock: 6, unitCost: 5899 },
  { sku: "DEMO-BR220", name: "Front brake rotor", brand: "BrakeBest", stock: 4, unitCost: 7449 },
  { sku: "DEMO-OF330", name: "Engine oil filter", brand: "MicroGard", stock: 12, unitCost: 929 },
  { sku: "DEMO-AF415", name: "Engine air filter", brand: "MicroGard", stock: 8, unitCost: 1999 }
];

function fail(statusCode, message) {
  throw Object.assign(new Error(message), { statusCode });
}

function roleFor(actor) {
  return actor.userRoles.includes("admin") || actor.userRoles.includes("parts-owner") ? "owner"
    : actor.userRoles.includes("parts-foreman") ? "foreman" : "tech";
}

function cost(lines) {
  return lines.reduce((sum, line) => sum + line.part.unitCost * line.quantity, 0);
}

function canReview(role, request, limit = LIMIT) {
  return role === "owner" || (role === "foreman" && cost(request.lines) <= limit);
}

function canSee(role, actorId, request, limit = LIMIT) {
  return request.requesterId === actorId || canReview(role, request, limit);
}

function validateLines(lines) {
  if (!Array.isArray(lines) || lines.length < 1 || lines.length > catalog.length) {
    fail(400, "Select at least one available part.");
  }
  const seen = new Set();
  return lines.map(line => {
    const part = catalog.find(item => item.sku === line?.sku);
    if (!part || seen.has(part.sku) || !Number.isSafeInteger(line.quantity) || line.quantity < 1 || line.quantity > part.stock) {
      fail(400, "Use one valid quantity per available catalog part.");
    }
    seen.add(part.sku);
    return { part, quantity: line.quantity };
  });
}

function activeJob(workItem, invoice) {
  return !!workItem && !workItem.completedAt && !workItem.pickedUpAt && !!invoice &&
    invoice.documentType === "invoice" && invoice.id === workItem.invoiceId &&
    (!invoice.customerId || !workItem.customerId || invoice.customerId === workItem.customerId) &&
    (!invoice.vehicleId || !workItem.vehicleId || invoice.vehicleId === workItem.vehicleId) &&
    !["completed", "canceled", "cancelled", "expired", "declined"].includes(invoice.stage) &&
    !(Array.isArray(invoice.timeline) && invoice.timeline.some(item =>
      String(item?.message || "").toLowerCase().includes("final invoice sent to customer")));
}

function cents(value) {
  return Math.round((Number(value) || 0) * 100);
}

function orderedPartIdentity(request, line, index) {
  const id = `parts-request-${request.id}-${index}`;
  return {
    id,
    needId: rowKeyForInventoryNeed(request.invoiceId, { id, description: line.part.name }),
    unitPrice: Math.round(line.part.unitCost * (100 + (request.markupPercent ?? MARKUP_PERCENT)) / 100)
  };
}

function invoicePatch(invoice, request, taxRate, now) {
  const marker = `parts-request-${request.id}`;
  const timeline = Array.isArray(invoice.timeline) ? invoice.timeline : [];
  if (timeline.some(item => item.id === marker)) return null;
  const existing = Array.isArray(invoice.lineItems) ? invoice.lineItems : [];
  const added = request.lines.map((line, index) => {
    const { id, needId, unitPrice: price } = orderedPartIdentity(request, line, index);
    const subtotal = price * line.quantity;
    const tax = Math.round(subtotal * taxRate / 100);
    return {
      id, jobPartId: needId, type: "part", partStatus: "ordered", code: line.part.sku,
      description: line.part.name, quantity: line.quantity, unitPrice: price / 100,
      taxRate, lineSubtotal: subtotal / 100, taxAmount: tax / 100, lineTotal: (subtotal + tax) / 100
    };
  });
  if (added.some(line => existing.some(item => item.id === line.id))) {
    fail(409, "The invoice already contains a line with this request ID. Check it before retrying.");
  }
  const subtotal = cents(invoice.subtotal) + added.reduce((sum, line) => sum + cents(line.lineSubtotal), 0);
  const taxTotal = cents(invoice.taxTotal) + added.reduce((sum, line) => sum + cents(line.taxAmount), 0);
  const total = cents(invoice.total) + added.reduce((sum, line) => sum + cents(line.lineTotal), 0);
  // Older fully paid invoices don't always have a persisted paid amount.
  const paidAmount = Number.isFinite(Number(invoice.paidAmount)) && invoice.paidAmount != null
    ? Number(invoice.paidAmount) : invoice.stage === "accepted" ? Number(invoice.total) || 0 : 0;
  const due = total > cents(paidAmount);
  return {
    ...invoice, lineItems: [...existing, ...added], subtotal: subtotal / 100, taxTotal: taxTotal / 100,
    total: total / 100, paidAmount, updatedAt: now,
    stage: invoice.stage === "accepted" && due ? "sent" : invoice.stage,
    paymentDate: due ? "" : invoice.paymentDate,
    timeline: [...timeline, {
      id: marker, actorType: "system", createdAt: now, createdBy: request.decidedBy,
      message: `Parts added from simulated supplier order ${request.orderNumber}.`
    }]
  };
}

async function replaceRevision(client, current, patch) {
  const next = { ...patch, partitionKey: current.partitionKey, rowKey: current.rowKey, revision: randomUUID() };
  if (typeof client.replaceIfRevision === "function") {
    if (!await client.replaceIfRevision(next, current.revision)) fail(409, "This record changed. Refresh and try again.");
  } else {
    await client.updateEntity(next, "Replace", { etag: current.etag });
  }
  return next;
}

module.exports = { LIMIT, MARKUP_PERCENT, catalog, fail, roleFor, cost, canSee, canReview, validateLines, activeJob, cents,
  orderedPartIdentity, invoicePatch, replaceRevision };
