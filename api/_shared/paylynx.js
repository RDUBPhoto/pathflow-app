const ENDPOINTS = {
  test: { apiBase: "https://api.sandbox.paylynxgateway.com/api/v2" },
  live: { apiBase: "https://api.paylynxgateway.com/api/v2" }
};

function gatewayConfig(tenantId, mode = "test") {
  if (!tenantId || !Object.hasOwn(ENDPOINTS, mode)) return null;
  let accounts;
  try { accounts = JSON.parse(process.env.PAYLYNX_ACCOUNTS_JSON || "{}"); } catch { return null; }
  if (!accounts || typeof accounts !== "object" || Array.isArray(accounts)) return null;
  const credentials = Object.hasOwn(accounts, tenantId) ? accounts[tenantId]?.[mode] : null;
  if (credentials) return validatedConfig(credentials, mode);
  return mode === "test" ? sandboxConfig(tenantId) : null;
}

function validatedConfig(credentials, mode) {
  const sourceKey = String(credentials.sourceKey || "").trim();
  const tokenizationKey = String(credentials.tokenizationKey || "").trim();
  const pin = String(credentials.pin || "").trim();
  if (!sourceKey || sourceKey.startsWith("pk_") || sourceKey.includes(":") ||
      !/^pk_[A-Za-z0-9]+$/.test(tokenizationKey)) return null;
  const id = String(credentials.terminal?.id || "").trim();
  const webhookSecret = String(credentials.terminal?.webhookSecret || "").trim();
  const terminal = id && webhookSecret ? {
    id, webhookSecret, name: String(credentials.terminal.name || `Reader • ${id.slice(-4)}`).slice(0, 80)
  } : null;
  return { sourceKey, pin, tokenizationKey, mode, terminal, ...ENDPOINTS[mode] };
}

function sandboxConfig(tenantId) {
  const env = process.env;
  if (env.WEBSITE_SITE_NAME || env.PATHFLOW_ENVIRONMENT !== "development" ||
      env.EMAIL_MODE !== "mock" || env.SMS_MODE !== "mock" ||
      !tenantId || tenantId !== env.PAYLYNX_SANDBOX_TENANT_ID?.trim()) return null;
  return validatedConfig({ sourceKey: env.PAYLYNX_SANDBOX_SOURCE_KEY,
    tokenizationKey: env.PAYLYNX_SANDBOX_TOKENIZATION_KEY, pin: env.PAYLYNX_SANDBOX_PIN }, "test");
}

async function gatewayRequest(config, path, payload, timeoutMs = 15_000) {
  const response = await fetch(`${config.apiBase}${path}`, {
    method: payload ? "POST" : "GET",
    headers: {
      authorization: `Basic ${Buffer.from(`${config.sourceKey}:${config.pin}`).toString("base64")}`,
      accept: "application/json",
      "content-type": "application/json",
      "user-agent": "Pathflow PayLynx integration"
    },
    body: payload ? JSON.stringify(payload) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
    redirect: "error"
  });
  const body = await response.json().catch(() => null);
  return { ok: response.ok, status: response.status, body };
}

async function chargeTerminal(config, { amount, invoiceNumber, orderNumber }) {
  const response = await gatewayRequest(config, "/transactions/terminal-charge", {
    terminal_id: config.terminal.id,
    amount,
    capture: true,
    transaction_flags: { allow_partial_approval: false },
    transaction_details: { invoice_number: invoiceNumber.slice(0, 255), order_number: orderNumber }
  }, 27_000);
  const reason = rejectedPayment(response);
  if (reason === "declined" || reason === "permission") return { reason };
  const reference = response.body?.reference_number;
  return { reference: Number.isSafeInteger(reference) && reference > 0 ? reference : null };
}

async function cardSurchargeSettings(config) {
  const { ok, status, body } = await gatewayRequest(config, "/surcharge");
  if (status === 404) return { value: 0 };
  if (!ok || !body || typeof body !== "object" || Array.isArray(body)) return null;
  return body.card == null ? { value: 0 } : body.card;
}

async function hasNoCardSurcharge(config) {
  return (await cardSurchargeSettings(config))?.value === 0;
}

async function invoiceCardSurchargeBasisPoints(config) {
  const card = await cardSurchargeSettings(config);
  if (card?.value === 0) return 0;
  if (card?.type !== "percent" || typeof card.value !== "number" || card.value <= 0 || card.value > 3) return null;
  const basisPoints = Math.round(card.value * 100);
  return basisPoints / 100 === card.value ? basisPoints : null;
}

function rejectedPayment({ ok, status, body }) {
  const hasReference = Number.isSafeInteger(body?.reference_number) && body.reference_number > 0;
  if ([401, 403].includes(status)) return "permission";
  if (!(ok || status === 400) || body?.status_code === "A") return "";
  if (body?.status === "Declined" && body.status_code === "D") {
    if (body.cvv2_result_code === "N") return "security_code";
    return "declined";
  }
  if (!hasReference && body?.status === "Error" && body.status_code === "E" && status === 400) {
    const message = String(body.error_message || "");
    if (/permission|not (?:authorized|permitted)|disabled source/i.test(message)) return "permission";
    if (/\b(?:nonce|token)\b/i.test(message)) return "card_token";
    return "rejected";
  }
  return "";
}

async function chargeNonce(config, details) {
  const response = await gatewayRequest(config, "/transactions/charge", {
    source: details.source,
    amount: details.amount,
    name: details.cardholderName.slice(0, 255),
    expiry_month: Number(details.expiryMonth),
    expiry_year: Number(details.expiryYear),
    ...(details.billingZip ? { avs_zip: details.billingZip } : {}),
    capture: true,
    transaction_flags: { allow_partial_approval: false },
    transaction_details: { invoice_number: details.invoiceNumber.slice(0, 255), order_number: details.attemptKey }
  });
  const { ok, body } = response;
  const reason = rejectedPayment(response);
  if (reason) return { state: "declined", reason };
  if (!ok || body?.status !== "Approved" || body.status_code !== "A" ||
      !Number.isSafeInteger(body.reference_number) || body.reference_number <= 0) return { state: "pending" };
  const transactionId = String(body.reference_number);
  const expectedFee = details.surchargeCents ?? 0;
  const expectedTotal = Math.round(details.amount * 100) + expectedFee;
  if (typeof body.auth_amount !== "number" || body.auth_amount !== expectedTotal / 100) {
    return { state: "pending", transactionId };
  }
  if (details.surchargeCents !== undefined) {
    // Confirm the itemized gateway record before treating the invoice as paid.
    const charge = await lookupCharge(config, body.reference_number).catch(() => null);
    if (charge?.amount !== expectedTotal / 100 || charge.surcharge !== expectedFee / 100) {
      return { state: "pending", transactionId };
    }
  }
  return {
    state: "confirmed",
    transactionId,
    accountNumber: /^\d{4}$/.test(body.last_4) ? body.last_4 : ""
  };
}

function invoiceCheckoutProvider(invoice, paymentSettings, tenantId) {
  const defaultProvider = paymentSettings?.defaultProvider ||
    paymentSettings?.providers?.find?.(item => item?.connected)?.key;
  if (defaultProvider === "paylynx") return "paylynx";
  return invoice.snapshotPaymentProvider || invoice.paymentProvider || "";
}

async function lookupCharge(config, referenceNumber) {
  const body = await readTransaction(config, referenceNumber);
  if (body?.transaction_details?.type !== "charge") return null;
  return {
    status: body.status_details?.status, amount: body.amount_details?.amount,
    surcharge: body.amount_details?.surcharge ?? 0,
    terminalId: body.transaction_details?.terminal_id
  };
}

async function readTransaction(config, referenceNumber, timeoutMs) {
  if (!Number.isSafeInteger(referenceNumber) || referenceNumber <= 0) return null;
  const { ok, body } = await gatewayRequest(config, `/transactions/${referenceNumber}`, undefined, timeoutMs);
  return ok && body?.id === referenceNumber ? body : null;
}

async function reverseCharge(config, operation, referenceNumber, amount, verifyRefundAmount = false) {
  const response = await gatewayRequest(config, `/transactions/${operation}`, {
    reference_number: referenceNumber,
    ...(operation === "refund" ? { amount } : {})
  });
  const { ok, body } = response;
  const reason = rejectedPayment(response);
  if (reason) return { state: reason === "permission" ? "unauthorized" : "declined" };
  if (!ok || body?.status !== "Approved" || body.status_code !== "A") return { state: "pending" };
  if (operation === "void") return { state: "confirmed", transactionId: `void-${referenceNumber}` };
  if (!Number.isSafeInteger(body.reference_number) || body.reference_number <= 0) return { state: "pending" };
  if (verifyRefundAmount) {
    const refund = await gatewayRequest(config, `/transactions/${body.reference_number}`).catch(() => null);
    if (!refund?.ok || refund.body?.id !== body.reference_number ||
        !["refund", "credit"].includes(refund.body?.transaction_details?.type) ||
        refund.body.amount_details?.amount !== amount) {
      return { state: "pending", transactionId: String(body.reference_number) };
    }
  }
  return { state: "confirmed", transactionId: String(body.reference_number) };
}

module.exports = { gatewayConfig, sandboxConfig, hasNoCardSurcharge, invoiceCardSurchargeBasisPoints,
  chargeNonce, chargeTerminal, readTransaction, invoiceCheckoutProvider, lookupCharge, reverseCharge };
