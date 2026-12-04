const { TableClient, entityWriteTimestamp } = require("./table-client");
const { randomUUID } = require("crypto");

const text = value => String(value ?? "").trim();
const skuKey = value => text(value).toLowerCase();
const nameKey = value => skuKey(value).replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, " ");
const flag = value => [true, "true", 1, "1"].includes(value);
const isActive = vendor => ![false, "false", 0, "0"].includes(vendor.isActive);
const ids = values => Array.isArray(values) ? [...new Set(values.map(text).filter(Boolean))] : [];
function array(value, fallback = []) {
  if (Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

const DEFAULT_VENDORS = [
  ["motobilt", "Motobilt", "https://motobilt.com/", []],
  ["rough-country", "Rough Country", "https://www.roughcountry.com/", []],
  ["turn14", "Turn14", "https://www.turn14.com/", ["Turn 14", "Turn 14 Distribution", "Turn14 Distribution"]],
  ["meyer", "Meyer Distributing", "https://www.meyerdistributing.com/", ["Meyer", "Meyers", "Meyer's"]],
  ["northridge", "Northridge 4x4", "https://www.northridge4x4.com/", ["Northridge", "Northridge4x4", "Northridge 4 x 4"]]
];
const DEFAULT_BRANDS = [
  ["motobilt", "Motobilt", ["motobilt"], true],
  ["rough-country", "Rough Country", ["rough-country"], true],
  ["synergy", "Synergy", ["turn14", "meyer", "northridge"], false],
  ["rock-krawler", "Rock Krawler", ["northridge", "meyer", "turn14"], false],
  ["clayton-off-road", "Clayton Off Road", ["northridge"], false]
];

function sourcingError(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode, sourcing: true });
}

function readPartSourcing(entity) {
  return {
    brandId: text(entity.brandId),
    allowedVendorIds: array(entity.allowedVendorIdsJson, null),
    supplierSkus: array(entity.supplierSkusJson)
  };
}

function toBrand(row) {
  return {
    id: text(row.rowKey),
    name: text(row.name),
    allowedVendorIds: ids(array(row.allowedVendorIdsJson)),
    directOnly: flag(row.directOnly),
    manufacturerVendorId: text(row.manufacturerVendorId)
  };
}

async function sourcingTable(name) {
  const client = TableClient.fromConnectionString(process.env.STORAGE_CONNECTION_STRING, name);
  try { await client.createTable(); } catch (error) {
    if (error.statusCode !== 409) throw error;
  }
  return client;
}

async function listPartition(client, tenantId, extra = "") {
  const result = [];
  const partition = text(tenantId).replace(/'/g, "''");
  const iter = client.listEntities({ queryOptions: { filter: `PartitionKey eq '${partition}'${extra}` } });
  for await (const entity of iter) result.push(entity);
  return result;
}

async function loadSourcing(tenantId) {
  const brands = await sourcingTable("inventorybrands");
  const brandRows = (await listPartition(brands, tenantId)).map(toBrand);
  return {
    brands: new Map(brandRows.map(brand => [brand.id, brand])),
    vendors: new Map(brandRows.length
      ? (await listPartition(await sourcingTable("vendors"), tenantId)).map(vendor => [vendor.rowKey, vendor])
      : [])
  };
}

function effectiveSuppliers(part, policy) {
  if (!part.brandId) return [];
  const brand = policy.brands.get(part.brandId);
  if (!brand) return [];
  const active = brand.directOnly ? [brand.manufacturerVendorId] : brand.allowedVendorIds;
  return active
    .filter(id => brand.directOnly || part.allowedVendorIds == null || part.allowedVendorIds.includes(id))
    .map(id => policy.vendors.get(id))
    .filter(vendor => vendor && isActive(vendor))
    .map(vendor => ({
      id: vendor.rowKey,
      name: vendor.name,
      website: text(vendor.website),
      supplierSku: text(part.supplierSkus?.find(entry => entry.vendorId === vendor.rowKey)?.sku)
    }));
}

function partSourcingFields(body, policy) {
  const brandId = text(body.brandId);
  const brand = policy.brands.get(brandId);
  if (brandId && !brand) throw sourcingError("Choose a brand from this shop.");
  const allowed = !brand || brand.directOnly || body.allowedVendorIds == null ? null : ids(body.allowedVendorIds);
  if (allowed?.some(id => !brand.allowedVendorIds.includes(id))) {
    throw sourcingError("A part can only use suppliers allowed by its brand.");
  }
  const eligible = new Set(brand ? (brand.directOnly ? [brand.manufacturerVendorId] : (allowed ?? brand.allowedVendorIds)) : []);
  const skus = new Map();
  for (const entry of array(body.supplierSkus)) {
    const vendorId = text(entry?.vendorId);
    const sku = text(entry?.sku);
    if (sku && !eligible.has(vendorId)) throw sourcingError("Supplier SKUs must belong to an allowed supplier.");
    if (sku.length > 120) throw sourcingError("Supplier SKUs must be 120 characters or less.");
    if (sku) skus.set(vendorId, sku);
  }
  return {
    brandId,
    allowedVendorIdsJson: JSON.stringify(allowed),
    supplierSkusJson: JSON.stringify([...skus].map(([vendorId, sku]) => ({ vendorId, sku })))
  };
}

async function saveBrand(tenantId, input) {
  const client = await sourcingTable("inventorybrands");
  const vendors = await listPartition(await sourcingTable("vendors"), tenantId);
  const activeVendorIds = new Set(vendors.filter(isActive).map(vendor => vendor.rowKey));
  const name = text(input.name);
  if (!name || name.length > 100) throw sourcingError("Enter a brand name up to 100 characters.");
  const existing = (await listPartition(client, tenantId)).map(toBrand);
  const requestedId = text(input.id);
  if (requestedId && !existing.some(brand => brand.id === requestedId)) throw sourcingError("Brand not found in this shop.", 404);
  if (existing.some(brand => nameKey(brand.name) === nameKey(name) && brand.id !== requestedId)) {
    throw sourcingError("This brand already exists.", 409);
  }
  const directOnly = flag(input.directOnly);
  const manufacturerVendorId = directOnly ? text(input.manufacturerVendorId) : "";
  const allowedVendorIds = directOnly ? [manufacturerVendorId] : ids(input.allowedVendorIds);
  if (allowedVendorIds.some(id => !activeVendorIds.has(id))) throw sourcingError("Choose active suppliers from this shop.");
  const entity = {
    partitionKey: tenantId,
    rowKey: requestedId || randomUUID(),
    name,
    allowedVendorIdsJson: JSON.stringify(allowedVendorIds),
    directOnly,
    manufacturerVendorId
  };
  await client.upsertEntity(entity, "Merge");
  return toBrand(entity);
}

async function seedSourcingDefaults(tenantId) {
  const vendors = await sourcingTable("vendors");
  const brands = await sourcingTable("inventorybrands");
  const existingVendors = await listPartition(vendors, tenantId);
  const existingBrands = await listPartition(brands, tenantId);
  const vendorIds = new Map();
  const now = new Date().toISOString();
  for (const [key, name, website, aliases] of DEFAULT_VENDORS) {
    const current = [name, ...aliases].map(nameKey)
      .map(alias => existingVendors.find(vendor => nameKey(vendor.name) === alias)).find(Boolean);
    const id = current?.rowKey || `vendor-${key}`;
    if (!current) {
      await createIfAbsent(vendors, {
        partitionKey: tenantId, rowKey: id, name, normalizedName: nameKey(name), website,
        accountNumber: "", isActive: true, createdAt: now, updatedAt: now
      });
    } else if (!text(current.website)) {
      await updateSourcingFields(vendors, current, { website });
    }
    vendorIds.set(key, id);
  }
  for (const [key, name, supplierKeys, directOnly] of DEFAULT_BRANDS) {
    if (existingBrands.some(brand => nameKey(brand.name) === nameKey(name))) continue;
    const allowedVendorIds = supplierKeys.map(key => vendorIds.get(key));
    await createIfAbsent(brands, {
      partitionKey: tenantId, rowKey: `brand-${key}`, name,
      allowedVendorIdsJson: JSON.stringify(allowedVendorIds), directOnly,
      manufacturerVendorId: directOnly ? allowedVendorIds[0] : ""
    });
  }
}

async function createIfAbsent(client, entity) {
  try { await client.createEntity(entity); } catch (error) {
    if (error.statusCode !== 409) throw error;
  }
}

async function updateSourcingFields(client, entity, fields) {
  if (typeof client.replaceIfRevision === "function") {
    const saved = await client.replaceIfRevision(
      { ...entity, ...fields, revision: randomUUID() }, entity.revision, entityWriteTimestamp(entity)
    );
    if (!saved) throw sourcingError("This record changed. Reload it and try again.", 409);
    return;
  }
  await client.updateEntity(
    { partitionKey: entity.partitionKey, rowKey: entity.rowKey, ...fields },
    "Merge", { etag: entity.etag }
  );
}

async function findBySku(client, tenantId, sku) {
  const key = skuKey(sku);
  if (!key) return [];
  return (await listPartition(client, tenantId)).filter(row => skuKey(row.sku) === key);
}

async function getPart(client, tenantId, id) {
  try { return await client.getEntity(tenantId, id); } catch (error) {
    if (error.statusCode === 404) return null;
    throw error;
  }
}

function intersectSuppliers(groups) {
  if (!groups.length) return null;
  return groups[0].filter(vendor => groups.every(group => group.some(item => item.id === vendor.id)));
}

module.exports = {
  effectiveSuppliers, findBySku, getPart, intersectSuppliers, listPartition, loadSourcing,
  partSourcingFields, readPartSourcing, saveBrand, seedSourcingDefaults, skuKey,
  sourcingError, updateSourcingFields
};
