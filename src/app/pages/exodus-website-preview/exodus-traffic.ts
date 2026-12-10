type StorefrontPage = 'home' | 'shop' | 'product' | 'services' | 'builds' | 'checkout';

const storageKey = 'exodus.browser-session';
const sessionTimeout = 30 * 60 * 1000;

export function recordStorefrontView(page: StorefrontPage): void {
  if (typeof window === 'undefined') return;
  const privacy = navigator as Navigator & { globalPrivacyControl?: boolean };
  if (privacy.globalPrivacyControl || privacy.doNotTrack === '1' || privacy.doNotTrack === 'yes') return;

  try {
    const now = Date.now();
    const previous = JSON.parse(sessionStorage.getItem(storageKey) || 'null') as { id: string; viewedAt: number } | null;
    const sessionId = previous?.id && now >= previous.viewedAt && now - previous.viewedAt < sessionTimeout
      ? previous.id : crypto.randomUUID();
    sessionStorage.setItem(storageKey, JSON.stringify({ id: sessionId, viewedAt: now }));
    void fetch('/api/exodus-storefront', {
      method: 'POST', credentials: 'omit', keepalive: true, referrer: `${window.location.origin}/`,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'page-view', page, sessionId })
    }).catch(() => {});
  } catch {
    // The storefront still works when browser storage is disabled.
  }
}
