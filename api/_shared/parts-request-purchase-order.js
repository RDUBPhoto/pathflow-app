const { randomUUID } = require("node:crypto");
const { fail, orderedPartIdentity, replaceRevision } = require("./parts-request-workflow");

function purchaseOrderId(request) {
  return `parts-request-${request.id}`;
}

async function findRow(client, tenant, id) {
  try { return await client.getEntity(tenant, id); }
  catch (error) { if (error.statusCode !== 404) throw error; return null; }
}

async function createOrRead(client, entity) {
  try {
    await client.createEntity(entity);
    return entity;
  } catch (error) {
    if (error.statusCode !== 409) throw error;
    return client.getEntity(entity.partitionKey, entity.rowKey);
  }
}

async function ensureSimulatedPurchaseOrder(orders, needs, tenant, request, work, invoice) {
  const id = purchaseOrderId(request);
  const now = request.decidedAt || request.createdAt || new Date().toISOString();
  const supplier = "O'Reilly (simulated)";
  const jobId = `work-item:${request.jobId}`;
  const jobNumber = invoice.jobNumber || request.job?.number || "";
  const lines = [];
  for (const [index, line] of request.lines.entries()) {
    const { id: invoiceLineId, needId, unitPrice } = orderedPartIdentity(request, line, index);
    const { quantity, part } = line;
    const need = await createOrRead(needs, {
      partitionKey: tenant, rowKey: needId, revision: randomUUID(),
      jobId, jobNumber, relatedWorkItemId: request.jobId,
      relatedInvoiceId: request.invoiceId, relatedInvoiceLineItemId: invoiceLineId,
      sourceType: "invoice", sourceId: request.invoiceId,
      customerId: invoice.customerId || work.customerId || "",
      customerName: invoice.customerName || work.customerName || "",
      vehicle: request.job?.vehicle || "",
      partName: part.name, description: part.name, sku: part.sku,
      qty: quantity, qtyNeeded: quantity, qtyOrdered: quantity, qtyReceived: 0,
      qtyPulled: 0, qtyInstalled: 0, cost: part.unitCost / 100, customerPrice: unitPrice / 100,
      vendorHint: supplier, status: "ordered", jobPartStatus: "ordered",
      purchaseOrderId: id, simulated: true, createdAt: now, updatedAt: now
    });
    if (!need.simulated || need.purchaseOrderId !== id || need.relatedInvoiceId !== request.invoiceId ||
        need.relatedInvoiceLineItemId !== invoiceLineId) {
      fail(409, "An existing job part is linked to a different purchase order.");
    }
    lines.push({
      lineId: `line-${index + 1}`, needId, jobId, jobNumber,
      relatedInvoiceId: request.invoiceId, relatedInvoiceLineItemId: invoiceLineId,
      partName: part.name, sku: part.sku, vendor: supplier,
      qty: quantity, qtyNeeded: quantity, qtyOrdered: quantity, qtyReceived: 0,
      unitCost: part.unitCost / 100, orderNumber: request.orderNumber, status: "ordered"
    });
  }
  const order = await createOrRead(orders, {
    partitionKey: tenant, rowKey: id, revision: randomUUID(),
    supplier, currency: "USD", status: "ordered", simulated: true, sourceRequestId: request.id,
    note: `Local simulated supplier order ${request.orderNumber}`,
    subtotal: request.lines.reduce((sum, line) => sum + line.quantity * line.part.unitCost, 0) / 100,
    linesJson: JSON.stringify(lines), createdAt: now, submittedAt: now, updatedAt: now
  });
  if (!order.simulated || order.sourceRequestId !== request.id) {
    fail(409, "The purchase order ID is already in use.");
  }
  return order;
}

function purchaseOrderSummary(request, order) {
  if (!order?.simulated || order.sourceRequestId !== request.id) return {};
  const lines = JSON.parse(order.linesJson || "[]");
  const qtyReceived = lines.reduce((sum, line) => sum + Number(line.qtyReceived || 0), 0);
  const qtyOrdered = lines.reduce((sum, line) => sum + Number(line.qty || 0), 0);
  return { purchaseOrderId: order.rowKey, qtyReceived, qtyOrdered, ...(order.status === "received" ? { status: "Arrived" } : {}) };
}

async function syncSimulatedReceipts(needs, tenant, orderId, lines, now) {
  for (const line of lines) {
    for (let attempt = 0; ; attempt++) {
      const existing = await findRow(needs, tenant, line.needId);
      if (!existing?.simulated || existing.purchaseOrderId !== orderId) {
        fail(409, "The simulated order is missing its linked job part.");
      }
      if (Number(existing.qtyReceived) >= line.qtyReceived) break;
      const status = line.qtyReceived >= line.qty ? "received" : "ordered";
      try {
        await replaceRevision(needs, existing, {
          ...existing, qtyReceived: line.qtyReceived, status, jobPartStatus: status, updatedAt: now
        });
        break;
      } catch (error) {
        if (![409, 412].includes(error.statusCode) || attempt >= 2) throw error;
      }
    }
  }
}

module.exports = { purchaseOrderId, ensureSimulatedPurchaseOrder, purchaseOrderSummary, syncSimulatedReceipts };
