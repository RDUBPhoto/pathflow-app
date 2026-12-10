const FEED_URL = "https://www.youtube.com/feeds/videos.xml?channel_id=UCHvrLvamnltXb17GwnqygYQ";
const FRESH_FOR_MS = 10 * 60_000;
const KEEP_FOR_MS = 24 * 60 * 60_000;
const RETRY_AFTER_MS = 60_000;
const MAX_FEED_BYTES = 128 * 1024;

let cachedFeed;
let refreshInProgress;

async function refreshFeed() {
  try {
    const response = await fetch(FEED_URL, {
      headers: { accept: "application/atom+xml, application/xml" },
      signal: AbortSignal.timeout(5000)
    });
    if (!response.ok) throw new Error("YouTube uploads returned HTTP " + response.status);
    const xml = await response.text();
    if (Buffer.byteLength(xml) > MAX_FEED_BYTES || /<!DOCTYPE/i.test(xml) ||
        !/<feed\b[^>]*xmlns="http:\/\/www\.w3\.org\/2005\/Atom"/.test(xml)) {
      throw new Error("YouTube returned an invalid uploads feed");
    }
    const updatedAt = Date.now();
    cachedFeed = { xml, updatedAt, refreshAfter: updatedAt + FRESH_FOR_MS };
    return xml;
  } catch (error) {
    const now = Date.now();
    if (cachedFeed && now - cachedFeed.updatedAt < KEEP_FOR_MS) {
      cachedFeed.refreshAfter = Math.min(now + RETRY_AFTER_MS, cachedFeed.updatedAt + KEEP_FOR_MS);
      return cachedFeed.xml;
    }
    throw error;
  }
}

function readExodusYouTubeFeed() {
  if (cachedFeed && Date.now() < cachedFeed.refreshAfter) return Promise.resolve(cachedFeed.xml);
  refreshInProgress ??= refreshFeed().finally(() => {
    refreshInProgress = undefined;
  });
  return refreshInProgress;
}

module.exports = { readExodusYouTubeFeed };
