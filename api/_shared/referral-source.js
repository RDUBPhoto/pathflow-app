// The marketing answer is independent of the intake channel (web, phone, SMS).
// Never use arbitrary message text as a report dimension.
const answers = new Map([
  ["youtube", "YouTube"], ["facebook", "Facebook"], ["google search", "Google Search"],
  ["friend", "Friend"], ["drove by", "Drove By"], ["instagram", "Instagram"], ["other", "Other"]
]);

function normalizeReferral(value) {
  return typeof value === "string" ? answers.get(value.trim().toLowerCase()) || "" : "";
}

// The original Squarespace footer appends the selection to its URL-encoded message.
// Match only its final answer, never a reference to a brand in the free-form request.
function leadReferral(row) {
  const answer = normalizeReferral(row.referralSource);
  if (answer) return answer;
  if (row.intakeSource !== "website-widget" && row.source !== "website-widget") return "";
  const lastLine = String(row.message || "").trimEnd().split("\n").pop();
  return normalizeReferral(/^Heard about us:\s*(.+)$/i.exec(lastLine)?.[1]);
}

function customerReferral(row, history) {
  const answer = normalizeReferral(row.referralSource);
  if (answer) return answer;
  if (!history && row.notesHistory) {
    try { history = Array.isArray(row.notesHistory) ? row.notesHistory : JSON.parse(row.notesHistory); }
    catch { history = []; }
  }
  for (const entry of [...(Array.isArray(history) ? history : []), { text: row.notes }]) {
    const text = String(entry?.text || "");
    if (!text.includes("[Web Lead - website-widget")) continue;
    for (const block of text.split(/(?=^\[Web Lead)/m)) {
      if (!block.startsWith("[Web Lead - website-widget •")) continue;
      const source = leadReferral({ source: "website-widget", message: block });
      if (source) return source;
    }
  }
  return "";
}

module.exports = { normalizeReferral, leadReferral, customerReferral };
