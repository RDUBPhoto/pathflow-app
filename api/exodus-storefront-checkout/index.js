const { asObject, getTableClient } = require("../_shared/auth");
const { discountFor } = require("../_shared/exodus-promotions");
const { shopDate } = require("../_shared/exodus-shop-date");
const { shippingFor, shippingAddress } = require("../_shared/exodus-shipping");
const { updateEntityIfCurrent } = require("../_shared/table-client");
const paylynx = require("../_shared/paylynx");
const { recordSandboxReceipt } = require("../_shared/exodus-receipt");
const {
  expiresAt, stillReserving, expireReservation, sandboxAvailable, reserveOrderStock, releaseSandboxReservation
} = require("../_shared/exodus-stock");
const {
  InvalidInput, configuration, errorResponse, field, findEntity, fitmentYear, inventoryId,
  json, readPublishedListing, requestBody
} = require("../_shared/exodus-storefront");
const { readWebsiteSettings, isWebsiteRequest, websiteDisabled } = require("../_shared/exodus-website-settings");

const ORDERS_TABLE = "exodusorders";
const MAX_QUANTITY = 10;
const MAX_LINES = 10;

async function testGateway(tenantId) {
  if (process.env.EXODUS_CHECKOUT_MODE !== "sandbox") return null;
  const settings = await getTableClient("appsettings");
  const setting = await findEntity(settings, tenantId, "billing.paymentProviders");
  const { defaultProvider, providers } = asObject(setting?.valueJson);
  const active = Array.isArray(providers) ? providers.find(provider => provider?.key === "paylynx") : null;
  if (active?.connected !== true || active.mode !== "test" || defaultProvider && defaultProvider !== "paylynx") return null;
  return paylynx.gatewayConfig(tenantId, "test");
}

function reference(value) {
  const id = field(value, "Checkout reference", 36, true).toLowerCase();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)) {
    throw new InvalidInput("Open checkout again to get a valid reference.");
  }
  return id;
}

function customerFields(body) {
  const name = field(body.name, "Name", 120, true);
  const email = field(body.email, "Email", 254, true).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new InvalidInput("Enter a valid email address.");
  return { name, email };
}

function cardFields(body) {
  const source = field(body.source, "Card token", 26, true);
  const expiryMonth = body.expiryMonth;
  const expiryYear = body.expiryYear;
  const fullYear = Number.isInteger(expiryYear) && expiryYear >= 0 && expiryYear < 100 ? expiryYear + 2000 : expiryYear;
  const billingZip = field(body.billingZip, "Billing ZIP code", 10);
  if (!/^nonce-[a-z0-9]{1,20}$/i.test(source) ||
      !Number.isInteger(expiryMonth) || expiryMonth < 1 || expiryMonth > 12 ||
      !Number.isInteger(fullYear) || fullYear < new Date().getUTCFullYear() || fullYear > 9999 ||
      billingZip && !/^\d{5}(?:-\d{4})?$/.test(billingZip) ||
      Object.hasOwn(body, "cardNumber") || Object.hasOwn(body, "cardCode")) {
    throw new InvalidInput("Enter a valid test card in the secure PayLynx fields.");
  }
  return { source, expiryMonth, expiryYear: fullYear, billingZip };
}

function readVehicle(input) {
  if (input == null) return null;
  const value = asObject(input);
  return {
    year: fitmentYear(value.year),
    make: field(value.make, "Vehicle make", 60, true),
    model: field(value.model, "Vehicle model", 80, true)
  };
}

function fits(product, vehicle) {
  return product.universal || !!vehicle && product.applications.some(application =>
    application.from <= vehicle.year && vehicle.year <= application.through &&
    application.make.toLowerCase() === vehicle.make.toLowerCase() &&
    application.model.toLowerCase() === vehicle.model.toLowerCase());
}

async function orderLines(orders, tenantId, cart, today) {
  if (!Array.isArray(cart) || cart.length < 1 || cart.length > MAX_LINES) {
    throw new InvalidInput("Add between one and ten different parts to check out.");
  }
  const stock = await getTableClient("inventoryitems");
  const lines = [];
  const seen = new Set();
  for (const row of cart) {
    const input = asObject(row);
    const id = inventoryId(input.id);
    const quantity = input.quantity;
    const vehicle = readVehicle(input.vehicle);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY || seen.has(id)) {
      throw new InvalidInput("Choose one quantity of up to ten for each part.");
    }
    seen.add(id);

    const listing = await readPublishedListing(tenantId, id, today);
    const item = listing && await findEntity(stock, tenantId, id);
    if (!item || !Number.isSafeInteger(listing.price) || listing.price <= 0 || !fits(listing, vehicle) ||
        await sandboxAvailable(orders, tenantId, item) < quantity) {
      throw new InvalidInput("A part in your cart is unavailable or does not fit the selected vehicle. Review your cart.");
    }
    lines.push({
      inventoryItemId: id,
      name: listing.name,
      sku: listing.sku,
      quantity,
      unitPriceMinor: listing.price,
      ...(listing.regularPrice ? { regularUnitPriceMinor: listing.regularPrice } : {}),
      totalMinor: listing.price * quantity,
      shippingEligible: listing.shippingEligible === true,
      vehicle: vehicle ? `${vehicle.year} ${vehicle.make} ${vehicle.model}` : ""
    });
  }
  return lines;
}

async function checkoutResult(context, order) {
  if (order.paymentState === "confirmed") {
    const receiptRecorded = await recordSandboxReceipt(context, order);
    const details = asObject(order.detailsJson);
    return json(200, {
      state: "paid", number: order.number, totalMinor: order.totalMinor, currency: order.currency, receiptRecorded,
      deliveryMethod: details.deliveryMethod, shippingRateName: details.shippingRate?.name || ""
    });
  }
  if (order.paymentState === "out-of-stock" || order.paymentState === "expired") {
    return json(409, { state: "stock-unavailable", error: "Stock could not be held. Review your cart before trying again." });
  }
  if (order.paymentState === "declined") {
    return json(422, { state: "declined", error: "The sandbox payment was declined. You can try a different test card." });
  }
  return json(202, { state: "pending", error: "Payment is awaiting confirmation. Use Check status before trying again." });
}

async function priceOrder(tenantId, lines, code, now, shipping) {
  const subtotalMinor = lines.reduce((sum, line) => sum + line.totalMinor, 0);
  const { promoCode, discountMinor } = await discountFor(tenantId, code, subtotalMinor, now);
  const itemPrices = lines.map(line => ({ id: line.inventoryItemId, price: line.unitPriceMinor }));
  const shippingMinor = shipping.selected?.amount ?? 0;
  return {
    subtotalMinor, discountMinor, promoCode, shippingMinor, totalMinor: subtotalMinor - discountMinor + shippingMinor, itemPrices,
    shippingEligible: shipping.eligible, shippingRates: shipping.rates, shippingRateId: shipping.selected?.id || ""
  };
}

function unavailableShipping(pricing) {
  return json(409, {
    state: "shipping-unavailable", error: "That shipping option is unavailable. Choose another rate or shop pickup.", ...pricing
  });
}

async function capture(context, { orders, order, config, card }) {
  let outcome;
  try {
    outcome = await paylynx.chargeNonce(config, {
      ...card,
      amount: order.totalMinor / 100,
      cardholderName: order.customerName,
      invoiceNumber: order.number,
      attemptKey: order.rowKey
    });
  } catch {
    context.log.warn("Exodus sandbox charge did not return a confirmation.");
    outcome = { state: "pending" };
  }
  const patch = { paymentState: outcome.state };
  if (outcome.state === "confirmed") {
    Object.assign(patch, {
      placedAt: new Date().toISOString(),
      paymentStatus: "paid",
      status: "submitted",
      transactionId: outcome.transactionId
    });
  } else if (outcome.state === "pending") {
    Object.assign(patch, { placedAt: order.submittedAt, paymentStatus: "pending", status: "on-hold" });
  }
  try {
    const saved = outcome.state === "declined"
      ? await releaseSandboxReservation(orders, order, patch)
      : await updateEntityIfCurrent(orders, order, patch);
    return await checkoutResult(context, saved || order);
  } catch {
    context.log.error("Exodus sandbox charge requires reconciliation.");
    return checkoutResult(context, order);
  }
}

async function reserveAndCapture(context, { orders, order, lines, config, card }) {
  let held = false;
  try {
    held = await reserveOrderStock(orders, order, lines);
  } catch {
    context.log.warn("Sandbox stock could not be held. Payment was not attempted.");
  }
  if (!held) {
    const released = await releaseSandboxReservation(orders, order, { paymentState: "out-of-stock" });
    return checkoutResult(context, released || order);
  }
  if (!stillReserving(order)) {
    return checkoutResult(context, await expireReservation(orders, order) || order);
  }

  const reserved = await updateEntityIfCurrent(orders, order, {
    reservationState: "reserved",
    fulfillmentStatus: "reserved",
    ...(card ? { paymentState: "processing" } : {
      paymentState: "confirmed", paymentStatus: "no-payment-required", status: "submitted", placedAt: order.submittedAt
    })
  });
  if (!reserved) {
    const latest = await findEntity(orders, order.partitionKey, order.rowKey);
    return checkoutResult(context, latest || order);
  }
  return card ? capture(context, { orders, order: reserved, config, card }) : checkoutResult(context, reserved);
}

module.exports = async function (context, req) {
  const site = configuration();
  if (!site) {
    context.res = json(404, { enabled: false });
    return;
  }
  try {
    const website = await readWebsiteSettings(site);
    if (req.method === "GET") {
      const config = website.enabled === false ? null : await testGateway(site.tenantId);
      context.res = json(200, config ? { enabled: true, tokenizationKey: config.tokenizationKey } : { enabled: false });
      return;
    }
    if (!isWebsiteRequest(req, site, website)) {
      context.res = json(403, { error: "Open checkout on the Exodus website." });
      return;
    }

    const body = requestBody(req);
    if (!["pay", "status", "price"].includes(body.action)) throw new InvalidInput("Choose a checkout action.");
    if (website.enabled === false && body.action !== "status") {
      context.res = json(503, websiteDisabled);
      return;
    }
    const orders = await getTableClient(ORDERS_TABLE);
    if (body.action === "price") {
      if (!await testGateway(site.tenantId)) {
        context.res = json(503, { error: "Sandbox checkout is unavailable." });
        return;
      }
      const now = new Date();
      const lines = await orderLines(orders, site.tenantId, body.cart, shopDate(now));
      const shipping = await shippingFor(site.tenantId, body, lines);
      const pricing = await priceOrder(site.tenantId, lines, body.promoCode, now, shipping);
      context.res = shipping.unavailable ? unavailableShipping(pricing) : json(200, pricing);
      return;
    }
    const id = reference(body.requestId);
    const rowKey = `exodus-${id}`;
    const existing = await expireReservation(orders, await findEntity(orders, site.tenantId, rowKey));
    if (existing) {
      context.res = await checkoutResult(context, existing);
      return;
    }
    if (body.action === "status") {
      context.res = json(404, { state: "not-submitted", error: "No payment was submitted with this reference." });
      return;
    }
    const config = await testGateway(site.tenantId);
    if (!config) {
      context.res = json(503, { error: "Sandbox checkout is unavailable." });
      return;
    }

    const customer = customerFields(body);
    const now = new Date();
    const lines = await orderLines(orders, site.tenantId, body.cart, shopDate(now));
    const shipping = await shippingFor(site.tenantId, body, lines);
    const pricing = await priceOrder(site.tenantId, lines, body.promoCode, now, shipping);
    if (shipping.unavailable) {
      context.res = unavailableShipping(pricing);
      return;
    }
    if (shipping.zip && !shipping.selected) throw new InvalidInput("Choose a shipping rate for your ZIP code.");
    const address = shipping.selected ? shippingAddress(body.shippingAddress, customer.name, shipping.zip) : null;
    const { subtotalMinor, discountMinor, totalMinor, promoCode, shippingMinor } = pricing;
    const linePriceChanged = body.cart.some((item, index) =>
      Object.hasOwn(item, "expectedUnitPriceMinor") && item.expectedUnitPriceMinor !== lines[index].unitPriceMinor);
    const shippingPriceChanged = Object.hasOwn(body, "expectedShippingMinor") && body.expectedShippingMinor !== shippingMinor;
    if (totalMinor !== body.expectedTotalMinor || linePriceChanged || shippingPriceChanged) {
      context.res = json(409, { state: "price-changed", error: "A price changed. Review the updated order summary before paying.", ...pricing });
      return;
    }
    const card = totalMinor > 0 ? cardFields(body) : null;
    if (card && !await paylynx.hasNoCardSurcharge(config)) {
      context.res = json(503, { error: "Sandbox checkout is unavailable because card fees could not be verified." });
      return;
    }

    const order = {
      partitionKey: site.tenantId,
      rowKey,
      number: `TEST-${(id.slice(0, 8) + id.slice(-4)).toUpperCase()}`,
      submittedAt: new Date().toISOString(),
      customerName: customer.name,
      currency: "USD",
      totalMinor,
      paymentState: "reserving",
      reservationState: "reserving",
      reservationExpiresAt: expiresAt(),
      paymentStatus: "pending",
      fulfillmentStatus: "unallocated",
      paymentProvider: "paylynx",
      isTest: true,
      detailsJson: JSON.stringify({
        customer: { email: customer.email },
        deliveryMethod: address ? "ship-to-customer" : "shop-pickup",
        ...(address ? { shippingAddress: address, shippingRate: shipping.selected } : {}),
        subtotalMinor,
        discountMinor,
        promoCode,
        shippingMinor,
        lines
      })
    };
    try {
      await orders.createEntity(order);
    } catch (error) {
      if (error?.statusCode !== 409) throw error;
      const prior = await findEntity(orders, site.tenantId, rowKey);
      context.res = await checkoutResult(context, prior || order);
      return;
    }
    const started = await findEntity(orders, site.tenantId, rowKey);
    context.res = await reserveAndCapture(context, { orders, order: started, lines, config, card });
  } catch (error) {
    context.res = errorResponse(context, error);
  }
};
