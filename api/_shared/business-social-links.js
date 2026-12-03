const BUSINESS_SOCIAL_LINKS_KEY = "business.socialLinks";
const hosts = {
  instagram: new Set(["instagram.com", "www.instagram.com"]),
  facebook: new Set(["facebook.com", "www.facebook.com", "m.facebook.com", "web.facebook.com"])
};
const reserved = {
  instagram: new Set(["accounts", "explore", "p", "reel", "reels", "stories", "direct"]),
  facebook: new Set(["share", "sharer", "dialog", "login", "help", "watch", "reel", "reels", "groups", "marketplace", "events", "settings", "l.php"])
};

function profileUrl(platform, value) {
  if (typeof value !== "string" || value.length > 2048 || !hosts[platform]) return "";
  let url;
  try { url = new URL(value.trim()); } catch { return ""; }
  if (url.protocol !== "https:" || url.username || url.password || url.port || !hosts[platform].has(url.hostname)) return "";
  const path = url.pathname.replace(/\/+$/, "");
  if (platform === "facebook" && path === "/profile.php") {
    const id = url.searchParams.get("id");
    return /^\d+$/.test(id || "") ? `https://www.facebook.com/profile.php?id=${id}` : "";
  }
  const handle = path.match(/^\/([a-z0-9._-]+)$/i)?.[1];
  const namedFacebookPage = platform === "facebook" && /^\/(?:people|pages|p)\/[a-z0-9._%~-]+\/\d+$/i.test(path);
  if (!(handle && !reserved[platform].has(handle.toLowerCase()) || namedFacebookPage)) return "";
  return `https://www.${platform}.com${path}`;
}

function publicSocialLinks(value) {
  return Object.fromEntries(Object.keys(hosts).flatMap(platform => {
    const url = profileUrl(platform, value?.[platform]);
    return url ? [[platform, url]] : [];
  }));
}

module.exports = { BUSINESS_SOCIAL_LINKS_KEY, publicSocialLinks };
