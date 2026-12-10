const { asObject, getTableClient } = require("./auth");
const { findEntity } = require("./exodus-storefront");
const { sendOutboundEmail } = require("../email");

function receiptId(order) {
  return "exodus-receipt-" + order.rowKey;
}

async function receiptStatus(order) {
  if (!order.isTest || order.paymentState !== "confirmed") return "";
  const email = await getTableClient("emailmessages");
  return await findEntity(email, order.partitionKey, receiptId(order)) ? "recorded" : "pending";
}

async function recordSandboxReceipt(context, order) {
  if (!order.isTest || order.paymentState !== "confirmed") return false;
  const details = asObject(order.detailsJson);
  const to = details.customer?.email;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to || "")) return false;
  try {
    if (await receiptStatus(order) === "recorded") return true;
    const money = minor => new Intl.NumberFormat("en-US", { style: "currency", currency: order.currency }).format(minor / 100);
    const noPayment = order.paymentStatus === "no-payment-required";
    const ship = details.deliveryMethod === "ship-to-customer";
    const message = [
      "Exodus 4x4",
      noPayment ? "Sandbox order confirmation" : "Sandbox payment receipt",
      `Order ${order.number}`,
      "",
      `Hi ${order.customerName},`,
      ship ? "Your test order has been entered for shipping." : "Your test order has been entered for shop pickup.",
      "",
      ...details.lines.map(line => `${line.quantity} × ${line.name} (${line.sku}) · ${money(line.totalMinor)}`),
      ...(details.discountMinor > 0 ? [`Discount ${details.promoCode} · −${money(details.discountMinor)}`] : []),
      ...(ship ? [`Shipping (${details.shippingRate?.name || "Selected rate"}) · ${money(details.shippingMinor)}`] : []),
      `Total ${money(order.totalMinor)}`,
      ...(order.transactionId ? [`Payment reference ${order.transactionId}`] : []),
      "",
      ship ? `Delivery ZIP code ${details.shippingAddress?.postalCode || ""}` : "Pickup at Exodus 4x4, 5635 North I-35, New Braunfels, TX.",
      "This receipt records a sandbox order."
    ].join("\n");
    await sendOutboundEmail(context, order.partitionKey, {
      to, customerName: order.customerName, skipFooterTerms: true,
      subject: `Exodus 4x4 test order ${order.number}`, message
    }, { mockMessageId: receiptId(order) });
    return true;
  } catch {
    context.log.warn("The sandbox order was recorded. Its test receipt can be retried.");
    return false;
  }
}

module.exports = { recordSandboxReceipt, receiptStatus };
