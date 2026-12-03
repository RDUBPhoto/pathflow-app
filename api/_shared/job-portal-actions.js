const { fail, activeJob } = require("./parts-request-workflow");
const { moveLift } = require("./job-portal-jobs");
const { saveJobPhoto, sharePhotos } = require("./portal-photos");
const { syncScheduleNeeds, parsePartRequests } = require("../schedule");
const { sendStaffPhotoLink } = require("../sms");

const KEY = /^[A-Za-z0-9._:-]{1,128}$/;
const PHOTO_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const operations = new Set(["move-lift", "save-job-photo", "share-job-photo"]);

async function find(client, tenant, id) {
  if (!id) return null;
  try { return await client.getEntity(tenant, id); }
  catch (error) { if (error.statusCode !== 404) throw error; return null; }
}

function jobDocument(row) {
  if (!row || row.deleted || !row.documentJson) return null;
  const doc = JSON.parse(row.documentJson);
  return doc?.id === row.rowKey ? doc : null;
}

function jobInfo(work, invoice = {}) {
  invoice ||= {};
  return {
    id: work.rowKey, number: invoice.jobNumber || work.jobId || invoice.invoiceNumber,
    vehicle: invoice.vehicle || [work.vehicleYear, work.vehicleMake, work.vehicleModel].filter(Boolean).join(" ") || "Vehicle not set",
    vin: invoice.vehicleVin || work.vin || "", invoiceNumber: invoice.invoiceNumber || "",
    customer: invoice.customerName || work.customerName || ""
  };
}

function photoEligible(work, invoice) {
  return activeJob(work, invoice) && !!invoice.customerId && work.customerId === invoice.customerId;
}

function photoLinkOrigin(local, origin) {
  if (local) {
    try {
      const url = new URL(origin);
      if (["http:", "https:"].includes(url.protocol) &&
          ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return url.origin;
    } catch {}
    return "http://localhost:4200";
  }
  for (const value of [process.env.PUBLIC_APP_BASE_URL, process.env.APP_BASE_URL, "https://www.pathflow-app.com"]) {
    try {
      const url = new URL(value);
      if (url.protocol === "https:" && !url.username && !url.password &&
          !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return url.origin;
    } catch {}
  }
}

async function runJobAction({ context, table, tenant, actor, body, local, origin, documents, workitems }) {
  if (typeof body.jobId !== "string" || !KEY.test(body.jobId)) fail(400, "Select a job.");
  const work = await find(workitems, tenant, body.jobId);
  if (!work) fail(404, "Job not found.");
  const invoice = jobDocument(await find(documents, tenant, work.invoiceId));
  if (body.op === "move-lift") {
    if (![body.appointmentId, body.resource].every(value => typeof value === "string" && KEY.test(value))) {
      fail(400, "Select an appointment and lift.");
    }
    if ((!work.jobId && invoice?.documentType !== "invoice") ||
        (invoice?.customerId && work.customerId && work.customerId !== invoice.customerId)) fail(404, "Job not found.");
    const moved = await moveLift({ table, tenant, work, invoice, input: body });
    if (moved && parsePartRequests(moved.partRequests).length) {
      try { await syncScheduleNeeds(process.env.STORAGE_CONNECTION_STRING, moved.partitionKey, moved); }
      catch {
        context.log?.warn?.("Lift saved; schedule parts metadata could not be refreshed.");
        return { status: 200, body: { ok: true, warning: "Lift changed, but related parts could not be refreshed." } };
      }
    }
    return { status: 200, body: { ok: true } };
  }
  if (!photoEligible(work, invoice)) fail(409, "This job no longer has an active linked invoice and customer.");
  if (body.op === "save-job-photo") {
    return saveJobPhoto(await table("attachments"), tenant, work, invoice, actor, body.dataUrl);
  }
  if (typeof body.photoId !== "string" || !PHOTO_ID.test(body.photoId)) fail(400, "Select a job photo.");
  const shared = await sharePhotos(tenant, invoice.customerId, invoice.id, [body.photoId]);
  if (shared.status !== 200) return shared;
  try {
    await sendStaffPhotoLink(context, tenant, invoice.customerId, shared.body.path, photoLinkOrigin(local, origin));
  } catch {
    return { status: 502, body: { shared: true, error: "The photo was shared in the portal, but the text could not be confirmed." } };
  }
  const { status, body: sms } = context.res;
  return status === 200 ? { status, body: { simulated: sms.simulated === true } }
    : { status, body: { error: sms.error, shared: true } };
}

module.exports = { operations, jobDocument, jobInfo, photoEligible, runJobAction };
