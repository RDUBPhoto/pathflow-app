import { DOCUMENT, inject } from '@angular/core';
import type { CanMatchFn } from '@angular/router';
import { environment } from '../../../environments/environment';

export const exodusDomainHome: CanMatchFn = async () => {
  const location = inject(DOCUMENT).location;
  if (!location || location.protocol !== 'https:') return false;
  const appHost = new URL(environment.publicAppUrl).hostname.replace(/^www\./, '');
  if (location.hostname.replace(/^www\./, '') === appHost || location.hostname.endsWith('.azurestaticapps.net')) return false;

  try {
    const response = await fetch('/api/exodus-storefront?section=website-status', {
      credentials: 'omit', signal: AbortSignal.timeout(5000)
    });
    if (!response.ok) return false;
    const { customDomain } = await response.json() as { customDomain?: string };
    return customDomain === location.hostname;
  } catch {
    return false;
  }
};
