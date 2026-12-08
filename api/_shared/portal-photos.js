const { createHash, randomUUID } = require("node:crypto");
const { BlobServiceClient } = require("@azure/storage-blob");
const { managePortal, openPortal, table } = require("./customer-portal");

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 350 * 1024;
const MAX_BATCH = 8;
const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");
const ID = /^[A-Za-z0-9._:-]{1,160}$/;
const validId = id => typeof id === "string" && ID.test(id);
const equal = (left, right) => !!left && left === right;
const escape = value => String(value).replace(/'/g, "''");
const error = (status, message) => ({ status, body: { error: message } });
const ok = body => ({ status: 200, body });

async function list(name, tenant, clause = "", select) {
  const client = await table(name);
  const filter = `PartitionKey eq '${escape(tenant)}'${clause}`;
  const out = [];
  for await (const row of client.listEntities({ queryOptions: { filter, ...(select ? { select } : {}) } })) out.push(row);
  return out;
}

async function get(client, tenant, id) {
  try { return await client.getEntity(tenant, id); }
  catch (e) { if (e.statusCode !== 404) throw e; return null; }
}

async function documents(tenant) {
  const result = [];
  for (const row of await list("servicedocuments", tenant, "", ["RowKey", "deleted", "documentJson"])) {
    if (row.deleted) continue;
    let doc;
    try { doc = JSON.parse(row.documentJson); } catch { continue; }
    if (doc?.id === row.rowKey && validId(doc.id)) result.push(doc);
  }
  return result;
}

function eligible(doc) {
  return doc?.documentType === "invoice" && !!doc.customerId && !["canceled", "cancelled", "expired"].includes(doc.stage);
}

function photoType(photo) {
  if (["image/png", "image/webp"].includes(photo.contentType)) return photo.contentType;
  if (["image/jpeg", "image/jpg"].includes(photo.contentType)) return "image/jpeg";
  return "";
}

function validImage(bytes, type) {
  if (type === "image/webp") return bytes.length >= 16 && bytes.toString("ascii", 0, 4) === "RIFF" &&
    bytes.toString("ascii", 8, 12) === "WEBP" && bytes.readUInt32LE(4) === bytes.length - 8 &&
    ["VP8 ", "VP8L", "VP8X"].includes(bytes.toString("ascii", 12, 16));
  const signature = type === "image/png" ? PNG_SIGNATURE : Buffer.from("ffd8ff", "hex");
  return bytes.subarray(0, signature.length).equals(signature);
}

function isPhoto(tenant, photo) {
  return !!photo && validId(photo.rowKey) && !photo.isArchived && photo.category === "photo" && !!photoType(photo) &&
    Number(photo.size) > 0 && Number(photo.size) <= MAX_BYTES &&
    String(photo.blobPath).startsWith(tenant + "/");
}

function matchesJob(photo, scope) {
  // A conflicting explicit relationship takes priority over a matching job number.
  if (photo.jobId?.startsWith("document:")) return photo.jobId === scope.jobId;
  if (photo.relatedWorkItemId) return scope.workItemIds.includes(photo.relatedWorkItemId);
  if (photo.jobId?.startsWith("schedule:") || photo.relatedScheduleId) {
    return scope.scheduleIds.includes(photo.relatedScheduleId || photo.jobId.slice("schedule:".length));
  }
  return equal(scope.uniqueJobNumber, photo.jobNumber) ||
    (!!scope.uniqueJobNumber && photo.jobId === `job-number:${scope.uniqueJobNumber}`);
}

function invoiceForCard(card) {
  return card.invoiceId || String(card.title || "").match(/\[doc=([^\]]+)\]/i)?.[1];
}

async function jobScope(tenant, doc, docs) {
  const quoteId = doc.sourceQuoteId || (doc.id.startsWith("invoice-") ? doc.id.slice(8) : "");
  const uniqueJobNumber = doc.jobNumber && !docs.some(other => other.id !== doc.id &&
    other.jobNumber === doc.jobNumber && !(other.id === quoteId && other.documentType === "quote" && other.customerId === doc.customerId))
    ? doc.jobNumber : "";
  const cards = await list("workitems", tenant, ` and customerId eq '${escape(doc.customerId)}'`);
  const linked = cards.filter(card => invoiceForCard(card) === doc.id);
  return {
    jobId: `document:${doc.id}`, uniqueJobNumber,
    workItemIds: linked.map(card => card.rowKey),
    scheduleIds: linked.map(card => card.scheduleId).filter(Boolean)
  };
}

function shareKey(visit, photoId) {
  return "photo-" + createHash("sha256").update(JSON.stringify([
    visit.portalId, visit.invoiceDoc.customerId, visit.invoiceDoc.id, photoId
  ])).digest("hex");
}

function matchesShare(share, tenant, visit, photo) {
  return isPhoto(tenant, photo) && share?.portalId === visit.portalId &&
    share.customerId === visit.invoiceDoc.customerId && share.invoiceId === visit.invoiceDoc.id &&
    share.attachmentId === photo.rowKey && share.blobPath === photo.blobPath &&
    share.jobId === (photo.jobId || "") && share.jobNumber === (photo.jobNumber || "") &&
    share.relatedWorkItemId === (photo.relatedWorkItemId || "") &&
    share.relatedScheduleId === (photo.relatedScheduleId || "");
}

async function readImage(photo) {
  const blobs = BlobServiceClient.fromConnectionString(process.env.STORAGE_CONNECTION_STRING);
  const blob = blobs.getContainerClient("job-attachments").getBlockBlobClient(photo.blobPath);
  try {
    const { contentLength } = await blob.getProperties();
    if (contentLength !== Number(photo.size) || contentLength > MAX_BYTES) return null;
    const bytes = await blob.downloadToBuffer(0, contentLength);
    const type = photoType(photo);
    return validImage(bytes, type) ? { bytes, type } : null;
  } catch (e) { if (e.statusCode !== 404) throw e; return null; }
}

async function photoOptions(tenant, customerId, documentId) {
  if (!validId(customerId)) return error(400, "Select a linked customer.");
  const docs = await documents(tenant);
  const invoices = docs.filter(doc => eligible(doc) && doc.customerId === customerId);
  if (!documentId) return ok({
    visits: invoices.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")))
      .map(doc => ({ id: doc.id, number: doc.invoiceNumber || doc.jobNumber || "", vehicle: doc.vehicle || "" }))
  });
  const doc = invoices.find(row => row.id === documentId);
  if (!doc) return error(404, "This job does not belong to the selected customer.");
  const scope = await jobScope(tenant, doc, docs);
  const candidates = await list("attachments", tenant, " and category eq 'photo'");
  return ok({
    upload: { jobId: scope.jobId, jobNumber: doc.jobNumber || "", relatedWorkItemId: scope.workItemIds[0] || "" },
    photos: candidates.filter(photo => isPhoto(tenant, photo) && matchesJob(photo, scope))
      .sort((a, b) => String(b.uploadedAt || "").localeCompare(String(a.uploadedAt || "")))
      .map(photo => ({ id: photo.rowKey, name: photo.originalFileName || "Job photo", uploadedAt: photo.uploadedAt || "" }))
  });
}

async function staffJobPhotos(tenant, work, invoice, photoId) {
  if (!eligible(invoice) || !equal(work.customerId, invoice.customerId)) return photoId ? null : [];
  const scope = { jobId: "document:" + invoice.id, workItemIds: [work.rowKey],
    scheduleIds: work.scheduleId ? [work.scheduleId] : [] };
  const matches = photo => isPhoto(tenant, photo) && matchesJob(photo, scope);
  if (photoId) {
    if (!validId(photoId)) return null;
    const photo = await get(await table("attachments"), tenant, photoId);
    return matches(photo) ? readImage(photo) : null;
  }
  return (await list("attachments", tenant, " and category eq 'photo'")).filter(matches)
    .sort((a, b) => String(b.uploadedAt || "").localeCompare(String(a.uploadedAt || "")))
    .map(photo => ({ id: photo.rowKey, name: photo.originalFileName || "Job photo", uploadedAt: photo.uploadedAt || "" }));
}

async function sharePhotos(tenant, customerId, documentId, photoIds) {
  if (!validId(customerId) || !validId(documentId) || !Array.isArray(photoIds) ||
      !photoIds.length || photoIds.length > MAX_BATCH || !photoIds.every(validId)) {
    return error(400, "Choose a job and up to eight photos.");
  }
  const docs = await documents(tenant);
  const doc = docs.find(row => row.id === documentId && row.customerId === customerId && eligible(row));
  if (!doc) return error(404, "This job does not belong to the selected customer.");
  const [scope, attachments] = await Promise.all([jobScope(tenant, doc, docs), table("attachments")]);
  const photos = await Promise.all([...new Set(photoIds)].map(id => get(attachments, tenant, id)));
  if (photos.some(photo => !isPhoto(tenant, photo) || !matchesJob(photo, scope))) {
    return error(409, "One or more photos are unavailable for this job. Reopen the picker and try again.");
  }
  for (const photo of photos) {
    if (!await readImage(photo)) return error(400, "One or more files are not readable photos.");
  }
  const access = await managePortal(tenant, doc.id, "issue", customerId);
  const visit = access?.path && await openPortal(tenant, access.path.split("#")[1]);
  if (!visit || visit.status === "expired" || visit.invoiceDoc?.id !== doc.id) {
    return error(409, "Create a new portal link from the invoice before sharing these photos.");
  }
  const client = await table("customerportals");
  for (const photo of photos) {
    await client.upsertEntity({
      partitionKey: tenant, rowKey: shareKey(visit, photo.rowKey),
      portalId: visit.portalId, invoiceId: doc.id, customerId, attachmentId: photo.rowKey,
      blobPath: photo.blobPath, jobId: photo.jobId || "", jobNumber: photo.jobNumber || "",
      relatedWorkItemId: photo.relatedWorkItemId || "", relatedScheduleId: photo.relatedScheduleId || "",
      sharedAt: new Date().toISOString()
    }, "Merge");
  }
  return ok({ path: access.path });
}

async function sharedPhotos(tenant, visit) {
  if (!visit.invoiceDoc || !eligible(visit.invoiceDoc)) return [];
  const shares = await list("customerportals", tenant, ` and portalId eq '${escape(visit.portalId)}'`);
  if (!shares.length) return [];
  const attachments = await table("attachments");
  const photos = [];
  for (const share of shares) {
    if (share.invoiceId !== visit.invoiceDoc.id || share.customerId !== visit.invoiceDoc.customerId) continue;
    const photo = await get(attachments, tenant, share.attachmentId);
    if (matchesShare(share, tenant, visit, photo)) photos.push({ id: photo.rowKey, sharedAt: share.sharedAt });
  }
  return photos.sort((a, b) => String(b.sharedAt).localeCompare(String(a.sharedAt)));
}

async function sharedImage(tenant, visit, photoId) {
  if (!visit.invoiceDoc || !eligible(visit.invoiceDoc) || !validId(photoId)) return null;
  const share = await get(await table("customerportals"), tenant, shareKey(visit, photoId));
  if (!share) return null;
  const photo = await get(await table("attachments"), tenant, photoId);
  return matchesShare(share, tenant, visit, photo) ? readImage(photo) : null;
}

async function saveJobPhoto(client, tenant, job, invoice, actor, dataUrl) {
  const input = typeof dataUrl === "string" && dataUrl.length <= Math.ceil(MAX_UPLOAD_BYTES / 3) * 4 + 32
    ? /^data:image\/webp;base64,([a-zA-Z0-9+/=]+)$/.exec(dataUrl) : null;
  const type = "image/webp";
  const bytes = input ? Buffer.from(input[1], "base64") : Buffer.alloc(0);
  if (bytes.length > MAX_UPLOAD_BYTES || !validImage(bytes, type)) {
    return error(400, "The photo must be a WebP file up to 350 KB.");
  }
  const id = randomUUID();
  const date = new Date().toISOString();
  const name = `Job photo ${date.slice(0, 10)}.webp`;
  const blobPath = `${tenant}/${date.slice(0, 4)}/${date.slice(5, 7)}/${id}-photo`;
  const service = BlobServiceClient.fromConnectionString(process.env.STORAGE_CONNECTION_STRING);
  const container = service.getContainerClient("job-attachments");
  await container.createIfNotExists();
  const blob = container.getBlockBlobClient(blobPath);
  await blob.uploadData(bytes, { blobHTTPHeaders: { blobContentType: type, blobCacheControl: "private, no-store" } });
  try {
    await client.createEntity({
      partitionKey: tenant, rowKey: id, jobId: `document:${invoice.id}`, jobNumber: invoice.jobNumber || "",
      relatedWorkItemId: job.rowKey, category: "photo", originalFileName: name, fileName: name,
      blobPath, contentType: type, size: bytes.length, isArchived: false, createdAt: date, updatedAt: date,
      uploadedAt: date, uploadedById: actor.userId || "", uploadedBy: actor.displayName || actor.email || ""
    });
  } catch (e) {
    await blob.deleteIfExists().catch(() => {});
    throw e;
  }
  return ok({ id });
}

module.exports = { photoOptions, sharePhotos, sharedPhotos, sharedImage, saveJobPhoto, staffJobPhotos };
