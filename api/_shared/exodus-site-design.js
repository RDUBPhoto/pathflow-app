const { createHash } = require("node:crypto");
const { BlobServiceClient } = require("@azure/storage-blob");
const { InvalidInput, StorefrontConflict, field } = require("./exodus-storefront");

const MAX_DESIGN_REQUEST_BYTES = 1_500_000;
const pageKey = /^[a-z][a-z0-9-]{0,47}$/;
const revisionKey = /^[a-f0-9]{64}$/;
const emptyDesign = { draft: "", published: "", previous: "" };

function container() {
  return BlobServiceClient.fromConnectionString(process.env.STORAGE_CONNECTION_STRING)
    .getContainerClient("exodus-site-designs");
}

function blob(tenantId, name) {
  return container().getBlockBlobClient(tenantId + "/" + name + ".json");
}

async function read(client) {
  try {
    const result = await client.download();
    const chunks = [];
    for await (const chunk of result.readableStreamBody) chunks.push(chunk);
    return { data: JSON.parse(Buffer.concat(chunks).toString("utf8")), etag: result.etag };
  } catch (error) {
    if (error.statusCode === 404) return null;
    throw error;
  }
}

function write(client, value, conditions) {
  return client.uploadData(Buffer.from(JSON.stringify(value)), {
    conditions, blobHTTPHeaders: { blobContentType: "application/json" }
  });
}

async function storeRevision(tenantId, content) {
  const revision = createHash("sha256").update(JSON.stringify(content)).digest("hex");
  try {
    await write(blob(tenantId, revision), content, { ifNoneMatch: "*" });
  } catch (error) {
    if (error.statusCode !== 409 && error.statusCode !== 412) throw error;
  }
  return revision;
}

function designFields(body) {
  if (!body.project || typeof body.project !== "object" || Array.isArray(body.project) ||
      !Array.isArray(body.pages) || body.pages.length > 20) {
    throw new InvalidInput("Save a website design with up to 20 pages.");
  }
  const ids = new Set();
  const pages = body.pages.map(page => {
    const key = field(page?.key, "Page address", 48, true);
    if (!pageKey.test(key) || ids.has(key) || key === "checkout" || key === "operations") {
      throw new InvalidInput("Each page needs a unique address with lowercase letters, numbers and dashes.");
    }
    ids.add(key);
    return {
      key, title: field(page.title, "Page title", 120, true),
      html: field(page.html, "Page markup", 180_000),
      css: field(page.css, "Page styles", 100_000)
    };
  });
  return { project: body.project, pages };
}

async function head(tenantId) {
  const snapshot = await read(blob(tenantId, "state"));
  return { ...emptyDesign, ...snapshot?.data, etag: snapshot?.etag || "" };
}

async function revision(tenantId, key) {
  if (!revisionKey.test(key)) return null;
  const document = await read(blob(tenantId, key));
  if (!document) throw new Error("Storefront design revision is missing.");
  return document.data;
}

async function readDesignAdmin(tenantId) {
  const { draft, published, previous, etag } = await head(tenantId);
  return {
    draft: await revision(tenantId, draft), published, previous, revision: etag,
    licenseKey: process.env.EXODUS_STUDIO_SDK_KEY || ""
  };
}

async function readPublishedDesign(tenantId, page) {
  const { published } = await head(tenantId);
  const design = await revision(tenantId, published);
  return {
    page: pageKey.test(page || "") ? design?.pages.find(item => item.key === page) || null : null,
    header: design?.pages.find(item => item.key === "header") || null,
    footer: design?.pages.find(item => item.key === "footer") || null
  };
}

async function saveDesign(tenantId, body) {
  const { etag, ...state } = await head(tenantId);
  if (body.revision !== etag) {
    throw new StorefrontConflict("The website design changed in another session. Reopen the editor and try again.");
  }
  await container().createIfNotExists();
  if (body.action === "save-design" || body.action === "publish-design") {
    const { project, pages } = designFields(body);
    state.draft = await storeRevision(tenantId, { project, pages });
    if (body.action === "publish-design") {
      const published = pages.length ? await storeRevision(tenantId, { pages }) : "";
      if (published !== state.published) {
        state.previous = state.published;
        state.published = published;
      }
    }
  } else {
    [state.published, state.previous] = [state.previous, state.published];
  }
  try {
    const saved = await write(blob(tenantId, "state"), state, etag ? { ifMatch: etag } : { ifNoneMatch: "*" });
    return { revision: saved.etag, published: state.published, previous: state.previous };
  } catch (error) {
    if (error.statusCode !== 409 && error.statusCode !== 412) throw error;
    throw new StorefrontConflict("The website design changed in another session. Reopen the editor and try again.");
  }
}

module.exports = { MAX_DESIGN_REQUEST_BYTES, readDesignAdmin, readPublishedDesign, saveDesign };
