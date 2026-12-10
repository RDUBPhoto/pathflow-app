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
