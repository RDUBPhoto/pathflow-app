const { createHash } = require("node:crypto");
const { BlobServiceClient } = require("@azure/storage-blob");
const { InvalidInput, json } = require("./exodus-storefront");

const MAX_BYTES = 350 * 1024;
const MAX_PHOTO_REQUEST_BYTES = Math.ceil(MAX_BYTES / 3) * 4 + 24032;
const VERSION = /^[0-9a-f]{64}$/;
const JPEG_START = Buffer.from("ffd8ff", "hex");
const JPEG_END = Buffer.from("ffd9", "hex");

function digest(value) {
  return createHash("sha256").update(value).digest("hex");
}

function photoPrefix(id) {
  return `/api/exodus-storefront?photo=${encodeURIComponent(id)}&v=`;
}

function productPhotoUrl(id, version) {
  return photoPrefix(id) + version;
}

function isProductPhotoUrl(id, value) {
  const prefix = photoPrefix(id);
  return typeof value === "string" && value.startsWith(prefix) && VERSION.test(value.slice(prefix.length));
}

function isJpeg(bytes) {
  return bytes.length >= 5 && bytes.length <= MAX_BYTES &&
    bytes.subarray(0, 3).equals(JPEG_START) && bytes.subarray(-2).equals(JPEG_END);
}

function decodeProductPhoto(value) {
  const match = typeof value === "string" && /^data:image\/jpeg;base64,([a-zA-Z0-9+/]+={0,2})$/.exec(value);
  const encoded = match?.[1] || "";
  const bytes = Buffer.from(encoded, "base64");
  if (!isJpeg(bytes) || bytes.toString("base64") !== encoded) {
    throw new InvalidInput("Choose a valid JPEG product photo up to 350 KB after compression.");
  }
  return { bytes, version: digest(bytes) };
}

function photoContainer() {
  return BlobServiceClient.fromConnectionString(process.env.STORAGE_CONNECTION_STRING).getContainerClient("storefront-product-photos");
}

function photoKey(tenantId, id, version) {
  return `${tenantId}/${digest(id)}/${version}.jpg`;
}

async function saveProductPhoto(tenantId, id, photo) {
  const container = photoContainer();
  await container.createIfNotExists();
  const blob = container.getBlockBlobClient(photoKey(tenantId, id, photo.version));
  try {
    await blob.uploadData(photo.bytes, {
      conditions: { ifNoneMatch: "*" }, blobHTTPHeaders: { blobContentType: "image/jpeg" }
    });
  } catch (error) {
    if (error?.statusCode !== 412 && error?.code !== "BlobAlreadyExists") throw error;
  }
}

async function productPhotoResponse(tenantId, id, currentPhoto, version) {
  const missing = json(404, { error: "Product photo not found." });
  if (typeof version !== "string" || !VERSION.test(version) || currentPhoto !== productPhotoUrl(id, version)) return missing;
  const blob = photoContainer().getBlockBlobClient(photoKey(tenantId, id, version));
  try {
    const { contentLength } = await blob.getProperties();
    if (!contentLength || contentLength > MAX_BYTES) return missing;
    const bytes = await blob.downloadToBuffer(0, contentLength);
    if (!isJpeg(bytes) || digest(bytes) !== version) return missing;
    return {
      status: 200, body: bytes, isRaw: true,
      headers: { "content-type": "image/jpeg", "cache-control": "no-store", "x-content-type-options": "nosniff" }
    };
  } catch (error) {
    if (error?.statusCode === 404) return missing;
    throw error;
  }
}

module.exports = { MAX_PHOTO_REQUEST_BYTES, decodeProductPhoto, isProductPhotoUrl, productPhotoUrl, saveProductPhoto, productPhotoResponse };
