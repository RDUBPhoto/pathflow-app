const { asObject, getTableClient, isLocalDevelopmentRequest, requirePrincipal, readHeader } = require("../_shared/auth");
const { updateEntityIfCurrent } = require("../_shared/table-client");
const { resolveTenantId } = require("../_shared/tenant");
const {
  InvalidInput, StorefrontConflict, configuration, json, errorResponse, requestBody, inventoryId, formFields,
  listingFields, findEntity, readForm, readListings
} = require("../_shared/exodus-storefront");
const { listPromotions, savePromotion } = require("../_shared/exodus-promotions");
const { listShippingRates, saveShippingRate } = require("../_shared/exodus-shipping");
const { orderId, readOrders, readOrder, markOrderRead, saveManualShipment } = require("../_shared/exodus-orders");
const { readOverview } = require("../_shared/exodus-analytics");
const {
  MAX_PHOTO_REQUEST_BYTES, decodeProductPhoto, isProductPhotoUrl, productPhotoUrl, saveProductPhoto, productPhotoResponse
} = require("../_shared/exodus-product-photo");
const { recordSandboxReceipt } = require("../_shared/exodus-receipt");
const { releaseSandboxReservation } = require("../_shared/exodus-stock");
const { readWebsiteSettings, websiteSettingsView, websiteUrl, updateWebsiteSettings } = require("../_shared/exodus-website-settings");
const { MAX_DESIGN_REQUEST_BYTES, readDesignAdmin, saveDesign } = require("../_shared/exodus-site-design");
const { previewAccessConfiguration, launchPreview } = require("../_shared/exodus-preview-access");
const previewEditor = require("../_shared/exodus-preview-editor-handler");

module.exports = async function (context, req) {
  if (req.query?.section === "editor-preview") {
    return previewEditor(context, req);
  }
  const site = configuration();
  if (!site || resolveTenantId(req) !== site.tenantId) {
    context.res = json(404, { error: "The Exodus storefront is unavailable in this workspace." });
    return;
  }
  // Authorize the configured workspace even if a request body supplies a different tenant.
  const principal = await requirePrincipal(context, { ...req, body: undefined }, { allowSwa: false });
  if (!principal) return;
  if (!principal.userRoles.some(role => role === "admin" || role === "superadmin")) {
    context.res = json(403, { error: "A workspace administrator is required." });
    return;
  }
  const staffId = principal.userId || principal.email;
  try {
    if (req.method === "GET") {
      const section = req.query?.section;
      if (section === "overview") {
        context.res = json(200, await readOverview(site.tenantId, staffId, req.query?.days));
        return;
      }
      if (section === "website") {
        context.res = json(200, { form: await readForm(site.tenantId) });
        return;
      }
      if (section === "website-settings") {
        context.res = json(200, { website: websiteSettingsView(site, await readWebsiteSettings(site)) });
        return;
      }
      if (section === "design") {
        context.res = json(200, previewAccessConfiguration("issuer")
          ? { editorPreviewAvailable: true }
          : await readDesignAdmin(site.tenantId));
        return;
      }
      if (section === "products") {
        context.res = json(200, { listings: await readListings(site.tenantId, false) });
        return;
      }
      if (section === "photo") {
        const id = inventoryId(req.query.id);
        const listings = await getTableClient("exoduslistings");
        const listing = await findEntity(listings, site.tenantId, id);
        context.res = await productPhotoResponse(site.tenantId, id, asObject(listing?.fieldsJson).photo, req.query.v);
        return;
      }
      if (section === "promotions") {
        context.res = json(200, { promotions: await listPromotions(site.tenantId) });
        return;
      }
      if (section === "shipping") {
        context.res = json(200, { rates: await listShippingRates(site.tenantId) });
        return;
      }
      if (section === "orders" || section === "order-count") {
        const orders = await readOrders(site.tenantId, staffId);
        if (section === "orders") {
          context.res = json(200, { orders });
          return;
        }
        const website = await readWebsiteSettings(site);
        context.res = json(200, {
          unreadCount: orders.filter(order => order.isNew).length,
          websiteUrl: websiteUrl(site, website),
          websiteEnabled: website.enabled !== false,
          ...(previewAccessConfiguration("issuer") ? { editorPreviewAvailable: true } : {}),
          ...(site.ownerPreviewUrl ? { ownerPreviewUrl: site.ownerPreviewUrl } : {})
        });
        return;
      }
      if (section === "order") {
        const order = await readOrder(site.tenantId, staffId, orderId(req.query.id));
        context.res = order ? json(200, { order }) : json(404, { error: "Order not found." });
        return;
      }
      if (section) throw new InvalidInput("Unknown storefront section.");
      const [form, listings] = await Promise.all([readForm(site.tenantId), readListings(site.tenantId, false)]);
      context.res = json(200, { form, listings });
      return;
    }

    const origin = readHeader(req.headers, "origin");
    const fetchSite = readHeader(req.headers, "sec-fetch-site");
    if ((origin && origin !== site.origin && fetchSite !== "same-origin" && !isLocalDevelopmentRequest(req)) ||
        (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none")) {
      context.res = json(403, { error: "Open the storefront editor from within Pathflow." });
      return;
    }
    if (!/^application\/json(?:\s*;|$)/i.test(readHeader(req.headers, "content-type"))) {
      context.res = json(415, { error: "Send a JSON request." });
      return;
    }

    if (req.body?.action === "open-editor-preview") {
      const preview = previewAccessConfiguration("issuer");
      if (!preview || principal.source !== "session" || origin !== site.origin) {
        context.res = json(403, { error: "The owner preview editor is unavailable from this session." });
        return;
      }
      context.res = json(200, { url: launchPreview(preview) });
      return;
    }

    const includesPhoto = req.body?.action === "save-listing" && Object.hasOwn(req.body, "photoDataUrl");
    if (["save-design", "publish-design", "rollback-design"].includes(req.body?.action)) {
      if (previewAccessConfiguration("issuer")) {
        context.res = json(403, { error: "Changes must be made in the owner preview editor." });
        return;
      }
      context.res = json(200, await saveDesign(site.tenantId, requestBody(req, MAX_DESIGN_REQUEST_BYTES)));
      return;
    }
    const body = requestBody(req, includesPhoto ? MAX_PHOTO_REQUEST_BYTES : undefined);
    if (["save-website-status", "save-website-domain", "check-website-domain", "activate-website-domain",
      "use-temporary-website-url"].includes(body.action)) {
      context.res = json(200, { website: await updateWebsiteSettings(site, body) });
      return;
    }
    if (body.action === "save-form") {
      const form = formFields(body);
      const client = await getTableClient("exoduswebsite");
      await client.upsertEntity({ partitionKey: site.tenantId, rowKey: "quote-form", ...form }, "Replace");
      context.res = json(200, { form });
      return;
    }
    if (body.action === "save-promotion") {
      context.res = json(200, { promotion: await savePromotion(site.tenantId, body) });
      return;
    }
    if (body.action === "save-shipping-rate") {
      context.res = json(200, { rate: await saveShippingRate(site.tenantId, body) });
      return;
    }
    if (body.action === "save-shipment") {
      const id = orderId(body.id);
      if (!await saveManualShipment(site.tenantId, id, asObject(body.shipment))) {
        context.res = json(404, { error: "Order not found." });
        return;
      }
      context.res = json(200, { order: await readOrder(site.tenantId, staffId, id) });
      return;
    }
    if (body.action === "release-test-stock" || body.action === "record-test-receipt") {
      const orders = await getTableClient("exodusorders");
      const order = await findEntity(orders, site.tenantId, orderId(body.id));
      if (!order) {
        context.res = json(404, { error: "Order not found." });
        return;
      }
      if (order.isTest !== true || order.paymentState !== "confirmed") {
        context.res = json(409, { error: "This action is available for confirmed test orders." });
        return;
      }
      if (body.action === "record-test-receipt") {
        const recorded = await recordSandboxReceipt(context, order);
        context.res = recorded ? json(200, { ok: true }) : json(503, { error: "The test receipt could not be recorded." });
        return;
      }
      if (order.reservationState === "released") {
        context.res = json(200, { ok: true });
        return;
      }
      const released = order.reservationState === "reserved" && await releaseSandboxReservation(orders, order, {
        fulfillmentStatus: "test-stock-released"
      });
      context.res = released ? json(200, { ok: true }) : json(409, { error: "The reservation is no longer available to release. Refresh the order." });
      return;
    }
    if (body.action === "mark-order-read") {
      const found = await markOrderRead(site.tenantId, staffId, orderId(body.id));
      context.res = found ? json(200, { ok: true }) : json(404, { error: "Order not found." });
      return;
    }
    const id = inventoryId(body.id);
    const client = await getTableClient("exoduslistings");
    if (body.action === "unpublish") {
      const entity = await findEntity(client, site.tenantId, id);
      if (!entity) {
        context.res = json(404, { error: "This listing does not exist." });
        return;
      }
      if (entity.published && !await updateEntityIfCurrent(client, entity, { published: false })) {
        throw new StorefrontConflict("This listing changed. Reload it before unpublishing.");
      }
      context.res = json(200, { ok: true });
      return;
    }
    if (body.action !== "save-listing") throw new InvalidInput("Choose a storefront action.");
    const existing = await findEntity(client, site.tenantId, id);
    const savedFields = asObject(existing?.fieldsJson);
    const upload = includesPhoto ? decodeProductPhoto(body.photoDataUrl) : null;
    let managedPhoto = upload ? productPhotoUrl(id, upload.version) : "";
    if (!upload && isProductPhotoUrl(id, body.photo)) {
      if (savedFields.photo !== body.photo) {
        throw new StorefrontConflict("The product photo changed. Reopen the listing before saving.");
      }
      managedPhoto = body.photo;
    }
    const sale = Object.hasOwn(body, "sale") ? body.sale : savedFields.sale;
    const shippingEligible = body.shippingEligible ?? savedFields.shippingEligible;
    const filterAttributes = Object.hasOwn(body, "filterAttributes") ? body.filterAttributes : savedFields.filterAttributes;
    const listing = listingFields({ ...body, sale, shippingEligible, filterAttributes }, managedPhoto);
    const inventory = await getTableClient("inventoryitems");
    let part = await findEntity(inventory, site.tenantId, id);
    const newInventory = body.newInventory === true;
    if (newInventory && (!Number.isSafeInteger(body.onHand) || body.onHand < 0 || body.onHand > 1000000)) {
      throw new InvalidInput("Enter a starting stock quantity from 0 through 1,000,000.");
    }
    if (!part && !newInventory) {
      context.res = json(404, { error: "Select a part from this workspace’s Parts Catalog." });
      return;
    }
    const inventoryConflict = "This part already exists. Open it from Parts Catalog.";
    if (newInventory && part && !part.storefrontCreated) throw new StorefrontConflict(inventoryConflict);
    if (upload) await saveProductPhoto(site.tenantId, id, upload);
    if (!part) {
      const now = new Date().toISOString();
      try {
        await inventory.createEntity({
          partitionKey: site.tenantId, rowKey: id, name: listing.name, sku: listing.sku,
          category: listing.category, unit: listing.unit, onHand: body.onHand, price: (listing.price ?? 0) / 100,
          storefrontCreated: true, createdAt: now, updatedAt: now, lastUpdated: now
        });
      } catch (error) {
        if (error?.statusCode !== 409) throw error;
        part = await findEntity(inventory, site.tenantId, id);
        if (!part?.storefrontCreated) throw new StorefrontConflict(inventoryConflict);
      }
    }
    const published = body.published === true;
    const patch = { published, fieldsJson: JSON.stringify(listing) };
    const listingConflict = "This listing changed. Reload it before saving again.";
    if (existing) {
      if (!await updateEntityIfCurrent(client, existing, patch)) throw new StorefrontConflict(listingConflict);
    } else {
      try {
        await client.createEntity({ partitionKey: site.tenantId, rowKey: id, ...patch });
      } catch (error) {
        if (error?.statusCode === 409) throw new StorefrontConflict(listingConflict);
        throw error;
      }
    }
    context.res = json(200, { listing: { ...listing, id, published } });
  } catch (error) {
    context.res = errorResponse(context, error);
  }
};
