import type { Router } from '@angular/router';

export function isPublicStorefrontRoute(router: Router): boolean {
  return router.routerState.snapshot.root.firstChild?.data['publicStorefront'] === true;
}
