import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';

test('the paid confirmation returns to the customer portal from its bottom action', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route('**/api/invoice-response?*', route => route.fulfill({ json: { ok: true, item: {
    invoiceNumber: 'INV-RETURN', customerName: 'Portal Customer', businessName: 'Test Shop',
    vehicle: '2023 Ford Bronco', amount: '0.00', paidAmount: 108.86, invoiceData: { total: 108.86 }
  } } }));
  await page.route('**/api/customer-portal', route => route.fulfill({ json: {
    businessName: 'Test Shop', vehicle: '2023 Ford Bronco', status: 'active', progress: 'Scheduled',
    payments: [], timeline: [], activity: []
  } }));
  await page.goto('/invoice-payment?invoiceId=paid-return&tenantId=portal-test#vp_fixture');
  await expect(page.getByRole('heading', { name: 'Your invoice is paid' })).toBeVisible();
  const summary = page.locator('.paid-summary');
  const back = page.locator('.paid-confirmation').getByRole('link', { name: 'Back to your portal' });
  await expect(page.getByRole('link', { name: 'Back to your visit' })).toHaveCount(0);
  await expect(back).toHaveClass(/\bbtn-primary\b/);
  await expect(back.locator('[data-icon="arrow-left"]')).toBeVisible();
  expect((await back.boundingBox())!.y).toBeGreaterThan((await summary.boundingBox())!.y + (await summary.boundingBox())!.height);
  await back.click();
  await expect(page).toHaveURL(/\/visit\/portal-test#vp_fixture$/);
  await expect(page.getByRole('heading', { name: '2023 Ford Bronco' })).toBeVisible();
});

test('Trail Run blocks slow visits, moves the vehicle, and respects reduced motion on mobile', async ({ page }, testInfo) => {
  let finish!: () => void;
  const wait = new Promise<void>(resolve => { finish = resolve; });
  await page.route('**/api/customer-portal', async route => {
    await wait;
    await route.fulfill({ json: {
      businessName: 'Trail Test Shop', vehicle: '2024 Jeep Wrangler', status: 'active', progress: 'Scheduled',
      payments: [], timeline: [], activity: []
    } });
  });
  const overlay = page.getByRole('dialog', { name: 'Loading...', exact: true });
  try {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.goto('/visit/trail-preview#vp_fixture');
    await expect(overlay).toBeVisible();
    expect(await overlay.evaluate(dialog => dialog.matches(':modal'))).toBe(true);
    const vehicle = overlay.locator('.trail-rig');
    await expect(vehicle).toHaveCSS('background-image', /\/trail-loader\/(pickup|jeep|gladiator|bronco|super-duty)\.svg/);
    const start = (await vehicle.boundingBox())!.x;
    await expect.poll(async () => Math.abs((await vehicle.boundingBox())!.x - start)).toBeGreaterThan(3);
    await page.keyboard.press('Escape');
    await expect(overlay).toBeVisible();
    await expect.poll(() => vehicle.evaluate(element => Number(getComputedStyle(element).opacity))).toBe(1);
    await overlay.screenshot({ path: testInfo.outputPath('trail-run-desktop.png'), animations: 'allow' });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(vehicle).toHaveCSS('animation-name', 'none');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    for (const name of ['pickup', 'jeep', 'gladiator', 'bronco', 'super-duty']) {
      const asset = await page.request.get(`/trail-loader/${name}.svg`);
      expect(asset.ok()).toBe(true);
      expect(asset.headers()['content-type']).toContain('image/svg+xml');
    }
    await overlay.screenshot({ path: testInfo.outputPath('trail-run-mobile-reduced-motion.png') });
  } finally {
    finish();
  }
  await expect(overlay).toBeHidden();
  await expect(page.getByRole('heading', { name: '2024 Jeep Wrangler' })).toBeVisible();
});

test('portal timeline supports mobile, themes, keyboard use and downloadable multipage paperwork', async ({ page }, testInfo) => {
  const payment = { kind: 'Payment', amount: 75, date: '2026-11-19T15:00:00Z', reference: 'deposit-reference' };
  const lines = Array.from({ length: 85 }, (_, index) => ({
    description: `Item ${index + 1}: suspension inspection and installation for the customer vehicle, including hardware checks and adjustments.`,
    quantity: 1, total: 100, subtotal: 100, unitPrice: 100
  }));
  const timeline = [
    ['quote', 'Quote & approval', 'file-text'], ['invoice', 'Invoice', 'receipt'], ['payment', 'Payment', 'credit-card'],
    ['schedule', 'Scheduled', 'calendar'], ['work', 'In the shop', 'tools'], ['ready', 'Ready for pickup', 'circle-check'], ['pickup', 'Picked up', 'flag']
  ].map(([id, label, icon], index) => ({
    id, label, icon, state: id === 'payment' ? 'due' : index < 4 ? 'complete' : index === 4 ? 'current' : 'upcoming',
    at: index <= 4 ? '2026-11-19T15:00:00Z' : '', description: 'Your visit details and customer paperwork are available here.',
    events: id === 'payment' ? [{ at: payment.date, label: 'Payment', paymentIndex: 0, stepId: 'payment' }] : []
  }));
  const visit = {
    businessName: 'Portal Test Shop', customerName: 'José Customer', vehicle: '2024 Jeep Wrangler', progress: 'In the shop',
    status: 'active', expiresAt: '', activity: [], timeline, appointment: null,
    quote: { id: 'quote-preview', number: 'QTE-PREVIEW', stage: 'accepted', total: 8500, subtotal: 8500, tax: 0,
      lines, canRespond: false, note: 'Please bring your keys.' },
    invoice: { id: 'invoice-preview', number: 'INV-PREVIEW', total: 8500, subtotal: 8500, tax: 0,
      balance: 8425, dueDate: '2026-11-21', lines, canPay: true }, payments: [payment]
  };
  await page.route('**/api/customer-portal', route => route.fulfill({ json: visit }));
  for (const theme of ['light', 'dark']) {
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`/visit/preview?fixture=${theme}-${width}#vp_fixture`);
      await page.evaluate(theme => {
        localStorage.setItem('pathflow.ui.theme', theme);
        document.documentElement.setAttribute('data-theme', theme);
        document.documentElement.setAttribute('data-bs-theme', theme);
        document.documentElement.style.colorScheme = theme;
      }, theme);
      await expect(page.getByRole('link', { name: 'Pay $8,425.00', exact: true }).first())
        .toHaveAttribute('href', '/invoice-payment?invoiceId=invoice-preview&tenantId=preview#vp_fixture');
      const timeline = page.getByRole('region', { name: 'Visit timeline', exact: true });
      const current = timeline.getByRole('button', { name: 'In the shop You are here' });
      const strip = timeline.locator('.timeline-steps');
      const details = timeline.locator('.timeline-details:visible');
      await expect(current).toHaveAttribute('aria-current', 'step');
      await expect(current).toHaveAttribute('aria-expanded', 'true');
      await expect(details).toHaveCount(1);
      await expect(details.getByRole('heading', { name: 'In the shop' })).toBeVisible();
      await expect.poll(() => current.evaluate(button => {
        const strip = button.closest('ol')!.getBoundingClientRect();
        const rect = button.getBoundingClientRect();
        return rect.left >= strip.left - 1 && rect.right <= strip.right + 1;
      })).toBe(true);
      expect(await strip.evaluate(list => ({
        rows: new Set(Array.from(list.children, child => child.getBoundingClientRect().top)).size,
        scrolls: list.scrollWidth > list.clientWidth
      }))).toEqual({ rows: 1, scrolls: width === 390 });
      expect((await details.boundingBox())!.y).toBeGreaterThanOrEqual((await strip.boundingBox())!.y + (await strip.boundingBox())!.height - 1);
      expect((await timeline.boundingBox())!.height).toBeLessThan(225);
      await timeline.screenshot({ path: testInfo.outputPath(`timeline-current-${theme}-${width}.png`) });
      const quoteStep = timeline.getByRole('button', { name: /^Quote & approval / });
      await quoteStep.focus();
      await page.keyboard.press('Enter');
      await expect(quoteStep).toHaveAttribute('aria-expanded', 'true');
      await expect(current).toHaveAttribute('aria-expanded', 'false');
      await expect(details).toHaveCount(1);
      await expect(timeline.getByRole('button', { name: 'Download quote', exact: true })).toBeVisible();
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
      await timeline.screenshot({ path: testInfo.outputPath(`timeline-${theme}-${width}.png`) });
      await page.keyboard.press('Enter');
      await expect(quoteStep).toHaveAttribute('aria-expanded', 'false');
      await expect(details).toHaveCount(0);
    }
  }
  const panel = page.getByRole('region', { name: 'Visit timeline', exact: true });
  for (const [step, button, filename] of [
    ['Quote & approval', 'Download quote', 'quote-QTE-PREVIEW.pdf'],
    ['Invoice', 'Download invoice', 'invoice-INV-PREVIEW.pdf'],
    ['Payment', 'Receipt · $75.00', 'receipt-INV-PREVIEW-1.pdf']
  ]) {
    const trigger = panel.getByRole('button', { name: new RegExp('^' + step.replace('&', '\\&') + ' ') });
    if (await trigger.getAttribute('aria-expanded') !== 'true') await trigger.click();
    const download = page.waitForEvent('download');
    await panel.getByRole('button', { name: button, exact: true }).click();
    const file = await download;
    expect(file.suggestedFilename()).toBe(filename);
    expect(await file.failure()).toBeNull();
    await file.saveAs(testInfo.outputPath(filename));
    const bytes = await readFile((await file.path())!);
    expect(bytes.subarray(0, 5).toString()).toBe('%PDF-');
    expect(bytes.length).toBeGreaterThan(1000);
    if (!filename.startsWith('receipt-')) expect((bytes.toString('latin1').match(/\/Type \/Page\b/g) || []).length).toBeGreaterThan(1);
  }
  visit.invoice.balance = 0;
  visit.invoice.canPay = false;
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(page.getByRole('link', { name: /^Pay / })).toHaveCount(0);
});
