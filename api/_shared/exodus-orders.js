const { createHash, randomUUID } = require("node:crypto");
const { asObject, asString, getTableClient } = require("./auth");
const { findEntity, field, InvalidInput, StorefrontConflict } = require("./exodus-storefront");
const { isCalendarDate } = require("./exodus-shop-date");
const { shippingId } = require("./exodus-shipping");
const { updateEntityIfCurrent } = require("./table-client");
const { receiptStatus } = require("./exodus-receipt");

const ORDERS_TABLE = "exodusorders";
const READS_TABLE = "exodusorderreads";
const PAYMENT_REVIEW_DELAY_MS = 30_000;

function hash(value) {
  return createHash("sha256").update(value).digest("hex");
}

function orderId(value) {
  const id = field(value, "Order ID", 160, true);
  if (/[#?\/\\\x00-\x1f\x7f-\x9f]/.test(id)) throw new InvalidInput("Enter a valid order ID.");
  return id;
}

function isoDate(value) {
  const timestamp = Date.parse(asString(value));
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : "";
}

function amount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function httpsUrl(value) {
  try {
    const url = new URL(asString(value));
    if (url.protocol === "https:" && !url.username && !url.password) return url.href;
  } catch {}
  return "";
}

function visibleOrderDate(entity) {
  const placedAt = isoDate(entity.placedAt);
  if (placedAt) return placedAt;
  const submittedAt = isoDate(entity.submittedAt);
  return entity.paymentState === "processing" && entity.reservationState === "reserved" && submittedAt &&
    Date.now() - Date.parse(submittedAt) >= PAYMENT_REVIEW_DELAY_MS ? submittedAt : "";
}

function summary(entity, isNew) {
  const currency = asString(entity.currency).toUpperCase();
  return {
    id: entity.rowKey,
    number: asString(entity.number) || entity.rowKey,
    placedAt: visibleOrderDate(entity),
    customerName: asString(entity.customerName),
    totalMinor: amount(entity.totalMinor),
    currency: /^[A-Z]{3}$/.test(currency) ? currency : "",
    status: asString(entity.status) || (entity.paymentState === "processing" ? "on-hold" : ""),
    paymentStatus: asString(entity.paymentStatus),
    fulfillmentStatus: asString(entity.fulfillmentStatus),
    isTest: entity.isTest === true,
    isNew
  };
}

function fields(value, publicKeys) {
  const row = asObject(value);
  return Object.fromEntries(publicKeys.map(key => [key, asString(row[key])]));
}

function rows(value, project) {
  return Array.isArray(value) ? value.map(project) : [];
}

function canEditShipments(entity, details) {
  return !!details.shippingAddress?.line1 && details.deliveryMethod !== "shop-pickup" &&
    (entity.paymentState === "confirmed" || ["paid", "no-payment-required"].includes(entity.paymentStatus));
}

async function readOrders(tenantId, staffId) {
  const reader = hash(staffId);
  const [orderClient, readClient] = await Promise.all([getTableClient(ORDERS_TABLE), getTableClient(READS_TABLE)]);
  const filter = `PartitionKey eq '${tenantId}'`;
  const reads = new Set();
  for await (const receipt of readClient.listEntities({ queryOptions: { filter: `${filter} and reader eq '${reader}'` } })) {
    reads.add(receipt.orderId);
  }
  const orders = [];
  for await (const entity of orderClient.listEntities({ queryOptions: { filter } })) {
    const order = summary(entity, !reads.has(entity.rowKey));
    if (order.placedAt) orders.push(order);
  }
  return orders.sort((first, second) => second.placedAt.localeCompare(first.placedAt) || first.id.localeCompare(second.id));
}

async function findPlacedOrder(tenantId, id) {
  const client = await getTableClient(ORDERS_TABLE);
  const entity = await findEntity(client, tenantId, id);
  return entity && visibleOrderDate(entity) ? entity : null;
}

async function readOrder(tenantId, staffId, id) {
  const entity = await findPlacedOrder(tenantId, id);
  if (!entity) return null;
  const reader = hash(staffId);
  const receipts = await getTableClient(READS_TABLE);
  const receipt = await findEntity(receipts, tenantId, `${reader}-${hash(id)}`);
  const details = asObject(entity.detailsJson);
  return {
    ...summary(entity, !receipt),
    customer: fields(details.customer, ["email", "phone"]),
    deliveryMethod: asString(details.deliveryMethod),
    shippingRateName: asString(details.shippingRate?.name),
    shippingAddress: fields(details.shippingAddress, ["recipient", "line1", "line2", "city", "region", "postalCode", "country"]),
    subtotalMinor: amount(details.subtotalMinor),
    discountMinor: amount(details.discountMinor),
    promoCode: asString(details.promoCode),
    transactionId: asString(entity.transactionId),
    reservationState: asString(entity.reservationState),
    receiptStatus: await receiptStatus(entity).catch(() => "pending"),
    taxMinor: amount(details.taxMinor),
    shippingMinor: amount(details.shippingMinor),
    canEditShipments: canEditShipments(entity, details),
    lines: rows(details.lines, line => ({
      ...fields(line, ["name", "sku", "inventoryItemId", "vehicle"]),
      quantity: amount(line?.quantity),
      totalMinor: amount(line?.totalMinor)
    })),
    shipments: rows(details.shipments, shipment => ({
      ...fields(shipment, ["carrier", "trackingNumber", "status", "vendorName"]),
      trackingUrl: httpsUrl(shipment?.trackingUrl),
      estimatedDelivery: isoDate(shipment?.estimatedDelivery),
      ...(shipment?.manual === true ? { id: asString(shipment.id), revision: asString(shipment.revision) } : {})
    })),
    vendorOrders: rows(details.vendorOrders, vendor => ({
      ...fields(vendor, ["vendorName", "orderNumber", "status"]),
      orderUrl: httpsUrl(vendor?.orderUrl)
    }))
  };
}

async function saveManualShipment(tenantId, id, input) {
  const shipmentId = shippingId(input.id, "Shipment ID");
  const carrier = field(input.carrier, "Carrier", 80, true);
  const trackingNumber = field(input.trackingNumber, "Tracking number", 120, true);
  const rawTrackingUrl = field(input.trackingUrl, "Tracking link", 500);
  const trackingUrl = httpsUrl(rawTrackingUrl);
  const status = field(input.status, "Shipment status", 24, true);
  const estimatedDelivery = field(input.estimatedDelivery, "Estimated delivery", 10);
  if (rawTrackingUrl && !trackingUrl) throw new InvalidInput("Enter an HTTPS tracking link.");
  if (!["label-created", "in-transit", "delivered", "exception"].includes(status)) {
    throw new InvalidInput("Choose a shipment status.");
  }
  if (estimatedDelivery && !isCalendarDate(estimatedDelivery)) throw new InvalidInput("Enter a valid estimated delivery date.");

  const client = await getTableClient(ORDERS_TABLE);
  const current = await findEntity(client, tenantId, id);
  if (!current || !visibleOrderDate(current)) return false;
  const details = asObject(current.detailsJson);
  if (!canEditShipments(current, details)) throw new StorefrontConflict("Tracking can be added to a shipping order with confirmed payment.");
  const shipments = Array.isArray(details.shipments) ? details.shipments : [];
  const existing = shipments.find(shipment => shipment?.id === shipmentId);
  const fields = { carrier, trackingNumber, trackingUrl, status, estimatedDelivery };
  if (existing?.manual && Object.entries(fields).every(([key, value]) => existing[key] === value)) return true;
  if (existing ? !existing.manual || existing.revision !== input.revision : !!input.revision) {
    throw new StorefrontConflict("This shipment changed. Reload the order before editing tracking.");
  }
  if (!existing && shipments.length >= 40) throw new InvalidInput("An order can have up to 40 shipment records.");
  if (shipments.some(shipment => shipment?.id !== shipmentId &&
      asString(shipment?.carrier).toLowerCase() === carrier.toLowerCase() &&
      asString(shipment?.trackingNumber).toLowerCase() === trackingNumber.toLowerCase())) {
    throw new InvalidInput("That tracking number is already on the order for this carrier.");
  }
  const shipment = { id: shipmentId, revision: randomUUID(), manual: true, ...fields };
  details.shipments = existing
    ? shipments.map(row => row?.id === shipmentId ? shipment : row)
    : [...shipments, shipment];
  if (!await updateEntityIfCurrent(client, current, { detailsJson: JSON.stringify(details) })) {
    throw new StorefrontConflict("This order changed. Reload it before saving tracking.");
  }
  return true;
}

async function markOrderRead(tenantId, staffId, id) {
  if (!await findPlacedOrder(tenantId, id)) return false;
  const reader = hash(staffId);
  const receipts = await getTableClient(READS_TABLE);
  try {
    await receipts.createEntity({
      partitionKey: tenantId, rowKey: `${reader}-${hash(id)}`, reader, orderId: id, readAt: new Date().toISOString()
    });
  } catch (error) {
    if (error?.statusCode !== 409) throw error;
  }
  return true;
}

module.exports = { orderId, readOrders, readOrder, markOrderRead, saveManualShipment };
