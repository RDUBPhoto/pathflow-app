// Public storefront feed already published by Exodus through Mintt Instafeed.
const feedUrl = new URL("https://api.nfcube.com/feed/v6");
feedUrl.search = new URLSearchParams({ account: "htx8dy-0t.myshopify.com", fu: "0", fid: "0", limit: "20", client: "widget", handle: "" });
const minute = 60_000;
let posts = [];
let refreshAt = 0;
let staleAt = 0;
let pending;

function mediaUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.port &&
      /(^|\.)(cdninstagram\.com|fbcdn\.net)$/.test(url.hostname) ? url.href : "";
  } catch {
    return "";
  }
}

async function refresh() {
  try {
    const response = await fetch(feedUrl, { signal: AbortSignal.timeout(6000), redirect: "error" });
    if (!response.ok) throw new Error("The Instagram feed is unavailable.");
    const feed = await response.json();
    if (feed.meta?.username?.toLowerCase() !== "exodus4x4" || !Array.isArray(feed.data)) {
      throw new Error("Unexpected Instagram feed.");
    }
    const next = new Map();
    for (const item of feed.data.slice(0, 20)) {
      const path = /^https:\/\/(?:www\.)?instagram\.com\/(p|reel|tv)\/([\w-]+)\/?(?:\?.*)?$/.exec(item?.link);
      const poster = mediaUrl(item?.images?.standard_resolution?.url);
      if (!path || !poster || item.user?.username?.toLowerCase() !== "exodus4x4") continue;
      const [, type, code] = path;
      const caption = typeof item.caption?.text === "string" ? item.caption.text.split(/\r?\n/)[0].trim().slice(0, 140) : "";
      next.set(code, {
        code, url: "https://www.instagram.com/" + type + "/" + code + "/",
        poster, video: mediaUrl(item.videos?.standard_resolution?.url), caption
      });
    }
    posts = [...next.values()];
    refreshAt = Date.now() + 10 * minute;
    staleAt = Date.now() + 45 * minute;
  } catch {
    refreshAt = Date.now() + minute;
  }
}

async function readExodusSocialPosts() {
  if (Date.now() >= refreshAt) {
    pending ??= refresh().finally(() => { pending = undefined; });
    await pending;
  }
  return Date.now() < staleAt ? posts : [];
}

module.exports = { readExodusSocialPosts };
