const { asObject, asString, getTableClient, readHeader } = require("./auth");
const { sanitizeTenantId } = require("./tenant");
const { shopDate, isCalendarDate } = require("./exodus-shop-date");

const DEFAULT_FORM = {
  buttonLabel: "Send my build request",
  confirmation: "Thanks for reaching out. The Exodus team will be in touch.",
  includeBudget: true
};
const BUDGETS = ["Under $2,500", "$2,500–$10,000", "$10,000+"];
const STOREFRONT_LEAD_SOURCE = "Exodus 4x4 website";
const PRODUCT_PHOTOS = new Set([
  "shop-lift.webp", "shop-wheel.webp", "shop-tire.webp", "shop-bumper.webp",
  "shop-winch.webp", "shop-gears.webp"
]);

class InvalidInput extends Error {}
class StorefrontConflict extends Error {}

function ownerPreviewUrl() {
  try {
    const url = new URL(asString(process.env.EXODUS_STOREFRONT_PREVIEW_URL));
    return url.protocol === "https:" && !url.username && !url.password ? url.href : "";
  } catch {
    return "";
  }
}

function alternateStorefrontOrigin() {
  try {
    const url = new URL(asString(process.env.EXODUS_STOREFRONT_ALTERNATE_ORIGIN));
    return url.protocol === "https:" && url.href === url.origin + "/" ? url.origin : "";
  } catch {
    return "";
  }
}

function configuration() {
  const tenantId = asString(process.env.EXODUS_STOREFRONT_TENANT_ID);
  if (!tenantId || tenantId !== sanitizeTenantId(tenantId) || tenantId === "tenant-unassigned") return null;
  try {
    const url = new URL(asString(process.env.EXODUS_STOREFRONT_ORIGIN));
    const local = process.env.PATHFLOW_ENVIRONMENT === "development" && !process.env.WEBSITE_SITE_NAME &&
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (url.username || url.password || url.href !== url.origin + "/") return null;
    if (url.protocol !== "https:" && !(local && url.protocol === "http:")) return null;
    return { tenantId, origin: url.origin, alternateOrigin: alternateStorefrontOrigin(), ownerPreviewUrl: ownerPreviewUrl() };
  } catch {
    return null;
  }
}

function json(status, body) {
  return { status, headers: { "content-type": "application/json", "cache-control": "no-store" }, body };
}

function errorResponse(context, error) {
  if (error instanceof InvalidInput) return json(400, { error: error.message });
  if (error instanceof StorefrontConflict) return json(409, { error: error.message });
  context.log.error("[exodus-storefront]", error);
  return json(503, { error: "The storefront is temporarily unavailable. Please try again." });
}

function isJsonRequestFrom(req, ...origins) {
  const origin = readHeader(req.headers, "origin");
  return !!origin && origins.includes(origin) &&
    /^application\/json(?:\s*;|$)/i.test(readHeader(req.headers, "content-type"));
}

function requestBody(req, maxBytes = 24000) {
  const raw = req.rawBody ?? req.body;
  const size = typeof raw === "string" || Buffer.isBuffer(raw) ? Buffer.byteLength(raw) : Buffer.byteLength(JSON.stringify(raw ?? {}));
  if (size > maxBytes) throw new InvalidInput("The request is too large.");
  return asObject(req.body);
}

function field(value, label, max, required = false) {
  if (value != null && typeof value !== "string") throw new InvalidInput(label + " must be text.");
  const text = asString(value);
  if (text.length > max || (required && !text)) {
    throw new InvalidInput(label + (required ? " is required and must be at most " : " must be at most ") + max + " characters.");
  }
  return text;
}

function fitmentYear(value) {
  const year = String(value ?? "");
  if (!/^\d{4}$/.test(year) || Number(year) < 1900 || Number(year) > new Date().getUTCFullYear() + 2) {
    throw new InvalidInput("Enter a valid four-digit vehicle year.");
  }
  return Number(year);
}

function inventoryId(value) {
  const id = field(value, "Part ID", 160, true);
  if (/[#?\/\\\x00-\x1f\x7f-\x9f]/.test(id)) throw new InvalidInput("Select a valid inventory part.");
  return id;
}

function formFields(value) {
  return {
    buttonLabel: field(value.buttonLabel, "Button text", 60, true),
    confirmation: field(value.confirmation, "Confirmation message", 240, true),
    includeBudget: value.includeBudget === true
  };
}

function saleFields(sale, regularPrice) {
  if (sale == null) return null;
  const { price, startsOn = "", endsOn = "" } = asObject(sale);
  if (!Number.isSafeInteger(price) || price <= 0 || regularPrice === null || price >= regularPrice) {
    throw new InvalidInput("Enter a sale price greater than zero and below the regular price.");
  }
  if ((startsOn !== "" && !isCalendarDate(startsOn)) || (endsOn !== "" && !isCalendarDate(endsOn))) {
    throw new InvalidInput("Sale dates must be valid calendar dates.");
  }
  if (startsOn && endsOn && endsOn < startsOn) {
    throw new InvalidInput("The sale end date must be on or after its start date.");
  }
  return { price, startsOn, endsOn };
}

const FILTER_ATTRIBUTES = {
  liftHeight: "Lift height", lugPattern: "Lug pattern", size: "Size", offset: "Offset"
};

function filterAttributeFields(raw) {
  const value = asObject(raw);
  return Object.fromEntries(Object.entries(FILTER_ATTRIBUTES)
    .map(([key, label]) => [key, field(value[key], label, 60)])
    .filter(([, value]) => value));
}

function catalogAttributes(listing) {
  const values = {};
  const category = (listing.category || "").toLowerCase();
  if (category === "wheels & tires") {
    const [size, lugPattern, offset] = (listing.spec || "").split(/\s*·\s*/);
    const dimensions = /^(\d+(?:\.\d+)?)\s*[×x]\s*(\d+(?:\.\d+)?)\s*(?:in)?$/i.exec(size);
    const lugs = /^(\d+)\s*[×x]\s*(\d+(?:\.\d+)?)\s*(?:mm)?$/i.exec(lugPattern);
    if (dimensions && lugs) {
      values.size = dimensions[1] + " × " + dimensions[2] + " in";
      values.lugPattern = lugs[1] + " × " + lugs[2];
      if (/^[+-]?\d+(?:\.\d+)? mm$/i.test(offset)) values.offset = offset;
    }
  }
  if (category === "suspension" && /\b(?:lift|leveling)\b/i.test(listing.name)) {
    const lift = /\b(\d+(?:\.\d+)?)(?:-inch|")/i.exec(listing.name);
    if (lift) values.liftHeight = lift[1] + " in";
  }
  return { ...values, ...listing.filterAttributes };
}

function listingFields(body, managedPhoto = "") {
  const universal = body.universal === true;
  if (!Array.isArray(body.applications) || body.applications.length > 30) {
    throw new InvalidInput("Enter up to 30 fitment applications.");
  }
  const applications = universal ? [] : body.applications.map(row => {
    const value = asObject(row);
    const from = fitmentYear(value.from);
    const through = fitmentYear(value.through);
    if (through < from || through - from > 40) throw new InvalidInput("Enter an inclusive year range of up to 41 model years.");
    return { from, through, make: field(value.make, "Make", 60, true), model: field(value.model, "Model", 80, true) };
  });
  if (body.published === true && !universal && !applications.length) {
    throw new InvalidInput("Add a vehicle application or select universal fitment before publishing.");
  }
  const price = body.price ?? null;
  if (price !== null && (!Number.isSafeInteger(price) || price <= 0 || price > 100000000)) {
    throw new InvalidInput("Enter a price from $0.01 through $1,000,000.00, or leave it blank.");
  }
  const sale = saleFields(body.sale, price);
  const filterAttributes = filterAttributeFields(body.filterAttributes);
  let photo = managedPhoto || field(body.photo, "Product photo", 500);
  if (photo && !managedPhoto && !PRODUCT_PHOTOS.has(photo)) {
    try {
      const url = new URL(photo);
      if (url.protocol !== "https:" || url.username || url.password) throw new Error();
      photo = url.href;
    } catch {
      throw new InvalidInput("Enter an HTTPS image address.");
    }
  }
  return {
    name: field(body.name, "Product name", 160, true),
    brand: field(body.brand, "Brand", 80, true),
    sku: field(body.sku, "Public part number", 100, true),
    category: field(body.category, "Category", 80, true),
    unit: field(body.unit, "Unit", 45),
    description: field(body.description, "Product description", 1600),
    spec: field(body.spec, "Specification", 200),
    photo, price, universal, applications, ...(sale ? { sale } : {}),
    ...(Object.keys(filterAttributes).length ? { filterAttributes } : {}),
    ...(body.shippingEligible === true ? { shippingEligible: true } : {})
  };
}

async function findEntity(client, partitionKey, rowKey) {
  try {
    return await client.getEntity(partitionKey, rowKey);
  } catch (error) {
    if (error?.statusCode === 404) return null;
    throw error;
  }
}

async function readForm(tenantId) {
  const client = await getTableClient("exoduswebsite");
  const entity = await findEntity(client, tenantId, "quote-form");
  return entity ? formFields(entity) : { ...DEFAULT_FORM };
}

function toListing(entity) {
  const { name, brand, sku, category, unit, description, spec, photo, price, universal, applications, sale, shippingEligible, filterAttributes } = JSON.parse(entity.fieldsJson);
  return {
    id: entity.rowKey, name, brand, sku, category, unit, description, spec, photo, price, universal, applications,
    ...(sale ? { sale } : {}), ...(shippingEligible === true ? { shippingEligible: true } : {}),
    ...(filterAttributes ? { filterAttributes } : {})
  };
}

function publicListing({ sale, ...listing }, today) {
  if (sale && (!sale.startsOn || today >= sale.startsOn) && (!sale.endsOn || today <= sale.endsOn)) {
    return { ...listing, regularPrice: listing.price, price: sale.price };
  }
  return listing;
}

async function readListings(tenantId, onlyPublished) {
  const client = await getTableClient("exoduslistings");
  const filter = "PartitionKey eq '" + tenantId + "'" + (onlyPublished ? " and published eq true" : "");
  const today = onlyPublished ? shopDate() : "";
  const listings = [];
  for await (const entity of client.listEntities({ queryOptions: { filter } })) {
    const listing = toListing(entity);
    listings.push(onlyPublished ? publicListing(listing, today) : { ...listing, published: entity.published === true });
  }
  return listings.sort((first, second) => first.name.localeCompare(second.name));
}

async function readPublishedCatalog(tenantId) {
  const listings = await readListings(tenantId, true);
  if (!listings.length) return [];
  const inventory = await getTableClient("inventoryitems");
  const products = [];
  for (let start = 0; start < listings.length; start += 12) {
    const batch = await Promise.all(listings.slice(start, start + 12).map(async listing => {
      const part = await findEntity(inventory, tenantId, listing.id);
      if (!part) return null;
      const filterAttributes = catalogAttributes(listing);
      return {
        ...listing,
        ...(Object.keys(filterAttributes).length ? { filterAttributes } : {}),
        ...(listing.price !== null && Number.isFinite(part.onHand) && part.onHand >= 0
          ? { availability: part.onHand > 0 ? "In stock" : "Out of stock" } : {})
      };
    }));
    products.push(...batch.filter(Boolean));
  }
  return products;
}

async function readPublishedListing(tenantId, id, today = shopDate()) {
  const listings = await getTableClient("exoduslistings");
  const entity = await findEntity(listings, tenantId, id);
  if (!entity?.published) return null;
  const inventory = await getTableClient("inventoryitems");
  return await findEntity(inventory, tenantId, id) ? publicListing(toListing(entity), today) : null;
}

module.exports = {
  DEFAULT_FORM, BUDGETS, STOREFRONT_LEAD_SOURCE, InvalidInput, StorefrontConflict, configuration, json, errorResponse, isJsonRequestFrom,
  requestBody, field, fitmentYear, inventoryId, formFields, listingFields, findEntity, readForm,
  readListings, readPublishedCatalog, readPublishedListing
};
