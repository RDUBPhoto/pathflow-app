const { getTableClient } = require("./auth");
const { updateEntityIfCurrent } = require("./table-client");
const { field, findEntity, InvalidInput, StorefrontConflict } = require("./exodus-storefront");
const { shopDate, isCalendarDate } = require("./exodus-shop-date");

const tableName = "exoduspromotions";

function codeValue(raw) {
  const code = field(raw, "Promo code", 32, true).toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9_-]{1,31}$/.test(code)) {
    throw new InvalidInput("Use 2–32 letters, numbers, dashes or underscores for the promo code.");
  }
  return code;
}

function dateValue(value, label) {
  const date = field(value, label, 10, true);
  if (!isCalendarDate(date)) {
    throw new InvalidInput(label + " must be a calendar date.");
  }
  return date;
}

function toPromotion(row) {
  return {
    code: row.rowKey, type: row.type, amount: row.amount,
    startsOn: row.startsOn, endsOn: row.endsOn, enabled: row.enabled === true
  };
}

async function listPromotions(tenantId) {
  const client = await getTableClient(tableName);
  const result = [];
  for await (const entity of client.listEntities({ queryOptions: { filter: `PartitionKey eq '${tenantId}'` } })) {
    result.push(toPromotion(entity));
  }
  return result.sort((first, second) => first.code.localeCompare(second.code));
}

async function savePromotion(tenantId, body) {
  const code = codeValue(body.code);
  const startsOn = dateValue(body.startsOn, "Start date");
  const endsOn = dateValue(body.endsOn, "End date");
  if (endsOn < startsOn) throw new InvalidInput("The end date must be on or after the start date.");
  const { type, amount } = body;
  if (!["percentage", "fixed"].includes(type) || !Number.isSafeInteger(amount) ||
      amount < 1 || amount > (type === "percentage" ? 10000 : 100000000)) {
    throw new InvalidInput("Enter one discount amount. The percentage must be at most 100%.");
  }
  const entity = { partitionKey: tenantId, rowKey: code, type, amount, startsOn, endsOn, enabled: body.enabled === true };
  const client = await getTableClient(tableName);
  if (body.editing === true) {
    const current = await findEntity(client, tenantId, code);
    if (!current || !await updateEntityIfCurrent(client, current, entity)) {
      throw new StorefrontConflict("This promo code changed. Reload it before editing again.");
    }
  } else {
    try {
      await client.createEntity(entity);
    } catch (error) {
      if (error?.statusCode !== 409) throw error;
      throw new InvalidInput("This promo code already exists. Open it to edit its dates or discount.");
    }
  }
  return toPromotion(entity);
}

async function discountFor(tenantId, rawCode, subtotalMinor, now = new Date()) {
  if (rawCode == null || rawCode === "") return { promoCode: "", discountMinor: 0 };
  const code = codeValue(rawCode);
  const client = await getTableClient(tableName);
  const promo = await findEntity(client, tenantId, code);
  const today = shopDate(now);
  if (!promo?.enabled || today < promo.startsOn || today > promo.endsOn) {
    throw new InvalidInput("That promo code is unavailable or outside its valid dates.");
  }
  const discount = promo.type === "percentage" ? Math.round(subtotalMinor * promo.amount / 10000) : promo.amount;
  return { promoCode: code, discountMinor: Math.min(discount, subtotalMinor) };
}

module.exports = { listPromotions, savePromotion, discountFor };
