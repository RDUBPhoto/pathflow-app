const { recordPageView } = require("../_shared/exodus-analytics");
const { productPhotoResponse } = require("../_shared/exodus-product-photo");
const { readExodusYouTubeFeed } = require("../_shared/exodus-youtube");
const { readExodusSocialPosts } = require("../_shared/exodus-social");
const { captureStorefrontLead, normalizeVin } = require("../widget-lead");
const {
  BUDGETS, STOREFRONT_LEAD_SOURCE, InvalidInput, configuration, json, errorResponse, isJsonRequestFrom, requestBody,
  field, inventoryId, readForm, readPublishedCatalog, readPublishedListing
} = require("../_shared/exodus-storefront");

module.exports = async function (context, req) {
  try {
    if (req.method === "GET" && req.query?.section === "videos") {
      context.res = json(200, { feed: await readExodusYouTubeFeed() });
      return;
    }
    if (req.method === "GET" && req.query?.section === "social") {
      context.res = json(200, { posts: await readExodusSocialPosts() });
      return;
    }
    const site = configuration();
    if (!site) {
      context.res = json(404, { error: "The Exodus storefront is not available here." });
      return;
    }

    if (req.method === "GET") {
      if (req.query?.photo !== undefined) {
        const id = inventoryId(req.query.photo);
        const product = await readPublishedListing(site.tenantId, id);
        context.res = await productPhotoResponse(site.tenantId, id, product?.photo, req.query.v);
        return;
      }
      const [form, products] = await Promise.all([readForm(site.tenantId), readPublishedCatalog(site.tenantId)]);
      context.res = json(200, { form, products });
      return;
    }

    if (!isJsonRequestFrom(req, site.origin)) {
      context.res = json(403, { error: "Send your message from the Exodus website." });
      return;
    }
    const body = requestBody(req);
    if (body.action === "page-view") {
      await recordPageView(site.tenantId, body);
      context.res = json(202, { ok: true });
      return;
    }
    if (body.website) {
      context.res = json(200, { ok: true });
      return;
    }

    const requestId = field(body.requestId, "Message reference", 36, true).toLowerCase();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(requestId)) {
      throw new InvalidInput("Reopen the contact form and try again.");
    }
    const name = field(body.name, "Name", 120, true);
    const email = field(body.email, "Email", 254, true).toLowerCase();
    const phone = field(body.phone, "Phone", 45);
    const vin = normalizeVin(field(body.vin, "VIN", 64));
    if (!vin) throw new InvalidInput("Enter a 17-character VIN without I, O, or Q.");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new InvalidInput("Enter a valid email address.");
    if (phone && (!/^\+?[0-9 (.)-]+$/.test(phone) || !/^\d{7,15}$/.test(phone.replace(/\D/g, "")))) {
      throw new InvalidInput("Enter a valid phone number.");
    }
    const message = field(body.message, "Request details", 2000, true);
    const topic = field(body.topic, "Request topic", 180);
    const vehicleNotes = field(body.vehicleNotes, "Vehicle details", 180);
    const id = body.productId ? inventoryId(body.productId) : "";
    const product = id ? await readPublishedListing(site.tenantId, id) : null;
    if (id && !product) {
      context.res = json(409, { error: "This part is no longer listed. Reopen the quote from the store to send a new request." });
      return;
    }
    const form = await readForm(site.tenantId);
    const notes = [message];
    if (product) notes.push("Requested part: " + product.name + " (" + product.sku + ")");
    else if (topic) notes.push("Request topic: " + topic);
    if (vehicleNotes) notes.push("Vehicle details: " + vehicleNotes);
    if (form.includeBudget && BUDGETS.includes(body.budget)) notes.push("Build budget: " + body.budget);

    const captured = await captureStorefrontLead(context, req, {
      name, email, phone, vin,
      message: notes.join("\n\n"),
      source: STOREFRONT_LEAD_SOURCE
    }, site.tenantId, product?.id, requestId);
    context.res = captured ? json(200, { ok: true }) :
      json(503, { error: "Your message could not be sent. Please try again." });
  } catch (error) {
    context.res = errorResponse(context, error);
  }
};
