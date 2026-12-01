const { TableClient } = require("../_shared/table-client");
const { randomUUID } = require("crypto");
const { resolveTenantId, sanitizeTenantId } = require("../_shared/tenant");
const { requirePrincipal, isLocalDevelopmentRequest } = require("../_shared/auth");
const {
  effectiveSuppliers, findBySku, getPart, loadSourcing, partSourcingFields,
  readPartSourcing, saveBrand, seedSourcingDefaults, sourcingError, updateSourcingFields
} = require("../_shared/inventory-sourcing");

const INVENTORY_TABLE = "inventoryitems";
const NEEDS_TABLE = "inventoryneeds";
const CONNECTORS_TABLE = "inventoryconnectors";

const DEFAULT_CONNECTORS = [
  {
    id: "nexpart",
    provider: "WHI / Nexpart",
    segment: "Aftermarket",
    status: "planned",
    note: "Use WHI/Nexpart credentials to enable live catalog and ordering."
  },
  {
    id: "oreilly",
    provider: "O'Reilly Auto Parts",
    segment: "Aftermarket",
    status: "not-connected",
    note: "Partner/API access required."
  },
  {
    id: "autozone",
    provider: "AutoZone",
    segment: "Aftermarket",
    status: "not-connected",
    note: "Partner/API access required."
  },
  {
    id: "napa",
    provider: "NAPA",
    segment: "Aftermarket",
    status: "not-connected",
    note: "Often integrated through B2B parts networks."
  },
  {
    id: "ford",
    provider: "Ford",
    segment: "OEM",
    status: "partner-only",
    note: "Dealer credentials/integration required."
  },
  {
    id: "mopar",
    provider: "Mopar (Chrysler, Dodge, Jeep, Ram)",
    segment: "OEM",
    status: "partner-only",
    note: "Dealer credentials/integration required."
  },
  {
    id: "toyota",
    provider: "Toyota",
    segment: "OEM",
    status: "partner-only",
    note: "Dealer credentials/integration required."
  }
];
const MAX_TABLE_TRANSACTION_ACTIONS = 100;

function asString(value) {
  return value == null ? "" : String(value).trim();
}

function asNumber(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function asBool(value) {
  return value === true || value === "true" || value === 1 || value === "1";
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

function isPresent(value) {
  return asString(value) !== "";
}

function normalizeKey(value) {
  return asString(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function normalizedSku(value) {
  return asString(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "")
    .trim();
}

function parseNumberInput(value, fallback = 0) {
  if (typeof value === "number") return Number.isFinite(value) ? value : fallback;
  const raw = asString(value);
  if (!raw) return fallback;
  const cleaned = raw.replace(/[$,%\s]/g, "").replace(/,/g, "");
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) ? parsed : fallback;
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

async function getTableClient(tableName) {
  const conn = asString(process.env.STORAGE_CONNECTION_STRING);
  if (!conn) throw new Error("Missing STORAGE_CONNECTION_STRING");
  const client = TableClient.fromConnectionString(conn, tableName);
  try {
    await client.createTable();
  } catch (_) {}
  return client;
}

function toInventoryItem(entity) {
  return {
    tenantId: asString(entity.partitionKey),
    id: asString(entity.rowKey),
    name: asString(entity.name),
    sku: asString(entity.sku),
    ...readPartSourcing(entity),
    vendorId: asString(entity.vendorId),
    vendor: asString(entity.vendor),
    category: asString(entity.category),
    unit: asString(entity.unit),
    accountCode: asString(entity.accountCode),
    purchaseAccountCode: asString(entity.purchaseAccountCode),
    salesTaxCode: asString(entity.salesTaxCode),
    purchaseTaxCode: asString(entity.purchaseTaxCode),
    discountPercent: asNumber(entity.discountPercent),
    cost: asNumber(entity.cost),
    price: asNumber(entity.price),
    onHand: asNumber(entity.onHand),
    reorderAt: asNumber(entity.reorderAt),
    onOrder: asNumber(entity.onOrder),
    unitCost: asNumber(entity.unitCost),
    lastUpdated: asString(entity.lastUpdated) || asString(entity.updatedAt),
    createdAt: asString(entity.createdAt),
    updatedAt: asString(entity.updatedAt)
  };
}

const LEGACY_TENANT_ALIASES = {
  "primary-location": ["main", "local-dev", "pathflow-app"],
  "main": ["primary-location", "local-dev", "pathflow-app"],
  "local-dev": ["primary-location", "main", "pathflow-app"],
  "pathflow-app": ["primary-location", "main", "local-dev"]
};

function readHeaderValue(headers, key) {
  if (!headers || typeof headers !== "object") return "";
  const direct = headers[key];
  if (direct != null) return asString(direct);
  const lowerKey = String(key || "").toLowerCase();
  for (const [name, value] of Object.entries(headers)) {
    if (String(name || "").toLowerCase() !== lowerKey) continue;
    return asString(value);
  }
  return "";
}

function tenantFromEmail(value) {
  const email = asString(value).toLowerCase();
  const at = email.lastIndexOf("@");
  if (at < 0) return "";
  const domain = email.slice(at + 1);
  if (!domain || domain.includes("localhost")) return "";
  const root = domain.split(".")[0] || "";
  return sanitizeTenantId(root);
}

function tenantReadCandidates(req, tenantId) {
  const primary = asString(tenantId);
  if (!isLocalDevelopmentRequest(req)) return [primary];
  const defaultTenant = sanitizeTenantId(asString(process.env.DEFAULT_TENANT_ID));
  const aliases = LEGACY_TENANT_ALIASES[primary] || [];
  const devEmail = readHeaderValue(req && req.headers, "x-dev-user-email");
  const principalEmail =
    readHeaderValue(req && req.headers, "x-ms-client-principal-name")
    || readHeaderValue(req && req.headers, "x-ms-client-principal-idp")
    || readHeaderValue(req && req.headers, "x-ms-client-principal-userid");
  const devEmailTenant = tenantFromEmail(devEmail);
  const principalEmailTenant = tenantFromEmail(principalEmail);

  return Array.from(
    new Set([primary, defaultTenant, devEmailTenant, principalEmailTenant, ...aliases].filter(Boolean))
  );
}

async function findEntityInAnyTenant(client, tenantIds, rowKey) {
  const key = asString(rowKey);
  if (!key) return null;
  for (const tenantId of tenantIds) {
    try {
      const entity = await client.getEntity(tenantId, key);
      if (entity) return { tenantId, entity };
    } catch (_) {}
  }
  return null;
}

function normalizeNeedStatus(raw) {
  const value = asString(raw).toLowerCase();
  if (value === "ordered") return "ordered";
  if (value === "po-draft") return "po-draft";
  if (value === "received") return "received";
  if (value === "cancelled") return "cancelled";
  return "needs-order";
}

function normalizeJobPartStatus(raw, fallbackNeedStatus) {
  const value = asString(raw).toLowerCase();
  if (value === "quoted") return "quoted";
  if (value === "ordered" || value === "po-draft") return "ordered";
  if (value === "received") return "received";
  if (value === "pulled") return "pulled";
  if (value === "installed") return "installed";
  if (value === "returned" || value === "cancelled" || value === "canceled") return "returned";
  if (value === "backordered" || value === "back-order" || value === "back order") return "backordered";

  const needStatus = normalizeNeedStatus(fallbackNeedStatus);
  if (needStatus === "ordered" || needStatus === "po-draft") return "ordered";
  if (needStatus === "received") return "received";
  if (needStatus === "cancelled") return "returned";
  return "quoted";
}

function toNeed(entity) {
  const status = normalizeNeedStatus(entity.status);
  const qtyNeeded = asNumber(entity.qtyNeeded, asNumber(entity.qty, 1));
  return {
    id: asString(entity.rowKey),
    jobId: asString(entity.jobId),
    jobNumber: asString(entity.jobNumber),
    relatedScheduleId: asString(entity.relatedScheduleId),
    relatedWorkItemId: asString(entity.relatedWorkItemId),
    relatedQuoteId: asString(entity.relatedQuoteId),
    relatedInvoiceId: asString(entity.relatedInvoiceId),
    relatedInvoiceLineItemId: asString(entity.relatedInvoiceLineItemId),
    relatedInventoryItemId: asString(entity.relatedInventoryItemId),
    sourceType: asString(entity.sourceType) || "schedule",
    sourceId: asString(entity.sourceId),
    scheduleStart: asString(entity.scheduleStart),
    scheduleEnd: asString(entity.scheduleEnd),
    resource: asString(entity.resource),
    customerId: asString(entity.customerId) || null,
    customerName: asString(entity.customerName) || null,
    vehicle: asString(entity.vehicle),
    partName: asString(entity.partName),
    description: asString(entity.description) || asString(entity.note),
    sku: asString(entity.sku),
    qty: qtyNeeded,
    qtyNeeded,
    qtyOrdered: asNumber(entity.qtyOrdered, 0),
    qtyReceived: asNumber(entity.qtyReceived, 0),
    qtyPulled: asNumber(entity.qtyPulled, 0),
    qtyInstalled: asNumber(entity.qtyInstalled, 0),
    cost: asNumber(entity.cost, 0),
    markup: asNumber(entity.markup, 0),
    customerPrice: asNumber(entity.customerPrice, 0),
    vendorId: asString(entity.vendorId),
    vendorHint: asString(entity.vendorHint),
    note: asString(entity.note),
    status,
    jobPartStatus: normalizeJobPartStatus(entity.jobPartStatus, status),
    purchaseOrderId: asString(entity.purchaseOrderId) || null,
    createdAt: asString(entity.createdAt),
    updatedAt: asString(entity.updatedAt)
  };
}

function toConnector(entity) {
  const status = asString(entity.status).toLowerCase();
  return {
    id: asString(entity.rowKey),
    provider: asString(entity.provider),
    segment: asString(entity.segment),
    status: status || "not-connected",
    note: asString(entity.note),
    enabled: asBool(entity.enabled),
    configured: asBool(entity.configured),
    lastCheckedAt: asString(entity.lastCheckedAt) || null,
    lastError: asString(entity.lastError) || null,
    updatedAt: asString(entity.updatedAt) || null
  };
}

function parseProviderItems(payload) {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== "object") return [];
  if (Array.isArray(payload.items)) return payload.items;
  if (Array.isArray(payload.results)) return payload.results;
  if (Array.isArray(payload.products)) return payload.products;
  if (Array.isArray(payload.data)) return payload.data;
  if (payload.data && Array.isArray(payload.data.items)) return payload.data.items;
  return [];
}

function normalizeNexpartSearchResults(payload) {
  const rawItems = parseProviderItems(payload);
  return rawItems
    .slice(0, 40)
    .map((item, index) => {
      const obj = item && typeof item === "object" ? item : {};
      const partNumber = asString(
        obj.partNumber || obj.part_no || obj.partNo || obj.sku || obj.part || obj.mfrPartNumber
      );
      const description = asString(obj.description || obj.name || obj.title || obj.partDescription);
      const brand = asString(obj.brand || obj.manufacturer || obj.mfr || obj.make);
      const supplier = asString(obj.supplier || obj.vendor || obj.store || obj.warehouse);
      const availability = asString(
        obj.availability || obj.qtyAvailable || obj.quantityAvailable || obj.stock || obj.quantity
      );
      const price = asNumber(
        obj.price || obj.unitPrice || obj.listPrice || obj.salePrice || obj.cost,
        NaN
      );

      return {
        id: asString(obj.id || obj.key || obj.itemId) || `nexpart-${index}`,
        partNumber,
        description,
        brand,
        supplier,
        availability: availability || null,
        price: Number.isFinite(price) ? price : null,
        raw: obj
      };
    })
    .filter(item => item.partNumber || item.description);
}

function getNexpartConfig() {
  const baseUrl = asString(process.env.NEXPART_API_BASE_URL || process.env.WHI_API_BASE_URL);
  const apiKey = asString(process.env.NEXPART_API_KEY || process.env.WHI_API_KEY);
  const bearerToken = asString(process.env.NEXPART_BEARER_TOKEN || process.env.WHI_BEARER_TOKEN);
  const account = asString(process.env.NEXPART_ACCOUNT || process.env.WHI_ACCOUNT);
  const searchPath = asString(process.env.NEXPART_SEARCH_PATH) || "/search";
  const pingPath = asString(process.env.NEXPART_PING_PATH) || searchPath;
  const enabledRaw = asString(process.env.NEXPART_ENABLED).toLowerCase();
  const enabled = enabledRaw ? enabledRaw === "true" || enabledRaw === "1" : !!baseUrl;
  const configured = !!baseUrl && (!!apiKey || !!bearerToken);
  return {
    provider: "nexpart",
    enabled,
    configured,
    baseUrl,
    searchPath,
    pingPath,
    account,
    hasApiKey: !!apiKey,
    hasBearerToken: !!bearerToken,
    readyForLive: enabled && configured,
    apiKey,
    bearerToken
  };
}

async function callNexpart(config, params) {
  if (!config.enabled) {
    throw new Error("Nexpart connector is disabled. Set NEXPART_ENABLED=true.");
  }
  if (!config.readyForLive) {
    throw new Error("Nexpart connector is not configured. Set NEXPART_API_BASE_URL and auth credentials.");
  }

  const path = asString(params.path || config.searchPath);
  const query = new URLSearchParams();
  if (config.account) query.set("account", config.account);
  for (const [key, value] of Object.entries(params.query || {})) {
    const clean = asString(value);
    if (!clean) continue;
    query.set(key, clean);
  }
  const url = `${config.baseUrl.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}${query.toString() ? `?${query.toString()}` : ""}`;

  const headers = {
    Accept: "application/json"
  };
  if (config.apiKey) {
    headers["x-api-key"] = config.apiKey;
    headers["x-user-key"] = config.apiKey;
  }
  if (config.bearerToken) {
    headers.Authorization = `Bearer ${config.bearerToken}`;
  }

  const response = await fetch(url, {
    method: params.method || "GET",
    headers
  });
  const text = await response.text();
  let payload = {};
  try {
    payload = text ? JSON.parse(text) : {};
  } catch (_) {
    payload = { raw: text };
  }
  if (!response.ok) {
    const detail = asString(payload.error || payload.message || payload.detail || text || response.statusText);
    throw new Error(`Nexpart request failed (${response.status}): ${detail || "Unknown provider response."}`);
  }
  return {
    status: response.status,
    payload
  };
}

function byUpdatedDesc(a, b) {
  const ta = Date.parse(asString(a.updatedAt || a.lastUpdated || a.createdAt));
  const tb = Date.parse(asString(b.updatedAt || b.lastUpdated || b.createdAt));
  if (Number.isFinite(ta) && Number.isFinite(tb)) return tb - ta;
  if (Number.isFinite(tb)) return 1;
  if (Number.isFinite(ta)) return -1;
  return asString(a.id).localeCompare(asString(b.id));
}

function byScheduleStartAsc(a, b) {
  const ta = Date.parse(asString(a.scheduleStart || a.createdAt));
  const tb = Date.parse(asString(b.scheduleStart || b.createdAt));
  if (Number.isFinite(ta) && Number.isFinite(tb)) return ta - tb;
  if (Number.isFinite(tb)) return 1;
  if (Number.isFinite(ta)) return -1;
  return asString(a.id).localeCompare(asString(b.id));
}

function buildSummary(items, needs) {
  const lowStockCount = items.filter(item => item.onHand <= item.reorderAt).length;
  const totalOnHand = items.reduce((sum, item) => sum + asNumber(item.onHand), 0);
  const totalOnOrder = items.reduce((sum, item) => sum + asNumber(item.onOrder), 0);
  const totalInventoryValue = items.reduce((sum, item) => sum + (asNumber(item.onHand) * asNumber(item.unitCost)), 0);
  const pendingNeeds = needs.filter(item => item.status === "needs-order" || item.status === "po-draft").length;
  return {
    lowStockCount,
    totalOnHand,
    totalOnOrder,
    totalInventoryValue,
    pendingNeeds
  };
}

function buildInventoryLookup(items) {
  const bySku = new Map();
  const byNameVendor = new Map();
  const byName = new Map();
  for (const item of Array.isArray(items) ? items : []) {
    addInventoryLookupItem({ bySku, byNameVendor, byName }, item);
  }
  return { bySku, byNameVendor, byName };
}

function addInventoryLookupItem(lookup, item) {
  if (!lookup || !item) return;
  const sku = normalizedSku(item.sku);
  if (sku) lookup.bySku.set(sku, item);
  const name = normalizeKey(item.name);
  if (!name) return;
  if (!lookup.byName.has(name)) lookup.byName.set(name, item);
  const vendor = normalizeKey(item.vendor);
  if (vendor) lookup.byNameVendor.set(`${name}|${vendor}`, item);
}

function findExistingInventoryItem(lookup, row) {
  const sku = normalizedSku(row && row.sku);
  if (sku && lookup && lookup.bySku.has(sku)) {
    return lookup.bySku.get(sku);
  }

  const name = normalizeKey(row && row.name);
  if (!name || !lookup) return null;
  const vendor = normalizeKey(row && row.vendor);
  if (vendor) {
    const byNameVendor = lookup.byNameVendor.get(`${name}|${vendor}`);
    if (byNameVendor) return byNameVendor;
  }
  return lookup.byName.get(name) || null;
}

async function executeInventoryUpserts(client, operations, errors) {
  if (!Array.isArray(operations) || !operations.length) {
    return { created: 0, updated: 0 };
  }

  let created = 0;
  let updated = 0;

  for (let i = 0; i < operations.length; i += MAX_TABLE_TRANSACTION_ACTIONS) {
    const chunk = operations.slice(i, i + MAX_TABLE_TRANSACTION_ACTIONS);
    const actions = chunk.map(op => ["upsert", op.entity, "Merge"]);
    try {
      await client.submitTransaction(actions);
      for (const op of chunk) {
        if (op.mode === "create") {
          created += 1;
        } else {
          updated += 1;
        }
      }
    } catch (_) {
      for (const op of chunk) {
        try {
          await client.upsertEntity(op.entity, "Merge");
          if (op.mode === "create") {
            created += 1;
          } else {
            updated += 1;
          }
        } catch (error) {
          errors.push({
            index: op.index,
            error: asString(error && error.message) || "Import row failed."
          });
        }
      }
    }
  }

  return { created, updated };
}

async function ensureDefaultConnectors(client, tenantId) {
  const existing = [];
  const existingById = new Map();
  const iter = client.listEntities({ queryOptions: { filter: `PartitionKey eq '${escapedFilterValue(tenantId)}'` } });
  for await (const entity of iter) {
    const connector = toConnector(entity);
    if (!connector.id) continue;
    existing.push(connector);
    existingById.set(connector.id, connector);
  }

  const now = new Date().toISOString();
  for (const seed of DEFAULT_CONNECTORS) {
    if (existingById.has(seed.id)) continue;
    await client.upsertEntity(
      {
        partitionKey: tenantId,
        rowKey: seed.id,
        provider: seed.provider,
        segment: seed.segment,
        status: seed.status,
        note: seed.note,
        enabled: false,
        configured: false,
        updatedAt: now
      },
      "Merge"
    );
    existingById.set(seed.id, {
      ...seed,
      enabled: false,
      configured: false,
      lastCheckedAt: null,
      lastError: null,
      updatedAt: now
    });
  }

  return Array.from(existingById.values()).sort((a, b) => asString(a.provider).localeCompare(asString(b.provider)));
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
    const inventoryClient = await getTableClient(INVENTORY_TABLE);
    const needsClient = await getTableClient(NEEDS_TABLE);
    const connectorsClient = await getTableClient(CONNECTORS_TABLE);
    const nexpart = getNexpartConfig();

    if (method === "GET") {
      const scope = queryParam(req, "scope").toLowerCase();
      const statusFilter = queryParam(req, "status").toLowerCase();

      const brandId = queryParam(req, "brandId");
      const allowedVendorId = queryParam(req, "allowedVendorId");
      const sourcingFilter = scope === "items" && (brandId || allowedVendorId);
      const tenantIds = sourcingFilter ? [tenantId] : tenantReadCandidates(req, tenantId);
      const listItems = async () => {
        const outByKey = new Map();
        const outByNaturalKey = new Map();
        for (const activeTenant of tenantIds) {
          try {
            const iter = inventoryClient.listEntities({ queryOptions: { filter: `PartitionKey eq '${escapedFilterValue(activeTenant)}'` } });
            for await (const entity of iter) {
              const item = toInventoryItem(entity);
              const key = `${asString(item.tenantId)}\t${asString(item.id)}`;
              if (outByKey.has(key)) continue;
              outByKey.set(key, item);

              const naturalKey = `${normalizedSku(item.sku)}::${normalizeKey(item.name)}::${normalizeKey(item.vendor)}`;
              const listKey = sourcingFilter ? key : naturalKey;
              if (!outByNaturalKey.has(listKey)) {
                outByNaturalKey.set(listKey, item);
              }
            }
          } catch (error) {
            if (sourcingFilter) throw error;
            if (context && typeof context.log === "function") {
              context.log(`[inventory] skipping tenant candidate '${activeTenant}' during listItems: ${error && error.message ? error.message : error}`);
            }
          }
        }
        const out = Array.from(outByNaturalKey.values());
        out.sort((a, b) => asString(a.name).localeCompare(asString(b.name)));
        return out;
      };

      const listNeeds = async () => {
        const out = [];
        for (const activeTenant of tenantIds) {
          try {
            const filter = statusFilter
              ? `PartitionKey eq '${escapedFilterValue(activeTenant)}' and status eq '${escapedFilterValue(statusFilter)}'`
              : `PartitionKey eq '${escapedFilterValue(activeTenant)}'`;
            const iter = needsClient.listEntities({ queryOptions: { filter } });
            for await (const entity of iter) out.push(toNeed(entity));
          } catch (error) {
            if (context && typeof context.log === "function") {
              context.log(`[inventory] skipping tenant candidate '${activeTenant}' during listNeeds: ${error && error.message ? error.message : error}`);
            }
          }
        }
        out.sort(byScheduleStartAsc);
        return out;
      };

      if (scope === "items") {
        let items = await listItems();
        if (brandId) items = items.filter(item => item.brandId === brandId);
        if (allowedVendorId) {
          const policy = await loadSourcing(tenantId);
          items = items.filter(item => effectiveSuppliers(item, policy).some(vendor => vendor.id === allowedVendorId));
        }
        context.res = json(200, { ok: true, scope, items });
        return;
      }
      if (scope === "brands") {
        const policy = await loadSourcing(tenantId);
        const brands = [...policy.brands.values()].sort((a, b) => a.name.localeCompare(b.name));
        context.res = json(200, { ok: true, brands });
        return;
      }
      if (scope === "sourcing") {
        const itemId = queryParam(req, "itemId");
        const sku = queryParam(req, "sku");
        if (!itemId && !sku) throw sourcingError("Enter a catalog SKU or select a part.");
        const matches = itemId
          ? [await getPart(inventoryClient, tenantId, itemId)].filter(Boolean)
          : await findBySku(inventoryClient, tenantId, sku);
        if (!matches.length) throw sourcingError("No matching part in this shop's catalog.", 404);
        if (matches.length > 1) throw sourcingError("More than one part has this SKU. Open sourcing from the part row instead.", 409);
        const item = toInventoryItem(matches[0]);
        const policy = await loadSourcing(tenantId);
        const brand = policy.brands.get(item.brandId) ?? null;
        const suppliers = effectiveSuppliers(item, policy);
        context.res = json(200, { ok: true, item, brand, suppliers, needsSetup: suppliers.length === 0 });
        return;
      }
      if (scope === "needs") {
        context.res = json(200, { ok: true, scope, needs: await listNeeds() });
        return;
      }
      if (scope === "connectors") {
        const connectors = await ensureDefaultConnectors(connectorsClient, tenantId);
        context.res = json(200, {
          ok: true,
          scope,
          nexpart: {
            ...nexpart,
            apiKey: undefined,
            bearerToken: undefined
          },
          connectors
        });
        return;
      }
      if (scope === "nexpart") {
        context.res = json(200, {
          ok: true,
          scope,
          nexpart: {
            ...nexpart,
            apiKey: undefined,
            bearerToken: undefined
          }
        });
        return;
      }

      const items = await listItems();
      const needs = await listNeeds();
      const connectors = await ensureDefaultConnectors(connectorsClient, tenantId);
      context.res = json(200, {
        ok: true,
        items,
        needs,
        connectors,
        summary: buildSummary(items, needs),
        nexpart: {
          ...nexpart,
          apiKey: undefined,
          bearerToken: undefined
        }
      });
      return;
    }

    if (method !== "POST") {
      context.res = json(405, { error: "Method not allowed" });
      return;
    }

    const op = asString(body.op || body.operation || body.action).toLowerCase();

    if (op === "save-brand" || op === "seed-sourcing-defaults") {
      if (!(principal.userRoles || []).includes("admin")) throw sourcingError("Shop admin access is required.", 403);
      if (op === "save-brand") {
        context.res = json(200, { ok: true, brand: await saveBrand(tenantId, body) });
      } else {
        await seedSourcingDefaults(tenantId);
        context.res = json(200, { ok: true });
      }
      return;
    }

    if (op === "bulk-set-brand") {
      const itemIds = [...new Set(asArray(body.itemIds).map(asString).filter(Boolean))];
      if (!itemIds.length || itemIds.length > 100) throw sourcingError("Select between 1 and 100 parts per batch.");
      const policy = await loadSourcing(tenantId);
      const fields = partSourcingFields({ brandId: body.brandId }, policy);
      const items = [];
      const errors = [];
      for (let i = 0; i < itemIds.length; i += 8) {
        await Promise.all(itemIds.slice(i, i + 8).map(async id => {
          try {
            const entity = await getPart(inventoryClient, tenantId, id);
            if (!entity) throw sourcingError("Part is not in this shop's catalog.");
            if (asString(entity.brandId) !== fields.brandId) await updateSourcingFields(inventoryClient, entity, fields);
            items.push(toInventoryItem(asString(entity.brandId) === fields.brandId ? entity : { ...entity, ...fields }));
          } catch (error) {
            errors.push({ id, error: error.sourcing ? error.message : "Could not update this part. Reload and try again." });
          }
        }));
      }
      context.res = json(200, { ok: true, items, errors });
      return;
    }

    if (op === "set-part-sourcing") {
      const id = asString(body.id);
      const entity = id ? await getPart(inventoryClient, tenantId, id) : null;
      if (!entity) throw sourcingError("Part is not in this shop's catalog.", 404);
      const fields = partSourcingFields(asObject(body.sourcing), await loadSourcing(tenantId));
      await updateSourcingFields(inventoryClient, entity, fields);
      context.res = json(200, { ok: true, item: toInventoryItem({ ...entity, ...fields }) });
      return;
    }

    if (op === "upsertitem" || op === "upsert-item") {
      const requestedId = asString(body.id);
      const id = requestedId || randomUUID();
      const readTenants = tenantReadCandidates(req, tenantId);
      const existingInTenant = requestedId
        ? await findEntityInAnyTenant(inventoryClient, readTenants, requestedId)
        : null;
      const writeTenantId = asString(existingInTenant && existingInTenant.tenantId) || tenantId;
      let sourcingFields = {};
      if (Object.prototype.hasOwnProperty.call(body, "sourcing")) {
        if (writeTenantId !== tenantId) throw sourcingError("Sourcing can only be edited in this shop's catalog.");
        sourcingFields = partSourcingFields(asObject(body.sourcing), await loadSourcing(tenantId));
      }
      const now = new Date().toISOString();
      const name = asString(body.name || body.description);
      const sku = asString(body.sku || body.partLaborCode || body.itemCode);
      if (!name && !sku) {
        context.res = json(400, { error: "name or sku is required." });
        return;
      }

      const rawOnHand = body.onHand != null ? body.onHand : body.freeStock;
      const rawUnitCost = body.unitCost != null
        ? body.unitCost
        : (body.price != null ? body.price : body.cost);

      const entity = {
        partitionKey: writeTenantId,
        rowKey: id,
        name,
        sku,
        vendorId: asString(body.vendorId),
        vendor: asString(body.vendor || body.mainSupplier),
        category: asString(body.category),
        unit: asString(body.unit),
        accountCode: asString(body.accountCode || body.salesAccountCode),
        purchaseAccountCode: asString(body.purchaseAccountCode || body.purchasesAccountCode),
        salesTaxCode: asString(body.salesTaxCode),
        purchaseTaxCode: asString(body.purchaseTaxCode || body.purchasesTaxCode),
        discountPercent: asNumber(body.discountPercent),
        cost: asNumber(body.cost),
        price: asNumber(body.price),
        onHand: asNumber(rawOnHand),
        reorderAt: asNumber(body.reorderAt),
        onOrder: asNumber(body.onOrder),
        unitCost: asNumber(rawUnitCost),
        lastUpdated: now,
        updatedAt: now,
        ...sourcingFields
      };
      if (!asString(body.createdAt)) {
        entity.createdAt = now;
      } else {
        entity.createdAt = asString(body.createdAt);
      }

      await inventoryClient.upsertEntity(entity, "Merge");
      context.res = json(200, { ok: true, item: toInventoryItem({ ...existingInTenant?.entity, ...entity }) });
      return;
    }

    if (op === "import" || op === "importitems" || op === "import-items") {
      const rows = asArray(body.rows);
      if (!rows.length) {
        context.res = json(400, { error: "rows is required." });
        return;
      }

      const existingItems = [];
      for (const activeTenant of tenantReadCandidates(req, tenantId)) {
        try {
          const iter = inventoryClient.listEntities({ queryOptions: { filter: `PartitionKey eq '${escapedFilterValue(activeTenant)}'` } });
          for await (const entity of iter) {
            existingItems.push(toInventoryItem(entity));
          }
        } catch (error) {
          if (context && typeof context.log === "function") {
            context.log(`[inventory] skipping tenant candidate '${activeTenant}' during import lookup: ${error && error.message ? error.message : error}`);
          }
        }
      }
      const lookup = buildInventoryLookup(existingItems);

      let skipped = 0;
      const errors = [];
      const operationsByRowKey = new Map();

      for (let i = 0; i < rows.length; i += 1) {
        const source = asObject(rows[i]);
        try {
          const name = asString(
            source.description || source.name || source.partName || source.detailedDescription
          );
          const sku = asString(
            source.partLaborCode ||
            source.sku ||
            source.partNumber ||
            source.partNo ||
            source.itemCode ||
            source.baseVariantCode ||
            source.rawVariantCode ||
            source.variantCode
          );
          const vendor = asString(
            source.mainSupplier ||
            source.vendor ||
            source.supplier ||
            source.manufacturer ||
            source.metaProduct
          );
          const category = asString(source.category || source.categoryList || source.department || source.type);
          const unit = asString(source.unit);
          const accountCode = asString(source.accountCode || source.salesAccountCode);
          const purchaseAccountCode = asString(source.purchaseAccountCode || source.purchasesAccountCode);
          const salesTaxCode = asString(source.salesTaxCode);
          const purchaseTaxCode = asString(source.purchaseTaxCode || source.purchasesTaxCode);

          const rawOnHand = source.freeStock != null
            ? source.freeStock
            : (source.onHand != null ? source.onHand : source.current);
          const rawReorderAt = source.reorderAt != null
            ? source.reorderAt
            : (source.minReorder != null ? source.minReorder : (source.reorderLevel != null ? source.reorderLevel : source.reorderPoint));
          const rawOnOrder = source.onOrder;
          const rawDiscountPercent = source.discountPercent != null ? source.discountPercent : source.discount;
          const rawCost = source.cost != null
            ? source.cost
            : (source.averageCost != null ? source.averageCost : source.costPrice);
          const rawPrice = source.price != null
            ? source.price
            : (source.unitPrice != null ? source.unitPrice : source.purchasePrice);
          const rawUnitCost = source.unitCost != null
            ? source.unitCost
            : (rawPrice != null ? rawPrice : rawCost);

          const hasOnHand = isPresent(rawOnHand);
          const hasReorderAt = isPresent(rawReorderAt);
          const hasOnOrder = isPresent(rawOnOrder);
          const hasDiscountPercent = isPresent(rawDiscountPercent);
          const hasCost = isPresent(rawCost);
          const hasPrice = isPresent(rawPrice);
          const hasUnitCost = isPresent(rawUnitCost);
          const onHand = parseNumberInput(rawOnHand, 0);
          const reorderAt = parseNumberInput(rawReorderAt, 0);
          const onOrder = parseNumberInput(rawOnOrder, 0);
          const discountPercent = parseNumberInput(rawDiscountPercent, 0);
          const cost = parseNumberInput(rawCost, 0);
          const price = parseNumberInput(rawPrice, 0);
          const unitCost = parseNumberInput(rawUnitCost, 0);

          if (!name && !sku) {
            skipped += 1;
            continue;
          }

          const now = new Date().toISOString();
          const existing = findExistingInventoryItem(lookup, {
            name,
            sku,
            vendor
          });

          if (!existing) {
            const rowKey = randomUUID();
            const entity = {
              partitionKey: tenantId,
              rowKey,
              name: name || sku,
              sku,
              vendor,
              vendorId: asString(source.vendorId),
              category,
              unit,
              accountCode,
              purchaseAccountCode,
              salesTaxCode,
              purchaseTaxCode,
              discountPercent,
              cost,
              price,
              onHand,
              reorderAt,
              onOrder,
              unitCost,
              lastUpdated: now,
              createdAt: now,
              updatedAt: now
            };
            const createdItem = toInventoryItem(entity);
            existingItems.push(createdItem);
            addInventoryLookupItem(lookup, createdItem);
            operationsByRowKey.set(rowKey, {
              index: i,
              mode: "create",
              entity
            });
            continue;
          }

          const patch = {
            partitionKey: asString(existing.tenantId) || tenantId,
            rowKey: existing.id,
            updatedAt: now,
            lastUpdated: now
          };

          if (name && !asString(existing.name)) patch.name = name;
          if (sku && !asString(existing.sku)) patch.sku = sku;
          if (vendor && !asString(existing.vendor)) patch.vendor = vendor;
          if (source.vendorId && !asString(existing.vendorId)) patch.vendorId = asString(source.vendorId);
          if (category && !asString(existing.category)) patch.category = category;
          if (unit && !asString(existing.unit)) patch.unit = unit;
          if (accountCode && !asString(existing.accountCode)) patch.accountCode = accountCode;
          if (purchaseAccountCode && !asString(existing.purchaseAccountCode)) patch.purchaseAccountCode = purchaseAccountCode;
          if (salesTaxCode && !asString(existing.salesTaxCode)) patch.salesTaxCode = salesTaxCode;
          if (purchaseTaxCode && !asString(existing.purchaseTaxCode)) patch.purchaseTaxCode = purchaseTaxCode;
          if (hasDiscountPercent) patch.discountPercent = discountPercent;
          if (hasCost) patch.cost = cost;
          if (hasPrice) patch.price = price;
          if (hasOnHand) patch.onHand = onHand;
          if (hasReorderAt) patch.reorderAt = reorderAt;
          if (hasOnOrder) patch.onOrder = onOrder;
          if (hasUnitCost) patch.unitCost = unitCost;

          const existingOperation = operationsByRowKey.get(existing.id);
          if (existingOperation) {
            existingOperation.entity = {
              ...existingOperation.entity,
              ...patch
            };
            if (i < existingOperation.index) {
              existingOperation.index = i;
            }
          } else {
            operationsByRowKey.set(existing.id, {
              index: i,
              mode: "update",
              entity: patch
            });
          }

          const mergedItem = toInventoryItem({
            ...existing,
            ...patch,
            rowKey: existing.id
          });
          Object.assign(existing, mergedItem);
          addInventoryLookupItem(lookup, existing);
        } catch (error) {
          errors.push({
            index: i,
            error: asString(error && error.message) || "Import row failed."
          });
        }
      }

      const operations = Array.from(operationsByRowKey.values());
      const persisted = await executeInventoryUpserts(inventoryClient, operations, errors);

      context.res = json(200, {
        ok: true,
        created: persisted.created,
        updated: persisted.updated,
        skipped,
        errors
      });
      return;
    }

    if (op === "deleteitem" || op === "delete-item") {
      const id = asString(body.id);
      if (!id) {
        context.res = json(400, { error: "id is required." });
        return;
      }
      const candidateTenants = tenantReadCandidates(req, tenantId);
      let deleted = false;
      for (const activeTenant of candidateTenants) {
        try {
          await inventoryClient.deleteEntity(activeTenant, id);
          deleted = true;
          break;
        } catch (_) {}
      }
      if (!deleted) {
        await inventoryClient.deleteEntity(tenantId, id);
      }
      context.res = json(200, { ok: true, id });
      return;
    }

    if (op === "upsertneed" || op === "upsert-need") {
      const id = asString(body.id) || randomUUID();
      const partName = asString(body.partName);
      if (!partName) {
        context.res = json(400, { error: "partName is required." });
        return;
      }
      const now = new Date().toISOString();
      await needsClient.upsertEntity(
        {
          partitionKey: tenantId,
          rowKey: id,
          jobId: asString(body.jobId),
          jobNumber: asString(body.jobNumber),
          relatedScheduleId: asString(body.relatedScheduleId),
          relatedWorkItemId: asString(body.relatedWorkItemId),
          relatedQuoteId: asString(body.relatedQuoteId),
          relatedInvoiceId: asString(body.relatedInvoiceId),
          relatedInvoiceLineItemId: asString(body.relatedInvoiceLineItemId),
          relatedInventoryItemId: asString(body.relatedInventoryItemId),
          sourceType: asString(body.sourceType) || "manual",
          sourceId: asString(body.sourceId),
          scheduleStart: asString(body.scheduleStart),
          scheduleEnd: asString(body.scheduleEnd),
          resource: asString(body.resource),
          customerId: asString(body.customerId),
          customerName: asString(body.customerName),
          vehicle: asString(body.vehicle),
          partName,
          description: asString(body.description || body.note),
          sku: asString(body.sku),
          qty: Math.max(1, Math.floor(asNumber(body.qtyNeeded != null ? body.qtyNeeded : body.qty, 1))),
          qtyNeeded: Math.max(1, Math.floor(asNumber(body.qtyNeeded != null ? body.qtyNeeded : body.qty, 1))),
          qtyOrdered: Math.max(0, asNumber(body.qtyOrdered, 0)),
          qtyReceived: Math.max(0, asNumber(body.qtyReceived, 0)),
          qtyPulled: Math.max(0, asNumber(body.qtyPulled, 0)),
          qtyInstalled: Math.max(0, asNumber(body.qtyInstalled, 0)),
          cost: Math.max(0, asNumber(body.cost, 0)),
          markup: Math.max(0, asNumber(body.markup, 0)),
          customerPrice: Math.max(0, asNumber(body.customerPrice, 0)),
          vendorId: asString(body.vendorId),
          vendorHint: asString(body.vendorHint),
          note: asString(body.note),
          status: normalizeNeedStatus(body.status),
          jobPartStatus: normalizeJobPartStatus(body.jobPartStatus, body.status),
          purchaseOrderId: asString(body.purchaseOrderId),
          createdAt: asString(body.createdAt) || now,
          updatedAt: now
        },
        "Merge"
      );
      const saved = await needsClient.getEntity(tenantId, id);
      context.res = json(200, { ok: true, need: toNeed(saved) });
      return;
    }

    if (op === "setneedstatus" || op === "set-need-status") {
      const id = asString(body.id);
      if (!id) {
        context.res = json(400, { error: "id is required." });
        return;
      }
      await needsClient.upsertEntity(
        {
          partitionKey: tenantId,
          rowKey: id,
          status: normalizeNeedStatus(body.status),
          jobPartStatus: normalizeJobPartStatus(body.jobPartStatus, body.status),
          purchaseOrderId: asString(body.purchaseOrderId),
          updatedAt: new Date().toISOString()
        },
        "Merge"
      );
      const saved = await needsClient.getEntity(tenantId, id);
      context.res = json(200, { ok: true, need: toNeed(saved) });
      return;
    }

    if (op === "upsertconnector" || op === "upsert-connector") {
      const id = asString(body.id);
      if (!id) {
        context.res = json(400, { error: "id is required." });
        return;
      }
      const now = new Date().toISOString();
      await connectorsClient.upsertEntity(
        {
          partitionKey: tenantId,
          rowKey: id,
          provider: asString(body.provider),
          segment: asString(body.segment),
          status: asString(body.status),
          note: asString(body.note),
          enabled: asBool(body.enabled),
          configured: asBool(body.configured),
          updatedAt: now
        },
        "Merge"
      );
      const saved = await connectorsClient.getEntity(tenantId, id);
      context.res = json(200, { ok: true, connector: toConnector(saved) });
      return;
    }

    if (op === "nexpartping" || op === "nexpart-ping") {
      const startedAt = new Date().toISOString();
      try {
        const result = await callNexpart(nexpart, {
          path: nexpart.pingPath,
          query: { limit: "1", q: asString(body.query) || "brake pad" }
        });
        await connectorsClient.upsertEntity(
          {
            partitionKey: tenantId,
            rowKey: "nexpart",
            configured: true,
            enabled: true,
            status: "connected",
            lastCheckedAt: startedAt,
            lastError: "",
            updatedAt: startedAt
          },
          "Merge"
        );
        context.res = json(200, {
          ok: true,
          provider: "nexpart",
          connected: true,
          statusCode: result.status,
          checkedAt: startedAt
        });
      } catch (err) {
        await connectorsClient.upsertEntity(
          {
            partitionKey: tenantId,
            rowKey: "nexpart",
            configured: nexpart.configured,
            enabled: nexpart.enabled,
            status: nexpart.configured ? "error" : "not-connected",
            lastCheckedAt: startedAt,
            lastError: asString(err && err.message),
            updatedAt: startedAt
          },
          "Merge"
        );
        context.res = json(502, {
          ok: false,
          provider: "nexpart",
          connected: false,
          checkedAt: startedAt,
          error: asString(err && err.message) || "Nexpart ping failed."
        });
      }
      return;
    }

    if (op === "nexpartsearch" || op === "nexpart-search") {
      const query = asString(body.query || body.q);
      const partNumber = asString(body.partNumber || body.sku);
      if (!query && !partNumber) {
        context.res = json(400, { error: "query or partNumber is required." });
        return;
      }

      const result = await callNexpart(nexpart, {
        path: nexpart.searchPath,
        query: {
          q: query,
          partNumber,
          limit: asString(body.limit) || "15"
        }
      });
      const items = normalizeNexpartSearchResults(result.payload);
      context.res = json(200, {
        ok: true,
        provider: "nexpart",
        sourceStatus: result.status,
        items,
        rawCount: parseProviderItems(result.payload).length
      });
      return;
    }

    context.res = json(400, { error: "Unknown operation." });
  } catch (err) {
    if (err.sourcing) {
      context.res = json(err.statusCode, { error: err.message });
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
