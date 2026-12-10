const { asObject, getTableClient } = require("./auth");
const { field, findEntity, InvalidInput, StorefrontConflict } = require("./exodus-storefront");
const { updateEntityIfCurrent } = require("./table-client");
const { randomUUID } = require("node:crypto");

const TABLE = "exodusshippingrates";
const US_REGIONS = new Set(("AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO " +
  "MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY AS GU MP PR VI").split(" "));

function shippingId(value, label) {
  const id = field(value, label, 36, true).toLowerCase();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)) {
    throw new InvalidInput("Choose a valid " + label.toLowerCase() + ".");
  }
  return id;
}

function postalCode(value) {
  const zip = field(value, "ZIP code", 5, true);
  if (!/^\d{5}$/.test(zip)) throw new InvalidInput("Enter a five-digit US ZIP code.");
  return zip;
}

function rateFromEntity(row) {
  return {
    id: row.rowKey, name: row.name, amount: row.amount, enabled: row.enabled === true,
    prefixes: JSON.parse(row.prefixesJson), revision: row.revision
  };
}

async function listShippingRates(tenantId) {
  const client = await getTableClient(TABLE);
  const rates = [];
  for await (const row of client.listEntities({ queryOptions: { filter: `PartitionKey eq '${tenantId}'` } })) {
    rates.push(rateFromEntity(row));
  }
  return rates.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

async function saveShippingRate(tenantId, input) {
  const id = shippingId(input.id, "Rate ID");
  const name = field(input.name, "Rate name", 80, true);
  const amount = input.amount;
  if (!Number.isSafeInteger(amount) || amount < 0 || amount > 100000000) {
    throw new InvalidInput("Enter a rate from $0.00 through $1,000,000.00.");
  }
  if (!Array.isArray(input.prefixes) || input.prefixes.length < 1 || input.prefixes.length > 200 ||
      input.prefixes.some(prefix => typeof prefix !== "string" || !/^\d{3,5}$/.test(prefix))) {
    throw new InvalidInput("Enter up to 200 ZIP codes or prefixes of three to five digits.");
  }
  const prefixesJson = JSON.stringify([...new Set(input.prefixes)].sort());
  const client = await getTableClient(TABLE);
  const fields = { name, amount, prefixesJson, enabled: input.enabled === true };
  const changed = "This shipping rate changed. Reload Shipping before saving again.";
  if (input.revision) {
    const existing = await findEntity(client, tenantId, id);
    if (existing?.revision !== input.revision) throw new StorefrontConflict(changed);
    const saved = await updateEntityIfCurrent(client, existing, fields);
    if (!saved) throw new StorefrontConflict(changed);
    return rateFromEntity(saved);
  }
  const entity = { ...fields, partitionKey: tenantId, rowKey: id, revision: randomUUID() };
  try {
    await client.createEntity(entity);
  } catch (error) {
    if (error?.statusCode === 409) throw new StorefrontConflict(changed);
    throw error;
  }
  return rateFromEntity(entity);
}

async function shippingFor(tenantId, body, lines) {
  const eligible = lines.every(line => line.shippingEligible === true);
  const selectedId = body.shippingRateId ? shippingId(body.shippingRateId, "Rate ID") : "";
  const zip = body.postalCode || selectedId ? postalCode(body.postalCode) : "";
  const rates = zip && eligible ? (await listShippingRates(tenantId))
    .filter(rate => rate.enabled && rate.prefixes.some(prefix => zip.startsWith(prefix)))
    .map(({ id, name, amount }) => ({ id, name, amount }))
    .sort((a, b) => a.amount - b.amount || a.name.localeCompare(b.name)) : [];
  const selected = rates.find(rate => rate.id === selectedId);
  return { eligible, zip, rates, selected, unavailable: !!selectedId && !selected };
}

function shippingAddress(input, recipient, zip) {
  const address = asObject(input);
  const region = field(address.region, "State", 2, true).toUpperCase();
  if (!US_REGIONS.has(region)) throw new InvalidInput("Enter a valid two-letter US state or territory abbreviation.");
  return {
    recipient,
    line1: field(address.line1, "Street address", 160, true),
    line2: field(address.line2, "Apartment or suite", 80),
    city: field(address.city, "City", 100, true),
    region, postalCode: zip, country: "US"
  };
}

module.exports = { shippingId, listShippingRates, saveShippingRate, shippingFor, shippingAddress };
