const { configuration, json, errorResponse, isJsonRequestFrom, requestBody } = require("./exodus-storefront");
const { readDesignAdmin, saveDesign, MAX_DESIGN_REQUEST_BYTES } = require("./exodus-site-design");
const { previewAccessConfiguration, redeemPreview, hasPreviewSession } = require("./exodus-preview-access");

const unavailable = "Open the preview editor from Website & Store in your Exodus workspace.";

module.exports = async function (context, req) {
  const site = configuration();
  const preview = previewAccessConfiguration("preview");
  if (!site || !preview || ![site.origin, site.alternateOrigin].includes(preview.origin)) {
    context.res = json(404, { error: unavailable });
    return;
  }
  try {
    if (req.method === "POST" && !isJsonRequestFrom(req, preview.origin)) {
      context.res = json(403, { error: unavailable });
      return;
    }
    if (req.method === "POST" && req.body?.action === "sign-in") {
      const body = requestBody(req, 1500);
      const cookie = await redeemPreview(preview, typeof body.ticket === "string" ? body.ticket : "");
      context.res = cookie ? json(200, { ok: true }) : json(401, { error: unavailable });
      if (cookie) context.res.headers["set-cookie"] = cookie;
      return;
    }
    if (!await hasPreviewSession(req)) {
      context.res = json(401, { error: unavailable });
      return;
    }
    if (req.method === "GET") {
      context.res = json(200, await readDesignAdmin(site.tenantId));
      return;
    }
    const body = requestBody(req, MAX_DESIGN_REQUEST_BYTES);
    if (!["save-design", "publish-design", "rollback-design"].includes(body.action)) {
      context.res = json(400, { error: "Choose a website design action." });
      return;
    }
    context.res = json(200, await saveDesign(site.tenantId, body));
  } catch (error) {
    context.res = errorResponse(context, error);
  }
};
