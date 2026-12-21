const { randomUUID } = require("node:crypto");
const { Resolver } = require("node:dns/promises");
const https = require("node:https");
const { getTableClient, readHeader } = require("./auth");
const { updateEntityIfCurrent } = require("./table-client");
const { field, findEntity, InvalidInput, StorefrontConflict, isJsonRequestFrom } = require("./exodus-storefront");

const SETTINGS_ID = "public-site";
const DNS_PREFIX = "_pathflow-verify.";
const hostnamePattern = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const azureHostPattern = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.azurestaticapps\.net$/;
const emptyChecks = { ownership: false, routing: false, https: false, checkedAt: "" };
const websiteDisabled = { code: "website-disabled", error: "The Exodus website is currently offline." };

function cleanHostname(value) {
  return String(value || "").trim().toLowerCase().replace(/\.$/, "");
}

function customDomain(value, site) {
  const hostname = cleanHostname(field(value, "Domain", 254, true));
  if (!hostnamePattern.test(hostname) || hostname.length + DNS_PREFIX.length > 253 ||
      /(?:^|\.)(?:localhost|local|internal|test|invalid|onion|azurestaticapps\.net)$/.test(hostname) ||
      hostname === new URL(site.origin).hostname) {
    throw new InvalidInput("Enter the public hostname you own, such as www.exodus4x4.com.");
  }
  return hostname;
}

function hostingTarget(site) {
  const target = cleanHostname(process.env.EXODUS_WEBSITE_DNS_TARGET);
  const previewHost = site.ownerPreviewUrl ? new URL(site.ownerPreviewUrl).hostname : "";
  return azureHostPattern.test(target) && target !== previewHost ? target : "";
}

async function websiteRecord(site) {
  const client = await getTableClient("exoduswebsite");
  const current = await findEntity(client, site.tenantId, SETTINGS_ID);
  return { client, current };
}

async function readWebsiteSettings(site) {
  const { current } = await websiteRecord(site);
  return current || {};
}

function websiteUrl(site, settings) {
  return settings.activeDomain ? `https://${settings.activeDomain}/` : `${site.origin}/exodus`;
}

function isWebsiteRequest(req, site, settings) {
  const customOrigin = settings.activeDomain ? `https://${settings.activeDomain}` : "";
  return isJsonRequestFrom(req, site.origin, site.alternateOrigin, customOrigin);
}

function websiteSettingsView(site, settings) {
  return {
    enabled: settings.enabled !== false,
    domain: settings.domain || "",
    activeDomain: settings.activeDomain || "",
    temporaryUrl: `${site.origin}/exodus`,
    websiteUrl: websiteUrl(site, settings),
    hostingTarget: hostingTarget(site),
    ownershipRecord: settings.domain ? { name: DNS_PREFIX + settings.domain, value: settings.token } : null,
    checks: {
      ownership: settings.ownership === true,
      routing: settings.routing === true,
      https: settings.https === true,
      checkedAt: settings.checkedAt || ""
    }
  };
}

function domainProof(req, settings) {
  const hosts = ["host", "x-forwarded-host"].map(name => cleanHostname(readHeader(req.headers, name)));
  return settings.domain && hosts.includes(settings.domain) ? settings.token : "";
}

function checkHttps(domain, target, token) {
  // Use the deployment's trusted Azure host for the connection. The proposed
  // domain supplies only the Host header and the name to verify on the certificate.
  return new Promise(resolve => {
    const request = https.get({
      hostname: target,
      servername: domain,
      headers: { host: domain, accept: "application/json" },
      path: "/api/exodus-storefront?section=domain-proof",
      signal: AbortSignal.timeout(5000)
    }, response => {
      if (response.statusCode !== 200) {
        response.resume();
        resolve(false);
        return;
      }
      let body = "";
      response.setEncoding("utf8");
      response.on("data", chunk => {
        body += chunk;
        if (body.length > 1024) request.destroy();
      });
      response.on("error", () => resolve(false));
      response.on("close", () => resolve(false));
      response.on("end", () => {
        try { resolve(JSON.parse(body).proof === token); }
        catch { resolve(false); }
      });
    });
    request.on("error", () => resolve(false));
  });
}

async function checkDomain(site, settings) {
  if (!settings.domain || !settings.token) throw new InvalidInput("Save a domain before checking its connection.");
  const { domain, token } = settings;
  const target = hostingTarget(site);
  const dns = new Resolver({ timeout: 1500, tries: 2 });
  const txt = await dns.resolveTxt(DNS_PREFIX + domain).catch(() => []);
  const ownership = txt.some(parts => parts.join("") === token);
  let routing = false;
  if (ownership && target) {
    const aliases = await dns.resolveCname(domain).catch(() => []);
    routing = aliases.some(alias => cleanHostname(alias) === target);
    if (!routing) {
      const [a, aaaa, targetA, targetAaaa] = await Promise.all([
        dns.resolve4(domain).catch(() => []), dns.resolve6(domain).catch(() => []),
        dns.resolve4(target).catch(() => []), dns.resolve6(target).catch(() => [])
      ]);
      const addresses = [...a, ...aaaa];
      const expected = new Set([...targetA, ...targetAaaa]);
      routing = addresses.length > 0 && addresses.every(address => expected.has(address));
    }
  }
  return { ownership, routing, https: routing && await checkHttps(domain, target, token), checkedAt: new Date().toISOString() };
}

async function updateWebsiteSettings(site, body) {
  const { client, current } = await websiteRecord(site);
  const settings = current || {};
  const conflict = "Website settings changed. Reload the page and try again.";
  if (["check-website-domain", "activate-website-domain"].includes(body.action) &&
      customDomain(body.domain, site) !== settings.domain) {
    throw new StorefrontConflict(conflict);
  }
  let patch;
  switch (body.action) {
    case "save-website-status":
      if (typeof body.enabled !== "boolean") throw new InvalidInput("Choose whether the website is on or off.");
      patch = { enabled: body.enabled };
      break;
    case "save-website-domain": {
      const domain = customDomain(body.domain, site);
      if (domain === settings.domain) return websiteSettingsView(site, settings);
      patch = { ...emptyChecks, domain, token: "pathflow-" + randomUUID() };
      break;
    }
    case "check-website-domain":
      patch = await checkDomain(site, settings);
      break;
    case "activate-website-domain": {
      const checks = await checkDomain(site, settings);
      if (!checks.https) throw new InvalidInput("Verify ownership, DNS routing and HTTPS before using this domain.");
      patch = { ...checks, activeDomain: settings.domain };
      break;
    }
    case "use-temporary-website-url":
      patch = { activeDomain: "" };
      break;
    default:
      throw new InvalidInput("Choose a website settings action.");
  }
  if (current) {
    const saved = await updateEntityIfCurrent(client, current, patch);
    if (!saved) throw new StorefrontConflict(conflict);
    return websiteSettingsView(site, saved);
  }
  try {
    await client.createEntity({ partitionKey: site.tenantId, rowKey: SETTINGS_ID, ...patch });
  } catch (error) {
    if (error?.statusCode === 409) throw new StorefrontConflict(conflict);
    throw error;
  }
  return websiteSettingsView(site, patch);
}

module.exports = {
  readWebsiteSettings, websiteSettingsView, websiteUrl, websiteDisabled, isWebsiteRequest,
  domainProof, updateWebsiteSettings
};
