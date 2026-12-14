function text(value) {
  return String(value ?? "").trim();
}

function escapeHtml(value) {
  return text(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function webUrl(value, baseUrl) {
  if (!text(value)) return "";
  try {
    const url = new URL(text(value), baseUrl);
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    return !url.username && !url.password && (url.protocol === "https:" || (local && url.protocol === "http:"))
      ? url.href : "";
  } catch {
    return "";
  }
}

function buildPaymentReceipt(payment, { branding = {}, portalUrl = "", baseUrl } = {}) {
  const business = text(payment.businessName) || text(branding.businessName) || "Your service team";
  const customer = text(payment.customerName) || "there";
  const invoice = text(payment.invoiceNumber) || text(payment.invoiceId);
  const currency = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
  const amount = currency.format(payment.chargedAmount ?? payment.paymentAmount);
  const reference = text(payment.paymentTransactionId);
  const last4 = text(payment.paymentAccountNumber).replace(/\D/g, "").slice(-4);
  const visit = webUrl(portalUrl);
  const logo = webUrl(branding.businessLogoUrl, baseUrl);
  const contact = [branding.businessAddress, branding.businessPhone, branding.businessEmail].map(text).filter(Boolean);
  const details = [
    ["Invoice", invoice],
    ...(payment.surchargeAmount > 0 ? [
      ["Invoice payment", currency.format(payment.paymentAmount)],
      ["Credit card surcharge", currency.format(payment.surchargeAmount)],
      ["Total charged", amount]
    ] : []),
    ...(text(payment.vehicle) ? [["Vehicle", text(payment.vehicle)]] : []),
    ...(last4.length === 4 ? [["Payment method", `Card ending in ${last4}`]] : []),
    ...(reference ? [["Transaction reference", reference]] : [])
  ];
  const message = [
    business,
    "Payment received",
    "",
    `Hi ${customer},`,
    "",
    `Thank you. ${business} received your payment of ${amount} for invoice ${invoice}.`,
    "",
    ...details.map(([label, value]) => `${label}: ${value}`),
    ...(visit ? ["", `View your visit: ${visit}`] : []),
    "",
    `Thank you for choosing ${business}.`,
    ...contact
  ].join("\n");
  const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Payment receipt</title></head>
<body style="margin:0;padding:0;background:#f3f5f8;color:#0f172a;font-family:Arial,Helvetica,sans-serif;">
  <div style="display:none;max-height:0;overflow:hidden;mso-hide:all;">${escapeHtml(amount)} received by ${escapeHtml(business)} for invoice ${escapeHtml(invoice)}.</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f3f5f8;">
    <tr><td align="center" style="padding:24px 12px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;background:#ffffff;border:1px solid #dce2ea;border-radius:12px;">
        <tr><td style="padding:28px 24px 22px;border-bottom:1px solid #e5e7eb;">
          ${logo ? `<img src="${escapeHtml(logo)}" alt="${escapeHtml(business)} logo" style="display:block;max-width:220px;max-height:72px;width:auto;height:auto;margin:0 0 14px;">` : ""}
          <div style="font-size:22px;line-height:1.3;font-weight:700;">${escapeHtml(business)}</div>
          ${contact.length ? `<div style="margin-top:8px;font-size:13px;line-height:1.6;color:#475569;">${contact.map(escapeHtml).join("<br>")}</div>` : ""}
        </td></tr>
        <tr><td style="padding:28px 24px 0;">
          <span style="display:inline-block;padding:6px 10px;background:#e8f5ee;border-radius:20px;font-size:12px;line-height:1.4;font-weight:700;color:#166534;">Payment received</span>
          <h1 style="margin:16px 0 6px;font-size:36px;line-height:1.2;font-weight:700;">${escapeHtml(amount)}</h1>
          <p style="margin:0 0 24px;font-size:14px;line-height:1.6;color:#475569;">Payment for invoice ${escapeHtml(invoice)}</p>
          <p style="margin:0 0 10px;font-size:15px;line-height:1.6;">Hi ${escapeHtml(customer)},</p>
          <p style="margin:0 0 24px;font-size:15px;line-height:1.6;">Thank you. We received your payment of <strong>${escapeHtml(amount)}</strong>. Keep this email as your payment receipt.</p>
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;table-layout:fixed;font-size:14px;line-height:1.6;">
            ${details.map(([label, value]) => `<tr><td width="43%" style="padding:11px 12px 11px 0;border-top:1px solid #e5e7eb;vertical-align:top;color:#475569;">${escapeHtml(label)}</td><td style="padding:11px 0;border-top:1px solid #e5e7eb;vertical-align:top;overflow-wrap:anywhere;word-break:break-word;font-weight:600;">${escapeHtml(value)}</td></tr>`).join("\n            ")}
          </table>
          ${visit ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin-top:26px;"><tr><td bgcolor="#1d4ed8" style="border-radius:6px;text-align:center;"><a href="${escapeHtml(visit)}" style="display:inline-block;padding:13px 22px;border:1px solid #1d4ed8;border-radius:6px;font-size:15px;line-height:1.4;font-weight:700;text-decoration:none;color:#ffffff;">View your visit</a></td></tr></table>` : ""}
        </td></tr>
        <tr><td style="padding:26px 24px 28px;font-size:13px;line-height:1.6;color:#475569;">Thank you for choosing ${escapeHtml(business)}.</td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
  return { subject: `Payment receipt for ${invoice}`, message, html };
}

module.exports = { buildPaymentReceipt };
