const { TableClient } = require("../_shared/table-client");
const {
  effectiveSuppliers, getPart, intersectSuppliers, loadSourcing, readPartSourcing, sourcingError
} = require("../_shared/inventory-sourcing");
const { randomUUID } = require("crypto");
const { resolveTenantId } = require("../_shared/tenant");
const { isLocalDevelopmentRequest, requirePrincipal } = require("../_shared/auth");
const { replaceRevision } = require("../_shared/parts-request-workflow");
const { syncSimulatedReceipts } = require("../_shared/parts-request-purchase-order");

const PURCHASE_ORDER_TABLE = "purchaseorders";
const INVENTORY_TABLE = "inventoryitems";
const NEEDS_TABLE = "inventoryneeds";
const EASYPOST_TRACKERS_URL = "https://api.easypost.com/v2/trackers";

function asString(value) {
  return value == null ? "" : String(value).trim();
}

function asNumber(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function asObject(value) {
  if (value && typeof value === "object") return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === "object") return parsed;
    } catch (_) {}
  }
  return {};
}

function asArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) return parsed;
    } catch (_) {}
  }
  return [];
}

function json(status, body) {
  return {
    status,
    headers: { "content-type": "application/json" },
    body
  };
}

function queryParam(req, key) {
  if (req.query && req.query[key] != null) return asString(req.query[key]);
  const rawUrl = asString(req.url);
  if (!rawUrl || rawUrl.indexOf("?") < 0) return "";
  try {
    const parsed = new URL(rawUrl, "http://localhost");
    return asString(parsed.searchParams.get(key));
  } catch {
    return "";
  }
}

function escapedFilterValue(value) {
  return asString(value).replace(/'/g, "''");
}

function normalizeOrderStatus(raw) {
  const value = asString(raw).toLowerCase();
  if (value === "ordered") return "ordered";
  if (value === "received") return "received";
  if (value === "cancelled") return "cancelled";
  return "draft";
}

function normalizeNeedStatus(raw) {
  const value = asString(raw).toLowerCase();
  if (value === "ordered") return "ordered";
  if (value === "po-draft") return "po-draft";
  if (value === "received") return "received";
  if (value === "cancelled") return "cancelled";
  return "needs-order";
}

function normalizeJobPartStatus(raw) {
  const status = normalizeNeedStatus(raw);
  if (status === "ordered" || status === "po-draft") return "ordered";
  if (status === "received") return "received";
  if (status === "cancelled") return "returned";
  return "quoted";
}

async function getTableClient(tableName) {
  const conn = asString(process.env.STORAGE_CONNECTION_STRING);
  if (!conn) throw new Error("Missing STORAGE_CONNECTION_STRING");
  const client = TableClient.fromConnectionString(conn, tableName);
  try {
    await client.createTable();
  } catch (_) {}
  return client;
}

function normalizeLine(raw, index) {
  const source = raw && typeof raw === "object" ? raw : {};
  const qty = Math.max(1, Math.floor(asNumber(source.qty, 1)));
  const qtyReceived = Math.max(0, Math.min(qty, asNumber(source.qtyReceived, 0)));
  const partName = asString(source.partName || source.name || source.description);
  const sku = asString(source.sku || source.partNumber);
  const unitCost = Math.max(0, asNumber(source.unitCost, 0));
  if (!partName && !sku) return null;

  return {
    lineId: asString(source.lineId) || `line-${index + 1}`,
    needId: asString(source.needId),
    itemId: asString(source.itemId || source.relatedInventoryItemId),
    relatedInventoryItemId: asString(source.relatedInventoryItemId || source.itemId),
    relatedInvoiceId: asString(source.relatedInvoiceId),
    relatedInvoiceLineItemId: asString(source.relatedInvoiceLineItemId),
    jobId: asString(source.jobId),
    jobNumber: asString(source.jobNumber),
    partName,
    sku,
    supplierSku: asString(source.supplierSku),
    vendorId: asString(source.vendorId),
    vendor: asString(source.vendor || source.vendorHint || source.supplier),
    qty,
    qtyNeeded: Math.max(1, Math.floor(asNumber(source.qtyNeeded, qty))),
    qtyOrdered: Math.max(0, Math.floor(asNumber(source.qtyOrdered, qty))),
    qtyReceived,
    unitCost,
    orderNumber: asString(source.orderNumber),
    trackingNumber: asString(source.trackingNumber),
    etaDate: asString(source.etaDate),
    carrier: asString(source.carrier),
    trackingStatus: asString(source.trackingStatus),
    trackingStatusUpdatedAt: asString(source.trackingStatusUpdatedAt),
    estimatedDeliveryDate: asString(source.estimatedDeliveryDate),
    deliveredAt: asString(source.deliveredAt),
    trackingProvider: asString(source.trackingProvider),
    trackingProviderId: asString(source.trackingProviderId),
    trackingLastError: asString(source.trackingLastError),
    vendorInvoiceNumber: asString(source.vendorInvoiceNumber),
    note: asString(source.note || source.notes),
    lineTotal: Number((qty * unitCost).toFixed(2)),
    status: asString(source.status) || (qtyReceived >= qty ? "received" : (qtyReceived > 0 ? "partial" : "draft"))
  };
}

function parseLines(value) {
  const raw = asArray(value);
  const lines = [];
  for (let i = 0; i < raw.length; i++) {
    const line = normalizeLine(raw[i], i);
    if (!line) continue;
    lines.push(line);
  }
  return lines;
}

function parseLinesFromEntity(entity) {
  return parseLines(entity.linesJson);
}

function summarizeLines(lines) {
  const subtotal = Number(lines.reduce((sum, item) => sum + asNumber(item.lineTotal), 0).toFixed(2));
  return {
    lineCount: lines.length,
    subtotal
  };
}

function toPurchaseOrder(entity) {
  const lines = parseLinesFromEntity(entity);
  const summary = summarizeLines(lines);
  return {
    id: asString(entity.rowKey),
    supplier: asString(entity.supplier),
    vendorId: asString(entity.vendorId),
    status: normalizeOrderStatus(entity.status),
    ...(entity.simulated === true ? { simulated: true, receiptSyncPending: entity.receiptSyncPending === true } : {}),
    currency: asString(entity.currency) || "USD",
    note: asString(entity.note),
    lines,
    lineCount: summary.lineCount,
    subtotal: summary.subtotal,
    createdAt: asString(entity.createdAt),
    updatedAt: asString(entity.updatedAt),
    submittedAt: asString(entity.submittedAt) || null,
    receivedAt: asString(entity.receivedAt) || null
  };
}

function needIdsFromLines(lines) {
  const set = new Set();
  for (const line of lines) {
    const id = asString(line.needId);
    if (!id) continue;
    set.add(id);
  }
  return Array.from(set);
}

async function fetchNeedsByIds(needsClient, tenantId, ids) {
  const out = [];
  for (const id of ids) {
    const needId = asString(id);
    if (!needId) continue;
    try {
      const entity = await needsClient.getEntity(tenantId, needId);
      out.push(entity);
    } catch (_) {}
  }
  return out;
}

function lineFromNeed(need, index) {
  const qtyNeeded = Math.max(1, Math.floor(asNumber(need.qtyNeeded, asNumber(need.qty, 1))));
  const qtyOrdered = Math.max(0, Math.floor(asNumber(need.qtyOrdered, 0)));
  const qtyReceived = Math.max(0, Math.floor(asNumber(need.qtyReceived, 0)));
  const qty = Math.max(1, qtyNeeded - Math.max(qtyOrdered, qtyReceived));
  const unitCost = Math.max(0, asNumber(need.estimatedCost || need.unitCost || need.cost, 0));
  return {
    lineId: `line-${index + 1}`,
    needId: asString(need.rowKey),
    itemId: asString(need.relatedInventoryItemId),
    relatedInventoryItemId: asString(need.relatedInventoryItemId),
    relatedInvoiceId: asString(need.relatedInvoiceId),
    relatedInvoiceLineItemId: asString(need.relatedInvoiceLineItemId),
    jobId: asString(need.jobId),
    jobNumber: asString(need.jobNumber),
    partName: asString(need.partName),
    sku: asString(need.sku),
    vendorId: asString(need.vendorId),
    vendor: asString(need.vendorHint),
    qty,
    qtyNeeded,
    qtyOrdered,
    qtyReceived: 0,
    unitCost,
    orderNumber: "",
    trackingNumber: "",
    etaDate: "",
    carrier: "",
    trackingStatus: "",
    trackingStatusUpdatedAt: "",
    estimatedDeliveryDate: "",
    deliveredAt: "",
    trackingProvider: "",
    trackingProviderId: "",
    trackingLastError: "",
    vendorInvoiceNumber: "",
    note: asString(need.note),
    lineTotal: Number((qty * unitCost).toFixed(2)),
    status: "draft"
  };
}

async function updateNeedStates(needsClient, tenantId, ids, status, purchaseOrderId) {
  const now = new Date().toISOString();
  for (const id of ids) {
    const needId = asString(id);
    if (!needId) continue;
    await needsClient.upsertEntity(
      {
        partitionKey: tenantId,
        rowKey: needId,
        status: normalizeNeedStatus(status),
        jobPartStatus: normalizeJobPartStatus(status),
        purchaseOrderId: asString(purchaseOrderId),
        updatedAt: now
      },
      "Merge"
    );
  }
}

async function updateNeedOrderedQuantities(needsClient, tenantId, lines, purchaseOrderId) {
  const now = new Date().toISOString();
  for (const line of lines) {
    const needId = asString(line.needId);
    if (!needId) continue;
    let existing = null;
    try {
      existing = await needsClient.getEntity(tenantId, needId);
    } catch (_) {}
    const currentOrdered = asNumber(existing && existing.qtyOrdered, 0);
    const currentReceived = asNumber(existing && existing.qtyReceived, 0);
    const qtyNeeded = Math.max(1, Math.floor(asNumber(existing && (existing.qtyNeeded || existing.qty), asNumber(line.qtyNeeded, line.qty))));
    const lineStartingOrdered = Math.max(0, Math.floor(asNumber(line.qtyOrdered, currentOrdered)));
    const qtyOrdered = Math.max(currentOrdered, lineStartingOrdered + Math.max(0, Math.floor(asNumber(line.qty, 0))));
    const isFullyReceived = currentReceived >= qtyNeeded;
    await needsClient.upsertEntity(
      {
        partitionKey: tenantId,
        rowKey: needId,
        qtyNeeded,
        qtyOrdered,
        qtyReceived: currentReceived,
        status: isFullyReceived ? "received" : "ordered",
        jobPartStatus: isFullyReceived ? "received" : "ordered",
        purchaseOrderId: asString(purchaseOrderId),
        updatedAt: now
      },
      "Merge"
    );
  }
}

async function revertNeedOrderedQuantities(needsClient, tenantId, lines, status, purchaseOrderId) {
  const now = new Date().toISOString();
  for (const line of lines) {
    const needId = asString(line.needId);
    if (!needId) continue;
    let existing = null;
    try {
      existing = await needsClient.getEntity(tenantId, needId);
    } catch (_) {}
    const currentOrdered = Math.max(0, Math.floor(asNumber(existing && existing.qtyOrdered, asNumber(line.qtyOrdered, 0))));
    const currentReceived = Math.max(0, asNumber(existing && existing.qtyReceived, 0));
    const qtyNeeded = Math.max(1, Math.floor(asNumber(existing && (existing.qtyNeeded || existing.qty), asNumber(line.qtyNeeded, line.qty))));
    const reversedQty = Math.max(0, Math.floor(asNumber(line.qty, 0)));
    const qtyOrdered = Math.max(currentReceived, currentOrdered - reversedQty);
    await needsClient.upsertEntity(
      {
        partitionKey: tenantId,
        rowKey: needId,
        qtyNeeded,
        qtyOrdered,
        qtyReceived: currentReceived,
        status: normalizeNeedStatus(status),
        jobPartStatus: normalizeJobPartStatus(status),
        purchaseOrderId: asString(purchaseOrderId),
        updatedAt: now
      },
      "Merge"
    );
  }
}

async function applyNeedReceipts(needsClient, tenantId, receiptLines, purchaseOrderId) {
  const now = new Date().toISOString();
  for (const line of receiptLines) {
    const needId = asString(line.needId);
    const delta = Math.max(0, asNumber(line.qty, 0));
    if (!needId || delta <= 0) continue;
    let existing = null;
    try {
      existing = await needsClient.getEntity(tenantId, needId);
    } catch (_) {}
    const qtyNeeded = Math.max(1, Math.floor(asNumber(existing && (existing.qtyNeeded || existing.qty), asNumber(line.qtyNeeded, line.qty))));
    const currentReceived = Math.max(0, asNumber(existing && existing.qtyReceived, 0));
    const currentOrdered = Math.max(0, asNumber(existing && existing.qtyOrdered, asNumber(line.qtyOrdered, 0)));
    const qtyReceived = Math.min(qtyNeeded, currentReceived + delta);
    const fullyReceived = qtyReceived >= Math.max(qtyNeeded, currentOrdered || qtyNeeded);
    await needsClient.upsertEntity(
      {
        partitionKey: tenantId,
        rowKey: needId,
        qtyNeeded,
        qtyOrdered: Math.max(currentOrdered, asNumber(line.qtyOrdered, 0)),
        qtyReceived,
        status: fullyReceived ? "received" : "ordered",
        jobPartStatus: fullyReceived ? "received" : "ordered",
        purchaseOrderId: asString(purchaseOrderId),
        updatedAt: now
      },
      "Merge"
    );
  }
}

async function listInventoryItems(inventoryClient, tenantId) {
  const out = [];
  const iter = inventoryClient.listEntities({ queryOptions: { filter: `PartitionKey eq '${escapedFilterValue(tenantId)}'` } });
  for await (const entity of iter) out.push(entity);
  return out;
}

function skuKey(value) {
  return asString(value).toLowerCase();
}

async function orderSourcing(clients, tenantId, lines) {
  const policy = await loadSourcing(tenantId);
  if (!policy.brands.size) return { allowedSuppliers: null, tagged: new Map() };
  let bySku;
  const tagged = new Map();
  for (const [index, line] of lines.entries()) {
    const need = line.needId ? await getPart(clients.needsClient, tenantId, line.needId) : null;
    const itemId = asString(need?.relatedInventoryItemId || line.relatedInventoryItemId || line.itemId);
    const key = skuKey(need?.sku || line.sku);
    let item = itemId ? await getPart(clients.inventoryClient, tenantId, itemId) : null;
    if (!item && key) {
      if (!bySku) {
        bySku = new Map();
        for (const row of await listInventoryItems(clients.inventoryClient, tenantId)) {
          const rowSku = skuKey(row.sku);
          if (!rowSku) continue;
          const matches = bySku.get(rowSku) || [];
          matches.push(row);
          bySku.set(rowSku, matches);
        }
      }
      const matches = bySku.get(key) || [];
      if (matches.length > 1 && matches.some(row => row.brandId)) {
        throw sourcingError(`"${line.partName}" matches multiple catalog parts. Link the correct part before ordering.`, 409);
      }
      item = matches.length === 1 ? matches[0] : null;
    }
    if (!item?.brandId) continue;
    tagged.set(index, { item, suppliers: effectiveSuppliers(readPartSourcing(item), policy) });
  }
  return { allowedSuppliers: intersectSuppliers([...tagged.values()].map(entry => entry.suppliers)), tagged };
}

function applyOrderSourcing(lines, policy, vendorId, mustChoose = false) {
  if (!policy.allowedSuppliers) return null;
  const vendor = policy.allowedSuppliers.find(candidate => candidate.id === vendorId);
  if (!vendor && (vendorId || mustChoose)) {
    const message = !policy.allowedSuppliers.length
      ? "These parts have no eligible supplier in common. Check the brand rules or split the PO."
      : "Choose a supplier allowed for all tagged parts on this purchase order.";
    throw sourcingError(message);
  }
  return {
    vendorId: vendor?.id || "",
    supplier: vendor?.name || "Unassigned Supplier",
    lines: lines.map((line, index) => {
      const entry = policy.tagged.get(index);
      const supplierSku = entry?.suppliers.find(candidate => candidate.id === vendorId)?.supplierSku || "";
      return {
        ...line,
        ...(entry ? { itemId: entry.item.rowKey, relatedInventoryItemId: entry.item.rowKey, sku: asString(entry.item.sku) || line.sku } : {}),
        vendorId: vendor?.id || "",
        vendor: vendor?.name || "",
        supplierSku
      };
    })
  };
}

async function applyInventoryAdjustments(inventoryClient, tenantId, lines, mode) {
  const allItems = await listInventoryItems(inventoryClient, tenantId);
  const byId = new Map();
  const bySku = new Map();
  for (const item of allItems) {
    const id = asString(item.rowKey);
    if (id) byId.set(id, item);
    const key = skuKey(item.sku);
    if (key) bySku.set(key, item);
  }

  const now = new Date().toISOString();
  for (const line of lines) {
    const qty = Math.max(1, Math.floor(asNumber(line.qty, 1)));
    let item = null;
    const itemId = asString(line.itemId);
    const lineSku = asString(line.sku);
    if (itemId && byId.has(itemId)) {
      item = byId.get(itemId);
    } else if (lineSku && bySku.has(skuKey(lineSku))) {
      item = bySku.get(skuKey(lineSku));
    }

    if (!item) {
      const newId = randomUUID();
      const entity = {
        partitionKey: tenantId,
        rowKey: newId,
        name: asString(line.partName) || asString(line.sku) || "New Part",
        sku: lineSku,
        vendor: asString(line.vendor),
        category: "",
        onHand: mode === "receive" ? qty : 0,
        reorderAt: 0,
        onOrder: mode === "submit" ? qty : 0,
        unitCost: Math.max(0, asNumber(line.unitCost, 0)),
        lastUpdated: now,
        createdAt: now,
        updatedAt: now
      };
      await inventoryClient.upsertEntity(entity, "Merge");
      byId.set(newId, entity);
      if (lineSku) bySku.set(skuKey(lineSku), entity);
      continue;
    }

    const currentOnHand = asNumber(item.onHand, 0);
    const currentOnOrder = asNumber(item.onOrder, 0);
    let nextOnHand = currentOnHand;
    let nextOnOrder = currentOnOrder;
    if (mode === "submit") {
      nextOnOrder += qty;
    } else if (mode === "receive") {
      nextOnHand += qty;
      nextOnOrder = Math.max(0, nextOnOrder - qty);
    } else if (mode === "cancel") {
      nextOnOrder = Math.max(0, nextOnOrder - qty);
    }

    item.onHand = nextOnHand;
    item.onOrder = nextOnOrder;
    item.lastUpdated = now;
    item.updatedAt = now;
    if (!item.unitCost || asNumber(item.unitCost, 0) <= 0) {
      item.unitCost = Math.max(0, asNumber(line.unitCost, 0));
    }

    await inventoryClient.upsertEntity(
      {
        partitionKey: tenantId,
        rowKey: asString(item.rowKey),
        onHand: nextOnHand,
        onOrder: nextOnOrder,
        unitCost: asNumber(item.unitCost, 0),
        lastUpdated: now,
        updatedAt: now
      },
      "Merge"
    );
  }
}

function byUpdatedDesc(a, b) {
  const ta = Date.parse(asString(a.updatedAt || a.createdAt));
  const tb = Date.parse(asString(b.updatedAt || b.createdAt));
  if (Number.isFinite(ta) && Number.isFinite(tb)) return tb - ta;
  if (Number.isFinite(tb)) return 1;
  if (Number.isFinite(ta)) return -1;
  return asString(a.id).localeCompare(asString(b.id));
}

function receiptRequestsFromBody(body, orderLines) {
  const raw = asArray(body.receipts || body.lines || body.receiveLines);
  const byLineId = new Map();
  for (const item of raw) {
    const source = item && typeof item === "object" ? item : {};
    const lineId = asString(source.lineId);
    if (!lineId) continue;
    byLineId.set(lineId, {
      qty: Math.max(0, asNumber(source.qtyReceived != null ? source.qtyReceived : source.qty, 0)),
      orderNumber: asString(source.orderNumber),
      trackingNumber: asString(source.trackingNumber),
      carrier: asString(source.carrier),
      etaDate: asString(source.etaDate),
      vendorInvoiceNumber: asString(source.vendorInvoiceNumber),
      note: asString(source.note)
    });
  }

  const receiveAllRemaining = byLineId.size === 0;
  return orderLines.map(line => {
    const remaining = Math.max(0, asNumber(line.qty, 0) - asNumber(line.qtyReceived, 0));
    const requested = byLineId.get(asString(line.lineId));
    const delta = receiveAllRemaining ? remaining : Math.min(remaining, Math.max(0, asNumber(requested && requested.qty, 0)));
    return {
      ...line,
      receiveQty: delta,
      orderNumber: asString((requested && requested.orderNumber) || line.orderNumber),
      trackingNumber: asString((requested && requested.trackingNumber) || line.trackingNumber),
      etaDate: asString((requested && requested.etaDate) || line.etaDate),
      carrier: asString((requested && requested.carrier) || line.carrier),
      trackingStatus: asString(line.trackingStatus),
      trackingStatusUpdatedAt: asString(line.trackingStatusUpdatedAt),
      estimatedDeliveryDate: asString(line.estimatedDeliveryDate),
      deliveredAt: asString(line.deliveredAt),
      trackingProvider: asString(line.trackingProvider),
      trackingProviderId: asString(line.trackingProviderId),
      trackingLastError: asString(line.trackingLastError),
      vendorInvoiceNumber: asString((requested && requested.vendorInvoiceNumber) || line.vendorInvoiceNumber),
      note: asString((requested && requested.note) || line.note)
    };
  });
}

function applyReceiptsToLines(lines, receipts) {
  const byLineId = new Map(receipts.map(item => [asString(item.lineId), item]));
  return lines.map(line => {
    const receipt = byLineId.get(asString(line.lineId));
    if (!receipt) return line;
    const qty = Math.max(1, asNumber(line.qty, 1));
    const qtyReceived = Math.min(qty, Math.max(0, asNumber(line.qtyReceived, 0) + Math.max(0, asNumber(receipt.receiveQty, 0))));
    return {
      ...line,
      qtyReceived,
      orderNumber: asString(receipt.orderNumber),
      trackingNumber: asString(receipt.trackingNumber),
      etaDate: asString(receipt.etaDate),
      carrier: asString(receipt.carrier),
      trackingStatus: asString(line.trackingStatus),
      trackingStatusUpdatedAt: asString(line.trackingStatusUpdatedAt),
      estimatedDeliveryDate: asString(line.estimatedDeliveryDate),
      deliveredAt: asString(line.deliveredAt),
      trackingProvider: asString(line.trackingProvider),
      trackingProviderId: asString(line.trackingProviderId),
      trackingLastError: asString(line.trackingLastError),
      vendorInvoiceNumber: asString(receipt.vendorInvoiceNumber),
      note: asString(receipt.note),
      status: qtyReceived >= qty ? "received" : (qtyReceived > 0 ? "partial" : "ordered")
    };
  });
}

function hasReceivedQuantities(order) {
  return (order.lines || []).some(line => asNumber(line.qtyReceived, 0) > 0);
}

function trackingUpdatesFromBody(body) {
  const rawLines = Array.isArray(body.lines) ? body.lines : [];
  return rawLines
    .map(item => {
      const source = item && typeof item === "object" ? item : {};
      return {
        lineId: asString(source.lineId),
        orderNumber: asString(source.orderNumber),
        trackingNumber: asString(source.trackingNumber),
        etaDate: asString(source.etaDate),
        carrier: asString(source.carrier),
        vendorInvoiceNumber: asString(source.vendorInvoiceNumber),
        note: asString(source.note)
      };
    })
    .filter(item => item.lineId);
}

function applyTrackingUpdatesToLines(lines, updates) {
  const byLineId = new Map(updates.map(item => [asString(item.lineId), item]));
  return lines.map(line => {
    const update = byLineId.get(asString(line.lineId));
    if (!update) return line;
    return {
      ...line,
      orderNumber: update.orderNumber,
      trackingNumber: update.trackingNumber,
      etaDate: update.etaDate,
      carrier: update.carrier || asString(line.carrier),
      trackingLastError: update.trackingNumber === asString(line.trackingNumber) ? asString(line.trackingLastError) : "",
      vendorInvoiceNumber: update.vendorInvoiceNumber,
      note: update.note || asString(line.note)
    };
  });
}

function trackingRefreshRequestsFromBody(body) {
  const rawLines = Array.isArray(body.lines) ? body.lines : [];
  return rawLines
    .map(item => {
      const source = item && typeof item === "object" ? item : {};
      return {
        lineId: asString(source.lineId),
        trackingNumber: asString(source.trackingNumber),
        carrier: asString(source.carrier)
      };
    })
    .filter(item => item.lineId);
}

function normalizeEasyPostStatus(status) {
  const value = asString(status).toLowerCase();
  if (!value) return "";
  if (value === "pre_transit") return "pre-transit";
  if (value === "in_transit") return "in transit";
  if (value === "out_for_delivery") return "out for delivery";
  if (value === "available_for_pickup") return "available for pickup";
  if (value === "return_to_sender") return "return to sender";
  return value.replace(/_/g, " ");
}

function isoFromProviderDate(value) {
  const raw = asString(value);
  if (!raw) return "";
  const ts = Date.parse(raw);
  return Number.isFinite(ts) ? new Date(ts).toISOString() : raw;
}

function dateOnlyFromProviderDate(value) {
  const iso = isoFromProviderDate(value);
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  return new Date(ts).toISOString().slice(0, 10);
}

function latestTrackingDetail(tracker) {
  const details = Array.isArray(tracker && tracker.tracking_details) ? tracker.tracking_details : [];
  if (!details.length) return null;
  return details
    .slice()
    .sort((a, b) => Date.parse(asString(b.datetime)) - Date.parse(asString(a.datetime)))[0] || null;
}

function easyPostTestTracker(line) {
  const trackingCode = asString(line && line.trackingNumber).toUpperCase();
  const statuses = {
    EZ1000000001: "pre-transit",
    EZ2000000002: "in transit",
    EZ3000000003: "out for delivery",
    EZ4000000004: "delivered",
    EZ5000000005: "return to sender",
    EZ6000000006: "failure",
    EZ7000000007: "unknown"
  };
  const trackingStatus = statuses[trackingCode];
  if (!trackingStatus) {
    if (/^EZ\d+$/i.test(trackingCode)) {
      return {
        ok: false,
        error: "Unsupported EasyPost test tracking number. Use EZ1000000001, EZ2000000002, EZ3000000003, EZ4000000004, EZ5000000005, EZ6000000006, or EZ7000000007."
      };
    }
    return null;
  }

  const now = new Date();
  const eta = new Date(now.getTime() + 3 * 24 * 60 * 60 * 1000);
  const isDelivered = trackingStatus === "delivered";
  return {
    ok: true,
    carrier: asString(line && line.carrier) || "USPS",
    trackingStatus,
    trackingStatusUpdatedAt: now.toISOString(),
    estimatedDeliveryDate: isDelivered ? "" : eta.toISOString().slice(0, 10),
    deliveredAt: isDelivered ? now.toISOString() : "",
    trackingProvider: "easypost-test",
    trackingProviderId: trackingCode,
    etaDate: isDelivered ? "" : eta.toISOString().slice(0, 10),
    trackingLastError: ""
  };
}

async function fetchEasyPostTracker(line) {
  const testTracker = easyPostTestTracker(line);
  if (testTracker) return testTracker;

  const apiKey = asString(process.env.EASYPOST_API_KEY);
  if (!apiKey) {
    return {
      ok: false,
      error: "EASYPOST_API_KEY is not configured. Tracking details are still saved manually."
    };
  }

  const trackingCode = asString(line.trackingNumber);
  if (!trackingCode) {
    return { ok: false, error: "Tracking number is required before refreshing carrier status." };
  }

  const body = new URLSearchParams();
  body.set("tracker[tracking_code]", trackingCode);
  const carrier = asString(line.carrier);
  if (carrier) body.set("tracker[carrier]", carrier);

  const response = await fetch(EASYPOST_TRACKERS_URL, {
    method: "POST",
    headers: {
      authorization: `Basic ${Buffer.from(`${apiKey}:`).toString("base64")}`,
      "content-type": "application/x-www-form-urlencoded"
    },
    body: body.toString()
  });

  const text = await response.text();
  let payload = {};
  try {
    payload = text ? JSON.parse(text) : {};
  } catch (_) {
    payload = {};
  }

  if (!response.ok) {
    const errors = Array.isArray(payload.errors) ? payload.errors : [];
    const message = asString(payload.message)
      || asString(payload.error && payload.error.message)
      || asString(errors[0] && (errors[0].message || errors[0].field))
      || asString(text)
      || `EasyPost tracking request failed (${response.status}).`;
    return { ok: false, error: message };
  }

  const tracker = payload && typeof payload === "object" ? payload : {};
  const latest = latestTrackingDetail(tracker);
  const estimatedDeliveryDate = dateOnlyFromProviderDate(
    tracker.est_delivery_date || tracker.est_delivery_datetime || tracker.estimated_delivery_date
  );
  const deliveredAt = asString(tracker.status).toLowerCase() === "delivered"
    ? isoFromProviderDate((latest && latest.datetime) || tracker.updated_at || tracker.created_at)
    : "";

  return {
    ok: true,
    carrier: asString(tracker.carrier),
    trackingStatus: normalizeEasyPostStatus(tracker.status),
    trackingStatusUpdatedAt: isoFromProviderDate((latest && latest.datetime) || tracker.updated_at || new Date().toISOString()),
    estimatedDeliveryDate,
    deliveredAt,
    trackingProvider: "easypost",
    trackingProviderId: asString(tracker.id),
    etaDate: estimatedDeliveryDate,
    trackingLastError: ""
  };
}

async function refreshTrackingLines(lines, requests) {
  const byLineId = new Map(requests.map(item => [asString(item.lineId), item]));
  const nextLines = [];
  const results = [];

  for (const line of lines) {
    const request = byLineId.get(asString(line.lineId));
    if (!request) {
      nextLines.push(line);
      continue;
    }

    const trackingNumber = asString(request.trackingNumber || line.trackingNumber);
    const carrier = asString(request.carrier || line.carrier);
    const baseLine = { ...line, trackingNumber, carrier };
    const result = await fetchEasyPostTracker(baseLine);
    if (result.ok) {
      const nextLine = {
        ...baseLine,
        carrier: result.carrier || carrier,
        trackingStatus: result.trackingStatus,
        trackingStatusUpdatedAt: result.trackingStatusUpdatedAt,
        estimatedDeliveryDate: result.estimatedDeliveryDate,
        deliveredAt: result.deliveredAt,
        trackingProvider: result.trackingProvider,
        trackingProviderId: result.trackingProviderId,
        etaDate: result.etaDate || asString(baseLine.etaDate),
        trackingLastError: ""
      };
      nextLines.push(nextLine);
      results.push({ lineId: asString(line.lineId), ok: true, trackingStatus: nextLine.trackingStatus, etaDate: nextLine.etaDate });
    } else {
      const nextLine = {
        ...baseLine,
        trackingLastError: result.error
      };
      nextLines.push(nextLine);
      results.push({ lineId: asString(line.lineId), ok: false, error: result.error });
    }
  }

  return { lines: nextLines, results };
}

module.exports = async function (context, req) {
  const method = asString(req.method || "GET").toUpperCase();
  const body = asObject(req.body);
  const tenantId = resolveTenantId(req, body);
  if (method === "OPTIONS") {
    context.res = { status: 204 };
    return;
  }
  const principal = await requirePrincipal(context, req);
  if (!principal) return;

  try {
    const purchaseClient = await getTableClient(PURCHASE_ORDER_TABLE);
    const inventoryClient = await getTableClient(INVENTORY_TABLE);
    const needsClient = await getTableClient(NEEDS_TABLE);
    const resolveSourcing = lines => orderSourcing({ inventoryClient, needsClient }, tenantId, lines);

    if (method === "GET") {
      const id = queryParam(req, "id");
      const status = asString(queryParam(req, "status")).toLowerCase();
      if (id) {
        let entity;
        try {
          entity = await purchaseClient.getEntity(tenantId, id);
        } catch (error) {
          if (error.statusCode !== 404) throw error;
          context.res = json(404, { error: "Purchase order not found." });
          return;
        }
        const order = toPurchaseOrder(entity);
        if (queryParam(req, "scope") === "suppliers" && order.status === "draft") {
          const { allowedSuppliers } = await resolveSourcing(order.lines);
          context.res = json(200, { ok: true, allowedSuppliers: allowedSuppliers?.map(({ id, name }) => ({ id, name })) ?? null });
        } else {
          context.res = json(200, { ok: true, order });
        }
        return;
      }

      const out = [];
      const iter = purchaseClient.listEntities({ queryOptions: { filter: `PartitionKey eq '${escapedFilterValue(tenantId)}'` } });
      for await (const entity of iter) {
        const order = toPurchaseOrder(entity);
        if (status && order.status !== status) continue;
        out.push(order);
      }
      out.sort(byUpdatedDesc);
      context.res = json(200, { ok: true, items: out });
      return;
    }

    if (method !== "POST") {
      context.res = json(405, { error: "Method not allowed" });
      return;
    }

    const op = asString(body.op || body.operation || body.action).toLowerCase();

    if (op === "createdraft" || op === "create-draft") {
      const requestedNeedIds = asArray(body.needIds).map(asString).filter(Boolean);
      let lines = parseLines(body.lines);

      if (!lines.length && requestedNeedIds.length) {
        const needs = await fetchNeedsByIds(needsClient, tenantId, requestedNeedIds);
        lines = needs.map((need, index) => lineFromNeed(need, index));
      }
      if (!lines.length) {
        context.res = json(400, { error: "At least one line or needId is required." });
        return;
      }

      const sourced = applyOrderSourcing(lines, await resolveSourcing(lines), asString(body.vendorId));
      if (sourced) lines = sourced.lines;
      const supplier = sourced?.supplier ?? (asString(body.supplier || lines[0].vendor) || "Unassigned Supplier");
      const vendorId = sourced?.vendorId ?? asString(body.vendorId || lines[0].vendorId);
      const note = asString(body.note);
      const currency = asString(body.currency || "USD").toUpperCase();
      const id = randomUUID();
      const now = new Date().toISOString();
      const summary = summarizeLines(lines);
      await purchaseClient.upsertEntity(
        {
          partitionKey: tenantId,
          rowKey: id,
          supplier,
          vendorId,
          status: "draft",
          currency,
          note,
          linesJson: JSON.stringify(lines),
          subtotal: summary.subtotal,
          createdAt: now,
          updatedAt: now
        },
        "Merge"
      );

      const allNeedIds = Array.from(new Set([...requestedNeedIds, ...needIdsFromLines(lines)]));
      if (allNeedIds.length) {
        await updateNeedStates(needsClient, tenantId, allNeedIds, "po-draft", id);
      }

      const entity = await purchaseClient.getEntity(tenantId, id);
      context.res = json(200, { ok: true, order: toPurchaseOrder(entity) });
      return;
    }

    if (op === "updatedraft" || op === "update-draft") {
      const id = asString(body.id);
      if (!id) {
        context.res = json(400, { error: "id is required." });
        return;
      }

      let existing;
      try {
        existing = await purchaseClient.getEntity(tenantId, id);
      } catch (_) {
        context.res = json(404, { error: "Purchase order not found." });
        return;
      }

      const current = toPurchaseOrder(existing);
      if (current.status !== "draft") {
        context.res = json(400, { error: "Only draft purchase orders can be updated." });
        return;
      }

      let lines = body.lines != null ? parseLines(body.lines) : current.lines;
      if (!lines.length) {
        context.res = json(400, { error: "At least one line is required." });
        return;
      }

      const requestedVendorId = Object.prototype.hasOwnProperty.call(body, "vendorId") ? asString(body.vendorId) : asString(current.vendorId);
      const sourced = applyOrderSourcing(lines, await resolveSourcing(lines), requestedVendorId);
      if (sourced) lines = sourced.lines;
      const supplier = sourced?.supplier ?? (asString(body.supplier) || current.supplier);
      const vendorId = sourced?.vendorId ?? requestedVendorId;
      const note = Object.prototype.hasOwnProperty.call(body, "note") ? asString(body.note) : current.note;
      const currency = asString(body.currency || current.currency || "USD").toUpperCase();
      const now = new Date().toISOString();
      const summary = summarizeLines(lines);
      await purchaseClient.upsertEntity(
        {
          partitionKey: tenantId,
          rowKey: id,
          supplier,
          vendorId,
          note,
          currency,
          linesJson: JSON.stringify(lines),
          subtotal: summary.subtotal,
          updatedAt: now
        },
        "Merge"
      );

      const oldNeedIds = new Set(needIdsFromLines(current.lines));
      const nextNeedIds = new Set(needIdsFromLines(lines));
      const removed = Array.from(oldNeedIds).filter(needId => !nextNeedIds.has(needId));
      const added = Array.from(nextNeedIds);
      if (removed.length) {
        await updateNeedStates(needsClient, tenantId, removed, "needs-order", "");
      }
      if (added.length) {
        await updateNeedStates(needsClient, tenantId, added, "po-draft", id);
      }

      const saved = await purchaseClient.getEntity(tenantId, id);
      context.res = json(200, { ok: true, order: toPurchaseOrder(saved) });
      return;
    }

    if (op === "updatetracking" || op === "update-tracking" || op === "update-line-tracking") {
      const id = asString(body.id);
      if (!id) {
        context.res = json(400, { error: "id is required." });
        return;
      }
      let existing;
      try {
        existing = await purchaseClient.getEntity(tenantId, id);
      } catch (_) {
        context.res = json(404, { error: "Purchase order not found." });
        return;
      }

      const order = toPurchaseOrder(existing);
      if (order.simulated) {
        context.res = json(400, { error: "Simulated purchase orders do not use carrier tracking." });
        return;
      }
      if (!["draft", "ordered", "received"].includes(order.status)) {
        context.res = json(400, { error: "Purchase order tracking can only be updated on active orders." });
        return;
      }

      const updates = trackingUpdatesFromBody(body);
      if (!updates.length) {
        context.res = json(400, { error: "At least one line update is required." });
        return;
      }

      const nextLines = applyTrackingUpdatesToLines(order.lines, updates);
      const now = new Date().toISOString();
      const summary = summarizeLines(nextLines);
      await purchaseClient.upsertEntity(
        {
          partitionKey: tenantId,
          rowKey: id,
          linesJson: JSON.stringify(nextLines),
          subtotal: summary.subtotal,
          updatedAt: now
        },
        "Merge"
      );

      const saved = await purchaseClient.getEntity(tenantId, id);
      context.res = json(200, { ok: true, order: toPurchaseOrder(saved) });
      return;
    }

    if (op === "refreshtracking" || op === "refresh-tracking" || op === "refresh-line-tracking") {
      const id = asString(body.id);
      if (!id) {
        context.res = json(400, { error: "id is required." });
        return;
      }
      let existing;
      try {
        existing = await purchaseClient.getEntity(tenantId, id);
      } catch (_) {
        context.res = json(404, { error: "Purchase order not found." });
        return;
      }

      const order = toPurchaseOrder(existing);
      if (order.simulated) {
        context.res = json(400, { error: "Simulated purchase orders do not use carrier tracking." });
        return;
      }
      if (!["draft", "ordered", "received"].includes(order.status)) {
        context.res = json(400, { error: "Purchase order tracking can only be refreshed on active orders." });
        return;
      }

      const requests = trackingRefreshRequestsFromBody(body);
      if (!requests.length) {
        context.res = json(400, { error: "At least one tracking line is required." });
        return;
      }

      const refreshed = await refreshTrackingLines(order.lines, requests);
      const now = new Date().toISOString();
      const summary = summarizeLines(refreshed.lines);
      await purchaseClient.upsertEntity(
        {
          partitionKey: tenantId,
          rowKey: id,
          linesJson: JSON.stringify(refreshed.lines),
          subtotal: summary.subtotal,
          updatedAt: now
        },
        "Merge"
      );

      const saved = await purchaseClient.getEntity(tenantId, id);
      context.res = json(200, { ok: true, order: toPurchaseOrder(saved), tracking: refreshed.results });
      return;
    }

    if (op === "submit" || op === "submit-order") {
      const id = asString(body.id);
      if (!id) {
        context.res = json(400, { error: "id is required." });
        return;
      }
      let existing;
      try {
        existing = await purchaseClient.getEntity(tenantId, id);
      } catch (_) {
        context.res = json(404, { error: "Purchase order not found." });
        return;
      }

      const order = toPurchaseOrder(existing);
      if (order.status !== "draft") {
        context.res = json(400, { error: "Only draft purchase orders can be submitted." });
        return;
      }

      const sourced = applyOrderSourcing(order.lines, await resolveSourcing(order.lines), order.vendorId, true);
      const now = new Date().toISOString();
      const submittedLines = (sourced?.lines ?? order.lines).map(line => ({
        ...line,
        status: asNumber(line.qtyReceived, 0) >= asNumber(line.qty, 0)
          ? "received"
          : (asNumber(line.qtyReceived, 0) > 0 ? "partial" : "ordered")
      }));
      await purchaseClient.upsertEntity(
        {
          partitionKey: tenantId,
          rowKey: id,
          status: "ordered",
          ...(sourced ? { supplier: sourced.supplier, vendorId: sourced.vendorId } : {}),
          linesJson: JSON.stringify(submittedLines),
          submittedAt: now,
          updatedAt: now
        },
        "Merge"
      );

      const needIds = needIdsFromLines(order.lines);
      if (needIds.length) {
        await updateNeedStates(needsClient, tenantId, needIds, "ordered", id);
        await updateNeedOrderedQuantities(needsClient, tenantId, submittedLines, id);
      }
      await applyInventoryAdjustments(inventoryClient, tenantId, submittedLines, "submit");

      const saved = await purchaseClient.getEntity(tenantId, id);
      context.res = json(200, { ok: true, order: toPurchaseOrder(saved) });
      return;
    }

    if (op === "receive" || op === "mark-received" || op === "sync-simulated-receipt") {
      const id = asString(body.id);
      if (!id) {
        context.res = json(400, { error: "id is required." });
        return;
      }
      let existing;
      try {
        existing = await purchaseClient.getEntity(tenantId, id);
      } catch (_) {
        context.res = json(404, { error: "Purchase order not found." });
        return;
      }

      const order = toPurchaseOrder(existing);
      if (order.simulated) {
        if (!isLocalDevelopmentRequest(req)) {
          context.res = json(403, { error: "Simulated receipts are only available in local development." });
          return;
        }
        const now = new Date().toISOString();
        let saved = existing;
        const receiptId = asString(body.receiptId).slice(0, 80);
        const priorIds = asArray(existing.receiptIdsJson);
        const replay = receiptId && priorIds.includes(receiptId);
        if (!order.receiptSyncPending && !replay && op !== "sync-simulated-receipt") {
          if (order.status !== "ordered") {
            context.res = json(400, { error: "Only ordered purchase orders can be received." });
            return;
          }
          const receipts = receiptRequestsFromBody(body, order.lines)
            .map(line => ({ ...line, receiveQty: Math.floor(line.receiveQty) }))
            .filter(line => line.receiveQty > 0);
          if (!receipts.length) {
            context.res = json(400, { error: "Enter a whole quantity of at least one part to receive." });
            return;
          }
          const lines = applyReceiptsToLines(order.lines, receipts);
          const complete = lines.every(line => line.qtyReceived >= line.qty);
          saved = await replaceRevision(purchaseClient, existing, {
            ...existing, linesJson: JSON.stringify(lines), status: complete ? "received" : "ordered",
            receivedAt: complete ? now : "", updatedAt: now, receiptSyncPending: true,
            receiptIdsJson: JSON.stringify(receiptId ? [...priorIds, receiptId] : priorIds)
          });
        }
        if (saved.receiptSyncPending) {
          try {
            // Project absolute receipt totals to the linked job, never to shop inventory.
            const current = await purchaseClient.getEntity(tenantId, id);
            await syncSimulatedReceipts(needsClient, tenantId, id, parseLinesFromEntity(current), now);
            saved = current.receiptSyncPending
              ? await replaceRevision(purchaseClient, current, { ...current, receiptSyncPending: false })
              : current;
          } catch (_) {
            context.log?.warn?.("Simulated receipt was saved; job quantities need to be synced.");
          }
        }
        context.res = json(200, { ok: true, order: toPurchaseOrder(saved) });
        return;
      }
      if (op === "sync-simulated-receipt") {
        context.res = json(400, { error: "This action is only for simulated receipts." });
        return;
      }
      if (order.status !== "ordered") {
        context.res = json(400, { error: "Only ordered purchase orders can be received." });
        return;
      }

      const receipts = receiptRequestsFromBody(body, order.lines).filter(item => asNumber(item.receiveQty, 0) > 0);
      if (!receipts.length) {
        context.res = json(400, { error: "At least one line quantity is required to receive." });
        return;
      }

      const nextLines = applyReceiptsToLines(order.lines, receipts);
      const fullyReceived = nextLines.every(line => asNumber(line.qtyReceived, 0) >= asNumber(line.qty, 0));
      const now = new Date().toISOString();
      const summary = summarizeLines(nextLines);
      await purchaseClient.upsertEntity(
        {
          partitionKey: tenantId,
          rowKey: id,
          status: fullyReceived ? "received" : "ordered",
          linesJson: JSON.stringify(nextLines),
          subtotal: summary.subtotal,
          receivedAt: fullyReceived ? (asString(existing.receivedAt) || now) : asString(existing.receivedAt),
          updatedAt: now
        },
        "Merge"
      );

      const receiptLines = receipts.map(line => ({
        ...line,
        qty: asNumber(line.receiveQty, 0),
        qtyOrdered: asNumber(line.qty, 0)
      }));
      await applyNeedReceipts(needsClient, tenantId, receiptLines, id);
      await applyInventoryAdjustments(inventoryClient, tenantId, receiptLines, "receive");

      const saved = await purchaseClient.getEntity(tenantId, id);
      context.res = json(200, { ok: true, order: toPurchaseOrder(saved) });
      return;
    }

    if (op === "cancel" || op === "cancel-order" || op === "cancelled") {
      const id = asString(body.id);
      if (!id) {
        context.res = json(400, { error: "id is required." });
        return;
      }
      let existing;
      try {
        existing = await purchaseClient.getEntity(tenantId, id);
      } catch (_) {
        context.res = json(404, { error: "Purchase order not found." });
        return;
      }

      const order = toPurchaseOrder(existing);
      if (order.simulated) {
        context.res = json(400, { error: "A confirmed simulated purchase order cannot be cancelled here." });
        return;
      }
      if (!["draft", "ordered"].includes(order.status)) {
        context.res = json(400, { error: "Only draft or ordered purchase orders can be cancelled." });
        return;
      }
      if (hasReceivedQuantities(order)) {
        context.res = json(400, { error: "Purchase orders with received quantities cannot be cancelled here. Receive/return handling is required." });
        return;
      }

      const now = new Date().toISOString();
      const cancelledLines = order.lines.map(line => ({ ...line, status: "cancelled" }));
      await purchaseClient.upsertEntity(
        {
          partitionKey: tenantId,
          rowKey: id,
          status: "cancelled",
          linesJson: JSON.stringify(cancelledLines),
          cancelledAt: now,
          updatedAt: now
        },
        "Merge"
      );

      const needIds = needIdsFromLines(order.lines);
      if (needIds.length) {
        if (order.status === "ordered") {
          await revertNeedOrderedQuantities(needsClient, tenantId, order.lines, "needs-order", "");
        } else {
          await updateNeedStates(needsClient, tenantId, needIds, "needs-order", "");
        }
      }
      if (order.status === "ordered") {
        await applyInventoryAdjustments(inventoryClient, tenantId, order.lines, "cancel");
      }

      const saved = await purchaseClient.getEntity(tenantId, id);
      context.res = json(200, { ok: true, order: toPurchaseOrder(saved) });
      return;
    }

    if (op === "reopendraft" || op === "reopen-draft") {
      const id = asString(body.id);
      if (!id) {
        context.res = json(400, { error: "id is required." });
        return;
      }
      let existing;
      try {
        existing = await purchaseClient.getEntity(tenantId, id);
      } catch (_) {
        context.res = json(404, { error: "Purchase order not found." });
        return;
      }

      const order = toPurchaseOrder(existing);
      if (order.simulated) {
        context.res = json(400, { error: "A confirmed simulated purchase order cannot be reopened." });
        return;
      }
      if (order.status !== "ordered") {
        context.res = json(400, { error: "Only ordered purchase orders can be reopened as drafts." });
        return;
      }
      if (hasReceivedQuantities(order)) {
        context.res = json(400, { error: "Purchase orders with received quantities cannot be reopened as drafts." });
        return;
      }

      const now = new Date().toISOString();
      const draftLines = order.lines.map(line => ({ ...line, status: "draft" }));
      const summary = summarizeLines(draftLines);
      await purchaseClient.upsertEntity(
        {
          partitionKey: tenantId,
          rowKey: id,
          status: "draft",
          linesJson: JSON.stringify(draftLines),
          subtotal: summary.subtotal,
          submittedAt: "",
          updatedAt: now
        },
        "Merge"
      );

      const needIds = needIdsFromLines(order.lines);
      if (needIds.length) {
        await revertNeedOrderedQuantities(needsClient, tenantId, order.lines, "po-draft", id);
      }
      await applyInventoryAdjustments(inventoryClient, tenantId, order.lines, "cancel");

      const saved = await purchaseClient.getEntity(tenantId, id);
      context.res = json(200, { ok: true, order: toPurchaseOrder(saved) });
      return;
    }

    if (op === "deletedraft" || op === "delete-draft") {
      const id = asString(body.id);
      if (!id) {
        context.res = json(400, { error: "id is required." });
        return;
      }
      let existing;
      try {
        existing = await purchaseClient.getEntity(tenantId, id);
      } catch (_) {
        context.res = json(404, { error: "Purchase order not found." });
        return;
      }
      const order = toPurchaseOrder(existing);
      if (order.status !== "draft") {
        context.res = json(400, { error: "Only draft purchase orders can be deleted." });
        return;
      }

      const needIds = needIdsFromLines(order.lines);
      if (needIds.length) {
        await updateNeedStates(needsClient, tenantId, needIds, "needs-order", "");
      }

      await purchaseClient.deleteEntity(tenantId, id);
      context.res = json(200, { ok: true, id });
      return;
    }

    context.res = json(400, { error: "Unknown operation." });
  } catch (err) {
    if (err.sourcing) {
      context.res = json(err.statusCode, { error: err.message });
      return;
    }
    if ([409, 412].includes(err?.statusCode)) {
      context.res = json(409, { error: "The purchase order changed. Refresh before receiving again." });
      return;
    }
    if (context.log && typeof context.log.error === "function") {
      context.log.error(err);
    }
    context.res = json(500, {
      error: "Server error",
      detail: String((err && err.message) || err)
    });
  }
};
