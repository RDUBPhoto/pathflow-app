const { asObject, getTableClient } = require("./auth");
const { updateEntityIfCurrent } = require("./table-client");
const { findEntity } = require("./exodus-storefront");

const RESERVATION_WINDOW_MS = 5 * 60 * 1000;
const MAX_WRITE_ATTEMPTS = 6;
const STOCK_TABLE = "exodussandboxstock";

function expiresAt() {
  return new Date(Date.now() + RESERVATION_WINDOW_MS).toISOString();
}

function stillReserving(order) {
  return order?.paymentState === "reserving" && Date.parse(order.reservationExpiresAt) > Date.now();
}

async function expireReservation(orders, order) {
  if (order?.paymentState !== "reserving" || stillReserving(order)) return order;
  const saved = await updateEntityIfCurrent(orders, order, { paymentState: "expired", reservationState: "released" });
  return saved || findEntity(orders, order.partitionKey, order.rowKey);
}

function storedHolds(stockRow) {
  const holds = JSON.parse(stockRow?.holdsJson || "[]");
  if (!Array.isArray(holds) || holds.some(hold => !hold || typeof hold.orderId !== "string" ||
      !Number.isSafeInteger(hold.quantity) || hold.quantity <= 0)) {
    throw new Error("Invalid Exodus stock holds.");
  }
  return holds;
}

async function activeHolds(orders, tenantId, stockRow) {
  const holds = storedHolds(stockRow);
  const active = [];
  for (const hold of holds) {
    const owner = await expireReservation(orders, await findEntity(orders, tenantId, hold.orderId));
    if (owner?.reservationState === "reserving" || owner?.reservationState === "reserved") active.push(hold);
  }
  return active;
}

function availableQuantity(item, holds) {
  const onHand = Number(item?.onHand);
  if (!Number.isFinite(onHand) || onHand <= 0) return 0;
  return Math.max(0, Math.floor(onHand) - holds.reduce((sum, hold) => sum + hold.quantity, 0));
}

async function sandboxAvailable(orders, tenantId, item) {
  if (!item) return 0;
  const stock = await getTableClient(STOCK_TABLE);
  const ledger = await findEntity(stock, tenantId, item.rowKey);
  return availableQuantity(item, await activeHolds(orders, tenantId, ledger));
}

async function reserveLine(orders, stock, inventory, order, line) {
  const tenantId = order.partitionKey;
  const itemId = line.inventoryItemId;
  const hold = { orderId: order.rowKey, quantity: line.quantity };
  for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt++) {
    if (!stillReserving(order)) return false;
    const [item, ledger] = await Promise.all([
      findEntity(inventory, tenantId, itemId),
      findEntity(stock, tenantId, itemId)
    ]);
    if (!item) return false;
    const active = await activeHolds(orders, tenantId, ledger);
    if (active.some(existing => existing.orderId === order.rowKey)) return true;
    if (availableQuantity(item, active) < line.quantity) return false;
    const fields = { holdsJson: JSON.stringify([...active, hold]) };
    if (ledger) {
      if (await updateEntityIfCurrent(stock, ledger, fields)) return true;
    } else {
      try {
        await stock.createEntity({ partitionKey: tenantId, rowKey: itemId, ...fields });
        return true;
      } catch (error) {
        if (error?.statusCode !== 409) throw error;
      }
    }
  }
  return false;
}

async function reserveOrderStock(orders, order, lines) {
  const [stock, inventory] = await Promise.all([getTableClient(STOCK_TABLE), getTableClient("inventoryitems")]);
  const sorted = [...lines].sort((first, second) => first.inventoryItemId.localeCompare(second.inventoryItemId));
  for (const line of sorted) {
    if (!await reserveLine(orders, stock, inventory, order, line)) return false;
  }
  return true;
}

async function clearOrderHolds(order) {
  const stock = await getTableClient(STOCK_TABLE);
  const { lines } = asObject(order.detailsJson);
  for (const line of lines || []) {
    for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt++) {
      const item = await findEntity(stock, order.partitionKey, line.inventoryItemId);
      if (!item) break;
      const holds = storedHolds(item);
      const remaining = holds.filter(hold => hold.orderId !== order.rowKey);
      if (remaining.length === holds.length ||
          await updateEntityIfCurrent(stock, item, { holdsJson: JSON.stringify(remaining) })) break;
    }
  }
}

async function releaseSandboxReservation(orders, order, fields = {}) {
  const released = await updateEntityIfCurrent(orders, order, { ...fields, reservationState: "released" });
  if (released) {
    // The order state releases availability even if removing the stale inventory entries needs a later pass.
    await clearOrderHolds(released).catch(() => {});
  }
  return released;
}

module.exports = {
  expiresAt, stillReserving, expireReservation, sandboxAvailable, reserveOrderStock, releaseSandboxReservation
};
