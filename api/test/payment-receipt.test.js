const test = require("node:test");
const assert = require("node:assert/strict");
const { buildPaymentReceipt } = require("../_shared/payment-receipt");

const payment = {
  invoiceId: "invoice-a", invoiceNumber: "INV-430509", customerName: "Robert Wojtow",
  businessName: "Exodus 4x4", paymentAmount: 1299, paymentTransactionId: "1439631",
  paymentAccountNumber: "XXXX1111", vehicle: "2024 Toyota Land Cruiser"
};
const portalUrl = `https://app.example.test/visit/shop-a#vp_${"a".repeat(24)}.${"b".repeat(32)}`;

test("receipt presents branded payment details and keeps the complete visit token in a labeled button", () => {
  const receipt = buildPaymentReceipt(payment, {
    baseUrl: "https://app.example.test",
    portalUrl,
    branding: { businessLogoUrl: "/api/brandingUpload?blob=shop-a%2Flogo.png", businessPhone: "512-555-0100" }
  });
  assert.equal(receipt.subject, "Payment receipt for INV-430509");
  assert.match(receipt.html, /\$1,299\.00/);
  assert.match(receipt.html, /Exodus 4x4 logo/);
  assert.match(receipt.html, /src="https:\/\/app\.example\.test\/api\/brandingUpload\?blob=shop-a%2Flogo\.png"/);
  assert.ok(receipt.html.includes(`href="${portalUrl}"`));
  assert.match(receipt.html, />View your visit<\/a>/);
  assert.ok(!receipt.html.replace(/href="[^"]*"/g, "").includes(portalUrl), "long URL must not be visible HTML text");
  assert.ok(receipt.message.includes(`View your visit: ${portalUrl}`), "plain text retains a usable direct link");
  assert.match(receipt.message, /Card ending in 1111/);
  assert.match(receipt.message, /Transaction reference: 1439631/);
  assert.doesNotMatch(receipt.html, /XXXX1111|Paid in full|Balance paid/);
});

test("receipt escapes customer and business content and omits unsafe image and visit URLs", () => {
  const receipt = buildPaymentReceipt({ ...payment, customerName: '<img src=x onerror="alert(1)">',
    businessName: "Shop & <script>bad()</script>", paymentTransactionId: '<a href="bad">ref</a>' }, {
    portalUrl: "javascript:alert(1)", branding: { businessLogoUrl: 'data:image/svg+xml,<svg onload="alert(1)"/>' }
  });
  assert.doesNotMatch(receipt.html, /<script>|<img|javascript:|<a href="bad"/);
  assert.match(receipt.html, /Shop &amp; &lt;script&gt;/);
  assert.match(receipt.html, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/);
  assert.doesNotMatch(receipt.html, /View your visit/);
  assert.doesNotMatch(receipt.message, /javascript:/);
});

test("receipt remains useful with no logo, portal, vehicle, or card details", () => {
  const receipt = buildPaymentReceipt({ invoiceId: "INV-1", paymentAmount: 25 }, {
    branding: { businessName: "Fallback Shop" }
  });
  assert.match(receipt.html, /Fallback Shop/);
  assert.match(receipt.html, /Hi there,/);
  assert.match(receipt.html, /\$25\.00/);
  assert.doesNotMatch(receipt.html, /<img|<a |undefined|NaN|Payment method|Transaction reference/);
});
