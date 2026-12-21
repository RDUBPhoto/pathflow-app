const { asObject, asString, parseJson } = require("./auth");

function senderDomainConfig(tenantId) {
  const domains = asObject(parseJson(process.env.EMAIL_SENDER_DOMAINS_JSON, {}));
  if (!Object.hasOwn(domains, tenantId)) return null;
  const { id, domain, suggestedFrom, fallbackFrom } = asObject(domains[tenantId]);
  const hostname = asString(domain).toLowerCase();
  if (!Number.isSafeInteger(id) || id < 1 || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(hostname)) return null;
  return { id, domain: hostname, suggestedFrom: asString(suggestedFrom), fallbackFrom: asString(fallbackFrom) };
}

async function sendGridDomain(path, method = "GET") {
  const key = asString(process.env.SENDGRID_API_KEY);
  try {
    if (key) {
      const result = await fetch("https://api.sendgrid.com/v3/whitelabel/domains/" + path, {
        method,
        headers: { authorization: "Bearer " + key, accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(8000)
      });
      if (result.ok) return await result.json();
    }
  } catch {
    // Keep provider request and credential details out of the client response.
  }
  throw new Error("SendGrid domain verification is temporarily unavailable.");
}

async function readSenderDomain(config, verify = false) {
  if (!config) return null;
  const result = await sendGridDomain(String(config.id));
  if (result.id !== config.id || asString(result.domain).toLowerCase() !== config.domain) {
    throw new Error("The configured SendGrid domain does not match this workspace.");
  }
  const check = verify ? await sendGridDomain(config.id + "/validate", "POST") : result;
  const records = Object.values(asObject(result.dns))
    .filter(record => record?.type === "cname" && asString(record.host).toLowerCase().endsWith("." + config.domain) && asString(record.data))
    .map(record => ({ host: record.host, value: record.data }));
  return { domain: config.domain, suggestedFrom: config.suggestedFrom, verified: check.valid === true, records };
}

module.exports = { senderDomainConfig, readSenderDomain };
