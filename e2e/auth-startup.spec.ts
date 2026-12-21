import { expect, test } from '@playwright/test';

test('login stays in the SPA and shows remembered biometrics', async ({ page }) => {
  const email = 'regression@example.com';
  await page.addInitScript(seedEmail => {
    localStorage.setItem('pathflow.auth.passkey.pref', JSON.stringify({ [seedEmail]: true }));
    localStorage.setItem('pathflow.auth.passkey.last-email', seedEmail);
    localStorage.setItem('pathflow.local.passkeys', JSON.stringify([{
      email: seedEmail,
      credentialId: 'cmVncmVzc2lvbg',
      createdAt: new Date().toISOString()
    }]));
  }, email);

  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1, name: 'Run your shop from first call to pickup.' })).toBeVisible();

  const documentRequests: string[] = [];
  page.on('request', request => {
    if (request.resourceType() === 'document') documentRequests.push(request.url());
  });

  const started = Date.now();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL(/\/login$/);
  const prompt = page.getByRole('dialog', { name: 'Sign in with Face ID / Touch ID' });
  await expect(prompt).toBeVisible();
  expect(Date.now() - started).toBeLessThan(2500);
  expect(documentRequests, 'SPA login navigation must not request a new document').toEqual([]);

  expect(await prompt.evaluate(dialog => dialog.matches(':modal'))).toBe(true);
  expect(await prompt.evaluate(dialog => getComputedStyle(dialog, '::backdrop').backdropFilter)).toContain('blur(');
  await expect(prompt.getByRole('heading')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(prompt.getByRole('button', { name: 'Close biometric sign-in' })).toBeFocused();
  await prompt.getByRole('button', { name: 'Use password instead' }).click();
  await expect(prompt).toBeHidden();
  await expect(page.getByLabel('Password', { exact: true })).toBeFocused();
});

test('the public homepage loads its product previews and routes visitors to signup', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  const dashboard = page.getByRole('img', { name: /Pathflow dashboard showing/ });
  await expect.poll(() => dashboard.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);

  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Customer portal' }).click();
  await expect(page).toHaveURL(/#customer-portal$/);
  await expect(page.getByRole('heading', { name: 'One link for the whole visit.' })).toBeInViewport();

  const reports = page.getByRole('img', { name: /Invoiced Sales and Collections report/ });
  await reports.scrollIntoViewIfNeeded();
  await expect.poll(() => reports.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);

  await page.getByRole('banner').getByRole('link', { name: 'Get started', exact: true }).click();
  await expect(page).toHaveURL(/\/signup$/);
});

test('long workspace pages scroll with the mouse and keyboard', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 600 });
  await page.addInitScript(() => {
    localStorage.setItem('pathflow.dev.auth.user', JSON.stringify({
      role: 'admin', email: 'workspace-scroll@example.test', displayName: 'Workspace Scroll Admin'
    }));
  });
  await page.route(/\/api\/exodus-storefront\/admin\?section=overview/, route => route.fulfill({
    json: {
      visitors: 0, pageViews: 0, paidSalesMinor: 0, orderCount: 0, testOrderCount: 5, quoteRequests: 0,
      topPages: [], dailyViews: [],
      recentOrders: Array.from({ length: 5 }, (_, index) => ({
        id: `scroll-test-${index + 1}`, number: `TEST-ORDER-${index + 1}`, placedAt: '2026-01-01T12:00:00Z',
        customerName: 'Example Customer', totalMinor: 2000, currency: 'USD', paymentStatus: 'paid', isTest: true
      }))
    }
  }));

  await page.goto('/website-store/website');
  const content = page.getByRole('region', { name: 'Page content' });
  const lastOrder = content.getByRole('link', { name: 'TEST-ORDER-5' });
  await expect(lastOrder).toBeAttached();
  await expect(lastOrder).not.toBeInViewport();

  await content.getByRole('heading', { name: 'Website overview' }).hover();
  await page.mouse.wheel(0, 700);
  await expect(lastOrder).toBeInViewport();

  await content.focus();
  await page.keyboard.press('Home');
  await expect.poll(() => content.evaluate(element => element.scrollTop)).toBe(0);
  await page.keyboard.press('End');
  await expect(lastOrder).toBeInViewport();
});

test('website settings keep email bookmarks working and send edits only to the configured preview', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('pathflow.dev.auth.user', JSON.stringify({
      role: 'admin', email: 'website-admin@example.test', displayName: 'Website Admin'
    }));
  });
  const websiteUrl = 'https://app.example.test/exodus';
  const ownerPreviewUrl = 'https://preview.example.test/exodus';
  await page.route('**/api/exodus-storefront/admin?section=order-count', route => route.fulfill({
    json: { unreadCount: 0, websiteUrl, ownerPreviewUrl, websiteEnabled: true, editorPreviewAvailable: true }
  }));
  await page.route('**/api/exodus-storefront/admin?section=website-settings', route => route.fulfill({
    json: { website: { websiteUrl, enabled: true, domain: '', activeDomain: '', checks: {} } }
  }));
  await page.goto('/website-store/email-domain');
  await expect(page).toHaveURL(/\/website-store\/settings$/);
  await expect(page.getByRole('heading', { name: 'Customer email sender' })).toBeVisible();
  await expect(page.getByRole('switch', { name: 'Pathflow storefront' })).toBeChecked();
  await expect(page.getByRole('link', { name: 'View live site' })).toHaveAttribute('href', 'https://exodus4x4.com/');
  await expect(page.getByRole('link', { name: 'View preview' })).toHaveAttribute('href', ownerPreviewUrl);
  await expect(page.getByRole('link', { name: 'Site editor' })).toHaveAttribute('href', '/website-store/owner-preview-editor');
  await page.route('**/api/exodus-storefront/admin?section=design', route => route.fulfill({
    json: { editorPreviewAvailable: true }
  }));
  await page.route('**/api/exodus-storefront/admin', route => route.fulfill({ status: 403, json: {} }));
  await page.goto('/website-store/editor');
  await expect(page).toHaveURL(/\/website-store\/owner-preview-editor$/);
  await expect(page.getByRole('button', { name: 'Publish website' })).toHaveCount(0);
});

test('local preview loads the shared header and saves a draft without a third-party script download', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('pathflow.dev.auth.user', JSON.stringify({
      role: 'admin', email: 'preview@example.test', displayName: 'Preview Admin'
    }));
  });
  const actions: string[] = [];
  await page.route('**/*', route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.hostname !== 'localhost') return route.abort();
    if (!url.pathname.startsWith('/api/')) return route.continue();
    if (url.pathname === '/api/exodus-storefront/admin') {
      if (request.method() === 'POST') {
        actions.push(request.postDataJSON().action);
        return route.fulfill({ json: { revision: 'saved', published: '', previous: '' } });
      }
      return route.fulfill({ json: url.searchParams.get('section') === 'design'
        ? { draft: null, revision: '', published: '', previous: '', licenseKey: '' }
        : { unreadCount: 0, websiteEnabled: true, editorPreviewAvailable: false } });
    }
    if (url.pathname === '/api/exodus-storefront') {
      return route.fulfill({ json: { form: { buttonLabel: 'Contact us' }, products: [], posts: [], feed: [] } });
    }
    return route.fulfill({ status: 404, json: {} });
  });

  await page.goto('/website-store/editor');
  const header = page.getByRole('button', { name: 'Edit header', exact: true });
  await expect(header).toBeEnabled({ timeout: 20_000 });
  await expect(page.getByRole('button', { name: 'Publish to preview' })).toBeEnabled();
  const canvas = page.frameLocator('.editor-canvas iframe.gjs-frame').first();
  await expect(canvas.locator('[data-exodus-editor-header] .site-header')).toBeVisible();
  await header.click();
  await expect(canvas.locator('.site-header')).toBeVisible();
  await page.getByRole('button', { name: 'Save draft', exact: true }).click();
  await expect(page.getByText('Draft saved.', { exact: true })).toBeVisible();
  expect(actions).toEqual(['save-design']);
});
