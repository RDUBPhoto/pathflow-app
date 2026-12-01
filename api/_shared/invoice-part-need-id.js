const { createHash } = require("node:crypto");

function rowKeyForInventoryNeed(invoiceId, line) {
  const lineId = String(line?.id ?? "").trim();
  const partName = String((line?.description || line?.code || line?.partName) ?? "").trim();
  const hash = createHash("sha1")
    .update([invoiceId, lineId, partName].join("|"))
    .digest("hex")
    .slice(0, 20);
  return `invoice-part-${hash}`;
}

module.exports = { rowKeyForInventoryNeed };
