const { managePortal, openPortal, publicSummary, portalTokenFromHeader, table } = require("../_shared/customer-portal");
const { resolveStaff } = require("../_shared/staff-access");
const { resolveTenantId } = require("../_shared/tenant");
const { photoOptions, sharePhotos, sharedPhotos, sharedImage } = require("../_shared/portal-photos");

function response(status, body) {
  return { status, headers: {
    "content-type": "application/json",
    "cache-control": "private, no-store",
    "referrer-policy": "no-referrer",
    "x-robots-tag": "noindex, nofollow"
  }, body };
}

module.exports = async function (context, req) {
  const tenant = resolveTenantId(req, req.body);
  try {
    if (req.method === "GET") {
      const token = portalTokenFromHeader(req.headers);
      const visit = await openPortal(tenant, token);
      if (!visit) {
        context.res = response(404, { error: "This visit link is unavailable. Contact the shop for access." });
      } else if (visit.status === "expired") {
        context.res = response(410, { error: "This visit link has expired. Contact the shop for a new copy of your paperwork." });
      } else if (req.query?.photoId) {
        const image = await sharedImage(tenant, visit, req.query.photoId);
        context.res = image ? {
          ...response(200, image.bytes),
          isRaw: true,
          headers: {
            ...response(200).headers, "content-type": image.type, "x-content-type-options": "nosniff"
          }
        } : response(404, { error: "This photo is unavailable." });
      } else {
        const summary = await publicSummary(tenant, visit);
        // Photos are optional; a storage error should not block paperwork or payment.
        try { summary.photos = await sharedPhotos(tenant, visit); }
        catch { context.log?.warn?.("Could not load shared photos."); }
        context.res = response(200, summary);
      }
      return;
    }
    const { actor, authorized } = await resolveStaff(req, await table("useraccess"), tenant);
    if (!authorized) {
      context.res = response(actor ? 403 : 401, { error: "Authorized staff session required." });
      return;
    }
    const { documentId, workItemId, action, expectedCustomerId } = req.body || {};
    if (action === "photo-options" || action === "share-photos") {
      const result = action === "photo-options"
        ? await photoOptions(tenant, expectedCustomerId, documentId)
        : await sharePhotos(tenant, expectedCustomerId, documentId, req.body.photoIds);
      context.res = response(result.status, result.body);
      return;
    }
    const canResolveAppointment = action === "issue" && /^[A-Za-z0-9._:-]{1,128}$/.test(workItemId || "");
    if ((typeof documentId !== "string" && !canResolveAppointment) || !["issue", "revoke", "rotate"].includes(action)) {
      context.res = response(400, { error: "Provide a quote or invoice and a valid portal action." });
      return;
    }
    if (expectedCustomerId !== undefined && (typeof expectedCustomerId !== "string" || !expectedCustomerId.trim() || action !== "issue")) {
      context.res = response(400, { error: "Provide a linked customer to retrieve this visit link." });
      return;
    }
    let id = documentId;
    let customerId = expectedCustomerId;
    if (!id && canResolveAppointment) {
      try {
        const item = await (await table("workitems")).getEntity(tenant, workItemId);
        if (item.customerId && (!customerId || customerId === item.customerId)) {
          customerId = item.customerId;
          id = item.invoiceId || String(item.title || "").match(/\[doc=([^\]]+)\]/i)?.[1];
        }
      } catch (error) {
        if (error.statusCode !== 404) throw error;
      }
    }
    const result = id ? await managePortal(tenant, id, action, customerId) : null;
    context.res = result ? response(200, result) : response(404, { error: "Save this document and link a customer before sharing the visit." });
  } catch {
    context.log?.error?.("Customer portal request failed.");
    context.res = response(503, { error: "The customer portal is temporarily unavailable. Please try again." });
  }
};
