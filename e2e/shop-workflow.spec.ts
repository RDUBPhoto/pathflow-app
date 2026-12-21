import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { expectCloseAlignment } from './close-alignment';
import { QUOTE_LABOR_NOTICE } from '../src/app/utils/quote-labor';

async function downloadPdf(page: Page, button: Locator, filename: RegExp) {
  const downloaded = page.waitForEvent('download');
  await button.click();
  const file = await downloaded;
  expect(file.suggestedFilename()).toMatch(filename);
  expect(await file.failure()).toBeNull();
  const bytes = await readFile((await file.path())!);
  expect(bytes.subarray(0, 5).toString()).toBe('%PDF-');
  expect(bytes.length).toBeGreaterThan(1000);
  return bytes;
}

async function staffWorkspace(request: APIRequestContext, email = `shop-${randomUUID()}@example.test`, password = randomUUID()): Promise<string> {
  const signup = await request.post('/api/access', {
    data: { op: 'password-signup', email, password, displayName: 'Shop QA', phone: '5125550100' }
  });
  expect(signup.ok()).toBeTruthy();
  const setup = await request.post('/api/access', { data: { op: 'bootstrap', locations: ['Shop QA'] } });
  expect(setup.ok()).toBeTruthy();
  const profile = await setup.json();
  return profile.defaultLocationId || profile.tenantId || profile.profile?.defaultLocationId;
}

async function signInToDashboard(page: Page, email: string, password: string): Promise<void> {
  await page.goto('/login');
  await page.locator('input[placeholder="you@company.com"]').fill(email);
  await page.locator('input[placeholder="Enter password"]').fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL(/\/dashboard$/);
}

test('a password session reaches the dashboard and survives reload', async ({ page, request }) => {
  const email = `browser-${randomUUID()}@example.test`;
  const password = randomUUID();
  await staffWorkspace(request, email, password);
  await signInToDashboard(page, email, password);
  await expect(page.getByText('Leads', { exact: true }).first()).toBeVisible();
  await page.reload();
  await expect(page.getByText('Leads', { exact: true }).first()).toBeVisible();
});

test('the customer portal shows the uploaded logo instead of the business name', async ({ page }) => {
  const logoUrl = '/api/brandingUpload?blob=primary-location%2Fshop.png';
  let logoSetting = logoUrl;
  let logoAvailable = true;
  await page.route('**/api/customer-portal', route => route.fulfill({ json: {
    businessName: 'Exodus 4x4', businessLogoUrl: logoSetting, vehicle: '2023 Ford Bronco',
    customerName: 'Demo Customer', progress: 'Scheduled', status: 'active',
    timeline: [], activity: [], payments: [], appointment: null, quote: null, invoice: null
  } }));
  await page.route('**/api/brandingUpload?**', route => logoAvailable
    ? route.fulfill({ path: 'public/exodus-logo.png' }) : route.fulfill({ status: 404 }));
  await page.setViewportSize({ width: 375, height: 844 });
  await page.goto('/visit/primary-location#logo-fixture');
  const header = page.locator('.visit-header');
  const logo = header.getByRole('img', { name: 'Exodus 4x4' });
  await expect(header.getByRole('heading', { name: '2023 Ford Bronco' })).toBeVisible();
  await expect(logo).toHaveAttribute('src', logoUrl);
  await expect.poll(() => logo.evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  await expect(header.getByText('Exodus 4x4', { exact: true })).toHaveCount(0);

  logoAvailable = false;
  await page.reload();
  await expect(header.getByText('Exodus 4x4', { exact: true })).toBeVisible();
  await expect(logo).toHaveCount(0);

  logoSetting = '';
  await page.reload();
  await expect(header.getByText('Exodus 4x4', { exact: true })).toBeVisible();
  await expect(logo).toHaveCount(0);
});

test('the customer portal shows the original payment and full return after refreshing', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  let returned = false;
  await page.route('**/api/customer-portal', route => route.fulfill({ json: {
    businessName: 'Test Shop', customerName: 'Portal Test Customer', vehicle: 'Ford Bronco',
    progress: 'Invoice available', status: 'active', timeline: [], activity: [], appointment: null, quote: null,
    invoice: { id: 'return-invoice', number: 'INV-RETURN', total: returned ? 0 : 159.07, balance: 0, lines: [],
      canPay: false, returnCredit: returned ? 159.07 : 0 },
    payments: [
      { kind: 'Payment', amount: 159.07, method: 'Card', date: '2026-12-07T19:00:00Z' },
      ...(returned ? [{ kind: 'Refund', amount: 159.07, invoiceCredit: 159.07, date: '2026-12-08T19:00:00Z' }] : [])
    ]
  } }));
  await page.goto('/visit/primary-location#return-fixture');
  const history = page.getByRole('region', { name: 'Transaction history' });
  await expect(history.getByRole('row').filter({ hasText: 'Payment' })).toBeVisible();
  returned = true;
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  const refund = history.getByRole('row').filter({ hasText: 'Refund' });
  await expect(refund).toContainText('-$159.07');
  await expect(refund).toContainText('Invoice credit: $159.07');
  await expect(history.getByRole('row').nth(1)).toContainText('Refund');
  await expect(history.getByRole('row').nth(2)).toContainText('Payment');
  await downloadPdf(page, refund.getByRole('button', { name: 'Download confirmation' }), /^receipt-INV-RETURN-2\.pdf$/);
});

test('staff record SMS consent from the profile only for the saved primary phone', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('pathflow.dev.auth.user', JSON.stringify({
    role: 'admin', email: 'consent-qa@example.test', displayName: 'Consent QA'
  })));
  const customer = { id: 'sms-consent-customer', name: 'Consent Test', firstName: 'Consent', lastName: 'Test', phone: '+15125550123' };
  let consentStatus = 'not-recorded';
  let outgoingTexts = 0;
  let written: Record<string, unknown> | undefined;
  await page.route('**/api/**', route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/api/customers') return route.fulfill({ json: [customer] });
    if (url.pathname === '/api/sms') {
      if (request.method() === 'POST') {
        const body = request.postDataJSON();
        if (body.op !== 'record-customer-consent') outgoingTexts++;
        written = body;
        consentStatus = 'opted-in';
      }
      if (request.method() === 'POST' || url.searchParams.get('scope') === 'customer-consent') {
        return route.fulfill({ json: { ok: true, customerId: customer.id, phone: customer.phone,
          status: consentStatus, recordedBy: 'consent-qa@example.test', confirmedAt: new Date().toISOString() } });
      }
    }
    const list = ['/api/schedule', '/api/lanes', '/api/workitems'].includes(url.pathname);
    return route.fulfill({ json: list ? [] : { ok: true, items: [], tasks: [] } });
  });
  await page.goto(`/customers/${customer.id}`);
  const action = page.getByRole('button', { name: 'Record SMS Consent', exact: true });
  const phone = page.getByRole('textbox', { name: 'Phone', exact: true });
  await expect(action).toBeVisible();
  await phone.fill('5125550100');
  await expect(action).toHaveCount(0);
  await expect(page.getByText('Save the new primary phone to check SMS consent.')).toBeVisible();
  await phone.fill('5125550123');
  await action.click();
  const dialog = page.getByRole('dialog', { name: 'Record SMS Consent' });
  const confirm = dialog.getByRole('button', { name: 'Record consent', exact: true });
  await expect(dialog).toContainText(customer.phone);
  await dialog.getByRole('combobox', { name: /How did the customer agree/ }).selectOption('signed-form');
  await dialog.getByRole('textbox', { name: /Consent note or reference/ }).fill('Signed service intake #42');
  await expect(confirm).toBeDisabled();
  await dialog.getByRole('checkbox').check();
  await confirm.click();
  expect(written).toMatchObject({ customerId: customer.id, phone: customer.phone, consentMethod: 'signed-form',
    reference: 'Signed service intake #42', attested: true });
  expect(outgoingTexts).toBe(0);
  await expect(dialog).toBeHidden();
  await expect(page.getByText('Consent recorded', { exact: true })).toBeVisible();
  await expect(page.getByText(/consent-qa@example.test/).first()).toBeVisible();
  consentStatus = 'opted-out';
  await page.reload();
  await expect(page.getByText('Opted out', { exact: true })).toBeVisible();
  await expect(action).toHaveCount(0);
});

test('quote timeline keeps one row per send, including failed channels and late SMS failures', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('pathflow.dev.auth.user', JSON.stringify({
      role: 'admin', email: 'delivery-qa@example.test', displayName: 'Delivery QA'
    }));
  });
  const id = 'quote-delivery-qa';
  const customer = { id: 'delivery-customer', name: 'Demo Customer', email: 'delivery@example.test', phone: '+15125550123' };
  const sendId = randomUUID();
  const legacy = ['email', 'SMS'].map((channel, index) => ({
    id: `legacy-${index}`, createdAt: '2026-12-07T19:00:00.000Z', message: `Quote sent to customer by ${channel}.`, createdBy: 'Previous sender'
  }));
  let document = { id, customerId: customer.id, customerName: customer.name, documentType: 'quote',
    invoiceNumber: 'QTE-SEND-QA', stage: 'draft', timeline: legacy };
  let allowSend = false;
  let failedLater = false;
  await page.route('**/api/**', route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/api/service-documents') {
      if (url.searchParams.has('timelineDocumentId')) return route.fulfill({
        json: { failedTexts: failedLater ? [{ id: sendId, reason: 'Carrier could not reach the recipient' }] : [] }
      });
      if (request.method() === 'POST') {
        document = request.postDataJSON().document;
        return route.fulfill({ json: { id, revision: randomUUID() } });
      }
      return route.fulfill({ json: { items: [{ id, revision: 'fixture', document }] } });
    }
    if (url.pathname === '/api/customers') return route.fulfill({ json: [customer] });
    if (url.pathname === '/api/customer-portal') return route.fulfill({ json: { status: 'active', path: '/visit/primary-location#fixture' } });
    if (url.pathname === '/api/quote-response' && request.method() === 'POST') {
      const { quoteId, publicToken } = request.postDataJSON();
      return route.fulfill({ json: { ok: true, quoteId, publicToken } });
    }
    if (url.pathname === '/api/email' && request.method() === 'POST') return allowSend
      ? route.fulfill({ json: { ok: true } })
      : route.fulfill({ status: 503, json: { error: 'Email sender is not configured' } });
    if (url.pathname === '/api/sms' && request.method() === 'POST') return route.fulfill({
      json: allowSend ? { ok: true, id: sendId, deliveryStatus: 'queued' }
        : { ok: true, deliveryStatus: 'failed', error: 'Recipient number is unavailable' }
    });
    const list = ['/api/schedule', '/api/lanes', '/api/workitems'].includes(url.pathname);
    return route.fulfill({ json: list ? [] : { ok: true, items: [], tasks: [] } });
  });

  await page.goto(`/quotes/${id}`);
  const timeline = page.locator('.timeline-card');
  await expect(timeline.getByText('Quote sent to customer by email and SMS.', { exact: true })).toHaveCount(1);
  await page.getByRole('button', { name: 'Send Quote', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Send Quote' });
  await dialog.getByRole('button', { name: 'Send Now', exact: true }).click();
  await expect(dialog).toContainText('Email sender is not configured');
  await expect.poll(() => document.timeline.length).toBe(3);
  expect(document.stage).toBe('draft');
  await page.reload();
  const failure = timeline.locator('.timeline-content.is-error-entry');
  await expect(failure).toContainText('Quote could not be sent.');
  await expect(failure).toContainText('SMS failed: Recipient number is unavailable');

  allowSend = true;
  await page.getByRole('button', { name: 'Send Quote', exact: true }).click();
  await dialog.getByRole('button', { name: 'Send Now', exact: true }).click();
  await expect(timeline.getByText('Quote sent to customer by email and SMS.', { exact: true })).toHaveCount(2);
  await expect.poll(() => document.stage).toBe('sent');
  expect(document.timeline).toHaveLength(4);
  failedLater = true;
  await page.reload();
  await expect(timeline.getByText('Quote sent to customer by email.', { exact: true })).toBeVisible();
  await expect(timeline.getByText('SMS failed: Carrier could not reach the recipient', { exact: true })).toBeVisible();
});

test('customer profile, quote, and invoice open the selected customer portal in a new tab', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('pathflow.dev.auth.user', JSON.stringify({
      role: 'admin', email: 'portal-links@example.test', displayName: 'Portal Links QA'
    }));
  });
  const customerId = 'portal-link-customer';
  const customer = { id: customerId, name: 'Portal Link Customer', firstName: 'Portal', lastName: 'Link Customer' };
  const documents = ['quote', 'invoice'].map(documentType => {
    const id = `portal-${documentType}`;
    return { id, revision: '1', document: {
      id, customerId, customerName: customer.name, documentType, stage: 'sent',
      invoiceNumber: documentType === 'quote' ? 'QTE-PORTAL' : 'INV-PORTAL'
    } };
  });

  await page.context().route('**/api/**', route => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (pathname === '/api/service-documents') return route.fulfill({ json: { items: documents } });
    if (pathname === '/api/customers') return route.fulfill({ json: [customer] });
    if (pathname === '/api/customer-portal') {
      if (request.method() === 'POST') {
        const { action, documentId } = request.postDataJSON();
        return route.fulfill({ json: action === 'revoke'
          ? { status: 'revoked' }
          : { status: 'active', path: `/visit/primary-location#${documentId}-fixture` } });
      }
      return route.fulfill({ json: { customerName: customer.name, vehicle: 'Shop Test Vehicle', status: 'active',
        timeline: [], activity: [], payments: [], appointment: null, quote: null, invoice: null } });
    }
    const list = ['/api/schedule', '/api/lanes', '/api/workitems'].includes(pathname);
    return route.fulfill({ json: list ? [] : { ok: true, items: [], tasks: [] } });
  });

  for (const [path, documentId, width] of [
    [`/customers/${customerId}`, 'portal-quote', 390],
    ['/quotes/portal-quote', 'portal-quote', 1440],
    ['/invoices/portal-invoice', 'portal-invoice', 1440]
  ] as const) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(path);
    await page.getByRole('button', { name: 'Customer Portal', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Customer Portal', exact: true });
    if (path.startsWith('/customers/')) await dialog.getByRole('combobox', { name: 'Visit' }).selectOption(documentId);
    const open = dialog.getByRole('link', { name: 'Open portal in a new tab' });
    const url = new URL(`/visit/primary-location#${documentId}-fixture`, page.url()).href;
    await expect(open).toHaveAttribute('href', url);
    await expect(dialog.getByRole('button', { name: 'Copy link' })).toBeVisible();
    const [newTab] = await Promise.all([page.context().waitForEvent('page'), open.click()]);
    await expect(newTab).toHaveURL(url);
    expect(await newTab.evaluate(() => window.opener === null)).toBeTruthy();
    await newTab.close();
    await expect(dialog).toBeVisible();
    if (documentId === 'portal-invoice') {
      await dialog.getByRole('button', { name: 'Revoke link' }).click();
      await expect(dialog.getByRole('button', { name: 'Create new link' })).toBeVisible();
      await expect(open).toHaveCount(0);
    }
  }
});

test('an open mobile visit refreshes from an accepted quote to the issued invoice', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.clock.install();
  const visitPath = '/visit/primary-location#vp_resume_fixture';
  let stage = 'sent';
  let responseStatus = 200;
  const quote = { id: 'resume-quote', number: 'QTE-RESUME', total: 150, lines: [] };
  const invoice = { id: 'resume-invoice', number: 'INV-RESUME', total: 150, balance: 150, canPay: true, lines: [] };
  const step = (id: string, label: string, state: string, description: string) => ({
    id, label, state, description, events: [], at: '', icon: 'file-text'
  });
  await page.route('**/api/quote-response', route => {
    expect(route.request().postDataJSON()).toMatchObject({ action: 'accept', quoteId: quote.id });
    stage = 'accepted';
    return route.fulfill({ json: { ok: true, stage } });
  });
  await page.route('**/api/customer-portal', route => {
    expect(route.request().headers()['x-visit-token']).toBe('vp_resume_fixture');
    if (responseStatus !== 200) return route.fulfill({ status: responseStatus, json: { error: 'Visit link unavailable.' } });
    const issued = stage === 'issued';
    return route.fulfill({ json: {
      status: 'active', progress: issued ? 'Invoice available' : stage === 'sent' ? 'Quote ready' : 'Quote accepted',
      businessName: 'Test Shop', customerName: 'Visit Test Customer', vehicle: '2024 Ford Bronco',
      activity: [], payments: [], appointment: null,
      quote: { ...quote, stage: stage === 'sent' ? 'sent' : 'accepted', canRespond: stage === 'sent' },
      invoice: issued ? invoice : null,
      timeline: [
        step('quote', 'Quote & approval', stage === 'sent' ? 'current' : 'complete', 'Your quote'),
        step('invoice', 'Invoice', issued ? 'complete' : stage === 'sent' ? 'upcoming' : 'current',
          issued ? 'Your shared invoice is available.' : 'Your invoice will appear once the shop shares it.'),
        step('payment', 'Payment', issued ? 'current' : 'upcoming', 'Payment details')
      ]
    } });
  });

  await page.goto(visitPath);
  const timeline = page.getByRole('region', { name: 'Visit timeline' });
  const current = timeline.locator('[aria-current="step"]');
  const quoteHeader = page.getByRole('button', { name: 'Quote QTE-RESUME', exact: true });
  const invoiceHeader = page.getByRole('button', { name: 'Invoice INV-RESUME', exact: true });
  await expect(current).toContainText('Quote & approval');
  await expect(quoteHeader).toHaveAttribute('aria-expanded', 'true');
  await page.getByRole('button', { name: 'Accept Quote' }).click();
  await expect(current).toContainText('Invoice');
  await expect(page.getByText('Your invoice will appear once the shop shares it.')).toBeVisible();
  const quoteStep = timeline.getByRole('button', { name: /^Quote & approval/ });
  await quoteStep.click();
  await expect(quoteStep).toHaveAttribute('aria-expanded', 'true');

  stage = 'issued';
  await page.clock.fastForward(2000);
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await expect(current).toContainText('Payment');
  await expect(current).toHaveAttribute('aria-expanded', 'true');
  await expect(quoteStep).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator('.visit-documents h2')).toHaveText(['Invoice INV-RESUME', 'Quote QTE-RESUME']);
  await expect(invoiceHeader).toHaveAttribute('aria-expanded', 'true');
  await expect(quoteHeader).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator('#visit-quote-details')).toBeHidden();
  await expect(page.locator('.status-card').getByRole('link', { name: 'Pay $150.00' })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`${visitPath}$`));
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 844 });
    const [quoteBounds, invoiceBounds, gridBounds] = await Promise.all([
      quoteHeader.boundingBox(), invoiceHeader.boundingBox(), page.locator('.visit-documents').boundingBox()
    ]);
    expect(quoteBounds!.x).toBeCloseTo(invoiceBounds!.x, 0);
    expect(quoteBounds!.width).toBeCloseTo(invoiceBounds!.width, 0);
    expect(gridBounds!.width - invoiceBounds!.width).toBeLessThanOrEqual(2);
    expect(quoteBounds!.y).toBeGreaterThan(invoiceBounds!.y + invoiceBounds!.height);
  }
  await quoteHeader.press('Enter');
  await expect(quoteHeader).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('#visit-quote-details').getByRole('button', { name: 'Download quote' })).toBeVisible();
  await expect(invoiceHeader).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator('#visit-invoice-details').getByRole('link', { name: 'Pay $150.00' })).toBeHidden();
  await Promise.all([
    page.waitForResponse(response => response.url().endsWith('/api/customer-portal') && response.ok()),
    page.getByRole('button', { name: 'Refresh', exact: true }).click()
  ]);
  await expect(quoteHeader).toHaveAttribute('aria-expanded', 'true');
  await invoiceHeader.click();
  await expect(page.locator('#visit-invoice-details').getByRole('link', { name: 'Pay $150.00' })).toBeVisible();

  const nextPoll = (status: number) => Promise.all([
    page.waitForResponse(response => response.url().endsWith('/api/customer-portal') && response.status() === status),
    page.clock.fastForward(30_000)
  ]);
  responseStatus = 503;
  await nextPoll(503);
  await expect(page.getByRole('heading', { name: 'Invoice INV-RESUME' })).toBeVisible();
  responseStatus = 404;
  await nextPoll(404);
  await expect(page.getByRole('alert')).toHaveText('Visit link unavailable.');
  await expect(page.getByRole('heading', { name: 'Invoice INV-RESUME' })).toHaveCount(0);
});

test('dashboard lanes give long customer and vehicle details room to wrap', async ({ page }) => {
  const customer = {
    id: 'long-card-customer',
    name: 'Alexandria Montgomery-Wellington Thompson III',
    vehicleYear: '2024',
    vehicleMake: 'Ford',
    vehicleModel: 'Super Duty F-450 Limited Crew Cab 4x4 with Long Bed'
  };
  await page.addInitScript(() => {
    localStorage.setItem('pathflow.dev.auth.user', JSON.stringify({
      role: 'admin', email: 'layout-qa@example.test', displayName: 'Layout QA'
    }));
  });
  await page.route('**/api/**', route => {
    const { pathname, search } = new URL(route.request().url());
    if (pathname === '/api/lanes') return route.fulfill({ json: [{ id: 'leads', name: 'Leads' }] });
    if (pathname === '/api/customers') return route.fulfill({ json: [customer] });
    if (pathname === '/api/workitems') {
      return route.fulfill({ json: [{ id: 'long-card', laneId: 'leads', customerId: customer.id }] });
    }
    if (pathname === '/api/schedule') return route.fulfill({ json: [] });
    if (pathname === '/api/settings' && search.includes('dashboard.onboarding')) {
      return route.fulfill({ json: { value: true } });
    }
    return route.fulfill({ json: { ok: true, items: [] } });
  });
  await page.goto('/dashboard');

  const lane = page.locator('.lane');
  await expect(lane).toHaveCSS('width', '330px');
  const fields = [
    lane.locator('.card-name-text').getByText(customer.name, { exact: true }),
    lane.getByText(`Vehicle: ${customer.vehicleYear} ${customer.vehicleMake} ${customer.vehicleModel}`)
  ];
  for (const field of fields) {
    await expect(field).toBeVisible();
    const wrapsInsideField = await field.evaluate(element => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const lines = [...range.getClientRects()];
      const fieldWidth = element.getBoundingClientRect().width;
      return lines.length > 1 && lines.every(line => line.width <= fieldWidth + 1);
    });
    expect(wrapsInsideField).toBe(true);
  }

  await page.setViewportSize({ width: 390, height: 844 });
  const board = page.locator('.board');
  await expect.poll(() => lane.evaluate(element => element.clientWidth)).toBeLessThan(330);
  expect(await board.evaluate(element => element.scrollWidth)).toBe(await board.evaluate(element => element.clientWidth));
});

test('dashboard keeps work controls on the same row on desktop and mobile', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('pathflow.dev.auth.user', JSON.stringify({
    role: 'admin', email: 'work-controls@example.test', displayName: 'Layout QA'
  })));
  await page.route('**/api/**', route => {
    const { pathname, search } = new URL(route.request().url());
    if (pathname === '/api/lanes') return route.fulfill({ json: [{ id: 'inprogress', name: 'In-Progress', stageKey: 'inprogress' }] });
    if (pathname === '/api/workitems') return route.fulfill({ json: [{
      id: 'work-card', laneId: 'inprogress', title: 'Work in progress',
      checkedInAt: new Date().toISOString(), workClockState: 'working', activeWorkDurationMs: 49500000
    }] });
    if (pathname === '/api/customers' || pathname === '/api/schedule') return route.fulfill({ json: [] });
    if (pathname === '/api/settings' && search.includes('dashboard.onboarding')) {
      return route.fulfill({ json: { value: true } });
    }
    return route.fulfill({ json: { ok: true, items: [] } });
  });
  await page.goto('/dashboard');

  const card = page.locator('[data-work-item-id="work-card"]');
  const timer = card.getByText('Working · 13h 45m tracked', { exact: true });
  const pause = card.getByRole('button', { name: 'Pause work', exact: true });
  const complete = card.getByRole('button', { name: 'Complete job', exact: true });
  for (const width of [1280, 375]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(pause).toBeVisible();
    await expect(complete).toBeVisible();
    const [cardBox, timerBox, pauseBox, completeBox] = await Promise.all(
      [card, timer, pause, complete].map(locator => locator.boundingBox())
    );
    expect(pauseBox!.y).toBe(completeBox!.y);
    expect(timerBox!.y + timerBox!.height).toBeLessThan(pauseBox!.y);
    expect(pauseBox!.x).toBeGreaterThanOrEqual(cardBox!.x);
    expect(completeBox!.x).toBeGreaterThan(pauseBox!.x + pauseBox!.width);
    expect(completeBox!.x + completeBox!.width).toBeLessThanOrEqual(cardBox!.x + cardBox!.width);
  }
});

test('the Jobs page opens the Job Portal for the current location', async ({ page, context }) => {
  await context.addInitScript(() => localStorage.setItem('pathflow.dev.auth.user', JSON.stringify({
    role: 'admin', email: 'job-portal-link@example.test', displayName: 'Portal QA'
  })));
  await context.route('**/api/**', route => {
    if (new URL(route.request().url()).pathname === '/api/job-portal') {
      return route.fulfill({ json: {
        role: 'owner', jobs: [], workOrders: [], catalog: [], requests: [], mine: [], invoices: []
      } });
    }
    return route.fulfill({ json: { ok: true, items: [] } });
  });
  await page.goto('/tasks');
  await expect(page.getByRole('heading', { name: 'Active Jobs', exact: true })).toBeVisible();
  const link = page.getByRole('link', { name: /Open Job Portal/ });
  await expect(link).toHaveAttribute('href', '/job-portal?shop=primary-location');
  await page.setViewportSize({ width: 375, height: 844 });
  await expect(link).toBeInViewport();
  const popup = page.waitForEvent('popup');
  await link.click();
  const portal = await popup;
  await expect(portal).toHaveURL(/\/job-portal\?shop=primary-location$/);
  await expect(portal.getByRole('heading', { name: 'Job Portal', exact: true })).toBeVisible();
  await expect(portal.getByRole('button', { name: 'Jobs', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page).toHaveURL(/\/tasks$/);
});

test('dragging into Scheduled requires an open bay before moving the card', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-11-19T15:00:00Z'));
  await page.addInitScript(() => localStorage.setItem('pathflow.dev.auth.user', JSON.stringify({
    role: 'admin', email: 'scheduling-bays@example.test', displayName: 'Scheduling QA'
  })));
  const customer = { id: 'bay-customer', name: 'Bay Customer', email: 'bay@example.test', phone: '+15125550101', smsConsentStatus: 'opted-out' };
  let item = { id: 'bay-card', customerId: customer.id, laneId: 'leads', title: customer.name };
  const appointments = [
    { id: 'booking', resource: 'lift-a', start: '2026-11-19T09:00:00', end: '2026-11-19T13:00:00' },
    { id: 'block', resource: 'lift-b', start: '2026-11-19T09:00:00', end: '2026-11-19T13:00:00', isBlocked: true }
  ];
  const writes: Record<string, unknown>[] = [];
  const deliveries: string[] = [];
  const sentMarks: Record<string, unknown>[] = [];
  let slotTaken = false;
  await page.route('**/api/**', route => {
    const request = route.request();
    const { pathname, searchParams } = new URL(request.url());
    const body = request.method() === 'POST' ? request.postDataJSON() : null;
    if (pathname === '/api/lanes') return route.fulfill({ json: [{ id: 'leads', name: 'Leads' }, { id: 'scheduled', name: 'Scheduled' }] });
    if (pathname === '/api/customers') return route.fulfill({ json: [customer] });
    if (pathname === '/api/workitems') {
      if (body?.id === item.id) item = { ...item, ...body };
      return route.fulfill({ json: body ? { ok: true, id: item.id } : [item] });
    }
    if (pathname === '/api/schedule') {
      if (!body) return route.fulfill({ json: appointments });
      if (body.appointmentInfoSentAt) {
        sentMarks.push(body);
        Object.assign(appointments.find(row => row.id === body.id)!, body);
        return route.fulfill({ json: { ok: true, id: body.id } });
      }
      if (!slotTaken) {
        slotTaken = true;
        appointments.push({ id: 'late-booking', resource: body.resource, start: body.start, end: body.end });
        return route.fulfill({ status: 409, json: { error: 'That bay is unavailable for this time.' } });
      }
      writes.push(body);
      appointments.push({ ...body, id: 'new-appointment' });
      return route.fulfill({ json: { ok: true, id: 'new-appointment' } });
    }
    if (body?.message && (pathname === '/api/email' || pathname === '/api/sms')) deliveries.push(pathname);
    if (pathname === '/api/settings' && searchParams.get('key') === 'schedule.settings') {
      return route.fulfill({ json: { value: {
        timeZone: 'America/Chicago', openHour: 7, closeHour: 16,
        bays: [{ id: 'lift-a', name: 'Lift A' }, { id: 'lift-b', name: 'Lift B' }, { id: 'lift-c', name: 'Lift C' }]
      } } });
    }
    return route.fulfill({ json: { ok: true, value: true, items: [] } });
  });

  await page.goto('/dashboard');
  const card = page.locator('[data-work-item-id="bay-card"]');
  const drop = async () => {
    const handle = card.locator('.card-drag-handle');
    const from = (await handle.boundingBox())!;
    const to = (await page.locator('#scheduled').boundingBox())!;
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + to.width / 2, to.y + 50, { steps: 20 });
    await page.mouse.up();
  };
  await expect(card).toBeVisible();
  await drop();
  const appointment = page.getByRole('dialog', { name: 'Appointment', exact: true });
  const booked = appointment.getByRole('radio', { name: 'Lift A Booked' });
  const blocked = appointment.getByRole('radio', { name: 'Lift B Blocked' });
  const open = appointment.getByRole('radio', { name: 'Lift C Open' });
  const save = appointment.getByRole('button', { name: 'Save', exact: true });
  await expect(booked).toBeDisabled();
  await expect(blocked).toBeDisabled();
  await expect(open).toBeEnabled();
  await expect(save).toBeDisabled();
  await appointment.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Schedule', exact: true })).toBeHidden();
  await expect(page.locator('#leads').locator(card)).toHaveCount(1);
  expect(writes).toHaveLength(0);

  await drop();
  await appointment.locator('input[aria-label="End"]').fill('2026-11-19T14:00');
  await appointment.locator('input[aria-label="Start"]').fill('2026-11-19T13:00');
  await appointment.getByRole('radio', { name: 'Lift A Open' }).check();
  await save.click();
  await expect(appointment.getByRole('alert')).toHaveText('That bay is unavailable for this time.');
  await expect(booked).toBeDisabled();
  await expect(page.locator('#leads').locator(card)).toHaveCount(1);
  await expect(save).toBeDisabled();

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(appointment).toBeInViewport();
  const fits = await appointment.evaluate(element => element.scrollWidth <= element.clientWidth);
  expect(fits).toBe(true);
  await appointment.getByRole('radio', { name: 'Lift B Open' }).check();
  await save.click();
  await expect(appointment).toBeHidden();
  await expect(page.locator('#scheduled').locator(card)).toHaveCount(1);
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({ customerId: customer.id, resource: 'lift-b', start: '2026-11-19T13:00:00' });
  await expect.poll(() => sentMarks.length).toBe(1);
  expect(deliveries).toEqual(['/api/email']);
  await expect(card.getByRole('button', { name: 'Send scheduled info', exact: true })).toHaveCount(0);
});

test('quotes and invoices fill the page and scroll when a lane grows', async ({ page }) => {
  await page.setViewportSize({ width: 1536, height: 800 });
  await page.addInitScript(() => {
    localStorage.setItem('pathflow.dev.auth.user', JSON.stringify({
      role: 'admin', email: 'board-layout@example.test', displayName: 'Board Layout QA'
    }));
  });
  const invoiceCount = 16;
  const documents = Array.from({ length: invoiceCount + 1 }, (_, index) => {
    const id = `board-document-${index}`;
    const isQuote = index === 0;
    return {
      id,
      revision: '1',
      document: {
        id,
        documentType: isQuote ? 'quote' : 'invoice',
        stage: isQuote ? 'draft' : 'accepted',
        invoiceNumber: isQuote ? 'QTE-1000' : `INV-${1000 + index}`,
        customerName: `Layout Fixture ${index}`,
        vehicle: '2024 Ford Bronco',
        updatedAt: new Date().toISOString()
      }
    };
  });
  await page.route('**/api/**', route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/service-documents') return route.fulfill({ json: { items: documents } });
    if (pathname === '/api/schedule') return route.fulfill({ json: [] });
    return route.fulfill({ json: { ok: true, items: [] } });
  });

  await page.goto('/quotes-invoices?tab=quotes');
  const content = page.locator('.invoices-content');
  const cards = content.locator('.invoice-card');
  await expect(cards).toHaveCount(1);
  const shortBoard = await content.evaluate(element => ({
    bottomGap: element.getBoundingClientRect().bottom - element.querySelector('.tabbed-panel')!.getBoundingClientRect().bottom,
    padding: parseFloat(getComputedStyle(element).paddingBottom),
    scrollHeight: element.scrollHeight,
    clientHeight: element.clientHeight
  }));
  expect(Math.abs(shortBoard.bottomGap - shortBoard.padding)).toBeLessThan(1);
  expect(shortBoard.scrollHeight).toBe(shortBoard.clientHeight);

  await page.getByRole('tab', { name: 'Invoices', exact: true }).click();
  await expect(cards).toHaveCount(invoiceCount);
  const paidLane = content.locator('.invoice-lane').filter({ has: page.getByText('Paid', { exact: true }) });
  const firstCard = paidLane.locator('.invoice-card').first();
  const lastCard = paidLane.locator('.invoice-card').last();
  expect(await paidLane.evaluate(element => element.clientHeight)).toBeGreaterThan(shortBoard.clientHeight);
  await firstCard.hover();
  await page.mouse.wheel(0, 5000);
  await expect(lastCard).toBeInViewport({ ratio: 1 });
  expect(await content.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
  expect(await paidLane.locator('.lane-cards').evaluate(element => element.scrollTop)).toBe(0);
});

test('customers scroll to the last row and pagination on desktop and mobile', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 800 });
  await page.addInitScript(() => {
    localStorage.setItem('pathflow.dev.auth.user', JSON.stringify({
      role: 'admin', email: 'customer-layout@example.test', displayName: 'Customer Layout QA'
    }));
  });
  const customers = Array.from({ length: 30 }, (_, index) => {
    const serial = String(index + 1).padStart(2, '0');
    return { id: `layout-customer-${serial}`, name: `Layout Customer ${serial}` };
  });
  await page.route('**/api/**', route => {
    const { pathname } = new URL(route.request().url());
    const isCustomerList = pathname === '/api/customers' && route.request().method() === 'GET';
    return route.fulfill({ json: isCustomerList ? customers : { ok: true, items: [], total: 0 } });
  });
  await page.goto('/customers');

  const content = page.locator('.customers-content');
  const table = content.locator('.table-wrap');
  const pager = content.getByRole('button', { name: 'Next', exact: true });
  const lastRow = content.getByRole('row', { name: /Layout Customer 25/ });
  await expect(content.getByText('Page 1 of 2', { exact: true })).toBeVisible();
  for (const viewport of [{ width: 1440, height: 800 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport);
    await content.evaluate(element => { element.scrollTop = 0; });
    await table.hover({ position: { x: 80, y: 80 } });
    await page.mouse.wheel(0, 2000);
    await expect(pager).toBeInViewport({ ratio: 1 });
    await expect(lastRow).toBeInViewport();
    expect(await content.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
  }

  await pager.click();
  await expect(content.getByText('Page 2 of 2', { exact: true })).toBeVisible();
  await expect(content.getByRole('cell', { name: 'Layout Customer 30', exact: true })).toBeVisible();
});

test('purchase orders open from the sidebar, table rows, and direct links', async ({ page }, testInfo) => {
  await page.addInitScript(() => {
    localStorage.setItem('pathflow.dev.auth.user', JSON.stringify({
      role: 'admin', email: 'purchase-orders@example.test', displayName: 'Purchase Orders QA'
    }));
  });
  const orders = Array.from({ length: 26 }, (_, index) => {
    const serial = String(index + 1).padStart(2, '0');
    return {
      id: `purchase-order-${serial}`, supplier: index === 0 ? 'Trail Supply' : 'Overland Parts and Accessories',
      status: index === 0 ? 'ordered' : 'received', currency: 'USD', subtotal: 129.95,
      createdAt: '2026-12-01T18:00:00Z', updatedAt: '2026-12-03T18:00:00Z',
      lineCount: 1, lines: [{ lineId: `line-${serial}`, partName: `Brake rotor ${serial}`, qty: 1,
        orderNumber: `SHOP-PO-${serial}`, jobNumber: `JOB-${serial}`, sku: `SKU-${serial}` }]
    };
  });
  const detailRequests: string[] = [];
  await page.route('**/api/**', route => {
    const { pathname, searchParams } = new URL(route.request().url());
    if (pathname === '/api/purchase-orders') {
      const id = searchParams.get('id');
      if (!id) return route.fulfill({ json: { ok: true, items: orders } });
      detailRequests.push(id);
      const order = orders.find(item => item.id === id);
      return order ? route.fulfill({ json: { ok: true, order } }) : route.fulfill({ status: 404 });
    }
    const list = ['/api/customers', '/api/schedule', '/api/lanes', '/api/workitems'].includes(pathname);
    return route.fulfill({ json: list ? [] : { ok: true, items: [], attachments: [], tasks: [] } });
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/dashboard');
  const afterQuotes = page.locator('#workspace-nav-guide-target a[href="/quotes-invoices"] + a');
  await expect(afterQuotes).toHaveAccessibleName('Purchase Orders');
  const nav = page.getByRole('link', { name: 'Purchase Orders', exact: true });
  await nav.click();
  await expect(nav).toHaveAttribute('aria-current', 'page');
  const table = page.getByRole('table', { name: 'Purchase orders' });
  await expect(table.getByRole('link', { name: 'SHOP-PO-01' })).toBeVisible();
  expect(detailRequests).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath('purchase-orders-desktop.png') });
  await page.getByRole('button', { name: 'Next page' }).click();
  await expect(table.getByRole('link', { name: 'SHOP-PO-26' })).toBeVisible();
  await page.getByRole('button', { name: 'Previous page' }).click();
  const search = page.getByRole('searchbox', { name: 'Search purchase orders' });
  await search.fill('trail JOB-01');
  await expect(table.getByRole('row')).toHaveCount(2);
  const status = page.getByRole('combobox', { name: 'Status' });
  await status.selectOption('received');
  await expect(page.getByText('No purchase orders match your filters.')).toBeVisible();
  await status.selectOption('ordered');
  const supplier = await table.getByRole('cell', { name: 'Trail Supply' }).boundingBox();
  expect(supplier).not.toBeNull();
  await page.mouse.click(supplier!.x + supplier!.width / 2, supplier!.y + supplier!.height / 2);
  await expect(page).toHaveURL(/\/purchase-orders\?id=purchase-order-01$/);
  await expect(page.getByRole('heading', { name: 'Trail Supply' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Receive All' })).toBeVisible();
  await page.getByRole('link', { name: 'Back to purchase orders' }).click();
  await expect(search).toHaveValue('trail JOB-01');
  await expect(table.getByRole('link', { name: 'SHOP-PO-01' })).toBeVisible();
  await page.goto('/purchase-orders?id=purchase-order-26');
  await expect(page.getByText('Brake rotor 26', { exact: true })).toBeVisible();
  await page.goto('/purchase-orders?id=missing-order');
  await expect(page.getByText('Purchase order not found.', { exact: true })).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/purchase-orders');
  await expect(table.getByRole('link', { name: 'SHOP-PO-01' })).toBeVisible();
  expect(await table.evaluate(element => element.getBoundingClientRect().right)).toBeLessThanOrEqual(390);
  await page.screenshot({ path: testInfo.outputPath('purchase-orders-mobile.png') });
  await table.getByRole('link', { name: 'SHOP-PO-01' }).click();
  await expect(page.getByRole('heading', { name: 'Trail Supply' })).toBeVisible();
});

test('catalog and stock scroll to the last part and pagination', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('pathflow.dev.auth.user', JSON.stringify({
      role: 'admin', email: 'inventory-layout@example.test', displayName: 'Inventory Layout QA'
    }));
  });
  const parts = Array.from({ length: 40 }, (_, index) => {
    const serial = String(index + 1).padStart(2, '0');
    return { id: `layout-part-${serial}`, name: `Layout Part ${serial}`, sku: `SKU-${serial}` };
  });
  await page.route('**/api/**', route => {
    const { pathname } = new URL(route.request().url());
    return route.fulfill({ json: { ok: true, items: pathname === '/api/inventory' ? parts : [], needs: [], vendors: [] } });
  });

  for (const [section, width] of [['catalog', 1440], ['stock', 390]] as const) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(`/inventory?section=${section}`);
    const content = page.locator('.inventory-content');
    const table = content.locator('.inventory-table-wrap');
    const pager = content.getByRole('button', { name: 'Next', exact: true });
    await expect(content.getByText('Page 1 of 2', { exact: true })).toBeVisible();
    if (section === 'stock') {
      expect(await table.evaluate(element => element.scrollWidth)).toBeGreaterThan(await table.evaluate(element => element.clientWidth));
    }
    await table.hover({ position: { x: 80, y: 80 } });
    await page.mouse.wheel(0, 4000);
    await expect(pager).toBeInViewport({ ratio: 1 });
    await expect(table.getByRole('cell', { name: 'Layout Part 30', exact: true })).toBeInViewport();
    expect(await content.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
    await pager.click();
    await expect(content.getByText('Page 2 of 2', { exact: true })).toBeVisible();
    await expect(table.getByRole('cell', { name: 'Layout Part 40', exact: true })).toBeVisible();
  }
});

test('catalog in-stock filter uses on-hand quantities and combines with search and sourcing', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('pathflow.dev.auth.user', JSON.stringify({
      role: 'admin', email: 'stock-filter@example.test', displayName: 'Stock Filter QA'
    }));
  });
  const parts = Array.from({ length: 33 }, (_, index) => {
    const serial = String(index + 1).padStart(2, '0');
    return {
      id: `stock-part-${serial}`, name: `Stock Test Part ${serial}`, sku: `STOCK-${serial}`,
      onHand: index === 0 || index === 32 ? 2 : 0, onOrder: index === 31 ? 5 : 0,
      brandId: index === 32 ? 'stock-brand' : ''
    };
  });
  await page.route('**/api/**', route => {
    const { pathname } = new URL(route.request().url());
    return route.fulfill({ json: { ok: true, items: pathname === '/api/inventory' ? parts : [], needs: [],
      brands: [{ id: 'stock-brand', name: 'Stock Test Brand', allowedVendorIds: ['stock-vendor'] }],
      vendors: [{ id: 'stock-vendor', name: 'Stock Test Supplier', isActive: true }] } });
  });

  await page.goto('/inventory?section=catalog');
  const catalog = page.locator('.inventory-content');
  await expect(catalog.getByText('Page 1 of 2', { exact: true })).toBeVisible();
  await catalog.getByRole('button', { name: 'Next', exact: true }).click();
  await catalog.getByRole('checkbox', { name: 'Select Stock Test Part 32 (STOCK-32)' }).check();
  await expect(catalog.getByText('Page 2 of 2', { exact: true })).toBeVisible();

  const stock = catalog.getByRole('combobox', { name: 'Filter by stock status' });
  await stock.selectOption({ label: 'In stock' });
  await expect(catalog.getByText('Page 1 of 1', { exact: true })).toBeVisible();
  await expect(catalog.getByRole('checkbox', { name: 'Select all 2 results' })).toBeVisible();
  await expect(catalog.getByRole('button', { name: 'Clear selection' })).toHaveCount(0);
  await expect(catalog.getByRole('button', { name: 'Stock Test Part 01' })).toBeVisible();
  await expect(catalog.getByRole('button', { name: 'Stock Test Part 33' })).toBeVisible();
  await expect(catalog.getByRole('button', { name: 'Stock Test Part 32' })).toHaveCount(0);

  await catalog.getByRole('combobox', { name: 'Filter by allowed supplier' }).selectOption('stock-vendor');
  await expect(catalog.getByRole('checkbox', { name: 'Select all 1 results' })).toBeVisible();
  await expect(catalog.getByRole('button', { name: 'Stock Test Part 33' })).toBeVisible();
  const search = catalog.getByRole('searchbox', { name: 'Search Parts' });
  await search.fill('STOCK-32');
  await expect(catalog.getByText('No parts match', { exact: true })).toBeVisible();
  await catalog.getByRole('combobox', { name: 'Filter by allowed supplier' }).selectOption('');
  await stock.selectOption({ label: 'All stock statuses' });
  await expect(catalog.getByRole('button', { name: 'Stock Test Part 32' })).toBeVisible();
});

test('workspace pages keep overflowing settings and quote previews reachable', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('pathflow.dev.auth.user', JSON.stringify({
      role: 'admin', email: 'workspace-scroll@example.test', displayName: 'Workspace Scroll QA'
    }));
  });
  await page.route('**/api/**', route => {
    const { pathname } = new URL(route.request().url());
    const list = ['/api/customers', '/api/schedule', '/api/lanes', '/api/workitems'].includes(pathname);
    return route.fulfill({ json: list ? [] : { ok: true, items: [], tasks: [], vendors: [] } });
  });

  await page.setViewportSize({ width: 1440, height: 540 });
  await page.goto('/admin-settings');
  const settings = page.locator('.admin-content');
  const saveProfile = settings.getByRole('button', { name: 'Save Business Profile' });
  const connectedApps = settings.getByRole('button', { name: /Connected Apps/ });
  await expect(saveProfile).toBeAttached();
  await settings.hover({ position: { x: 6, y: 80 } });
  await page.mouse.wheel(0, 2000);
  await expect(saveProfile).toBeInViewport();
  await expect(connectedApps).toBeInViewport();
  expect(await settings.evaluate(element => element.scrollTop)).toBeGreaterThan(0);

  await page.setViewportSize({ width: 390, height: 540 });
  await page.goto('/invoices/new?type=quote');
  const wizard = page.locator('.invoices-new-content');
  const preview = wizard.getByRole('heading', { name: 'Quote Preview' });
  const previewOffset = await preview.evaluate(heading => {
    const content = heading.closest('.invoices-new-content')!;
    return heading.getBoundingClientRect().top - content.getBoundingClientRect().top;
  });
  await wizard.hover({ position: { x: 6, y: 80 } });
  await page.mouse.wheel(0, previewOffset - 100);
  await expect(preview).toBeInViewport();
  expect(await wizard.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
});

test('messages scroll through conversations and reach the composer in a short mobile window', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 390 });
  await page.addInitScript(() => {
    localStorage.setItem('pathflow.dev.auth.user', JSON.stringify({
      role: 'admin', email: 'messages-scroll@example.test', displayName: 'Messages Scroll QA'
    }));
  });
  const threads = Array.from({ length: 20 }, (_, index) => ({
    key: `thread-${index}`, customerId: `customer-${index}`, customerName: `Customer ${index + 1}`,
    customerPhone: '+12025550123', latestMessage: 'Fixture message', latestAt: '2026-01-01T12:00:00Z',
    latestDirection: 'inbound', unread: 0
  }));
  await page.route('**/api/**', route => {
    const { pathname, searchParams } = new URL(route.request().url());
    const items = pathname === '/api/sms' && searchParams.get('scope') === 'threads' ? threads : [];
    return route.fulfill({ json: { ok: true, items, tasks: [] } });
  });

  await page.goto('/messages');
  const conversations = page.locator('.threads-list');
  await expect(conversations.getByRole('button')).toHaveCount(20);
  await conversations.hover({ position: { x: 12, y: 12 } });
  await page.mouse.wheel(0, 2000);
  await expect(conversations.getByText('Customer 20', { exact: true })).toBeInViewport();

  const messages = page.locator('.messages-page');
  await messages.hover({ position: { x: 5, y: 80 } });
  await page.mouse.wheel(0, 2000);
  await expect(messages.getByRole('button', { name: 'Send SMS' })).toBeInViewport({ ratio: 1 });
});

test('Tabler controls support the dashboard and document board on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    localStorage.setItem('pathflow.dev.auth.user', JSON.stringify({
      role: 'admin', email: 'tabler-qa@example.test', displayName: 'Tabler QA'
    }));
  });
  await page.route('**/api/settings?*dashboard.onboarding*', route => route.fulfill({ json: { value: true } }));
  const errors: Error[] = [];
  page.on('pageerror', error => errors.push(error));
  await page.goto('/dashboard');
  const addLead = page.getByRole('button', { name: 'Add to Leads', exact: true });
  await addLead.click();
  const dialog = page.getByRole('dialog', { name: 'Add to Leads' });
  await expect(dialog).toBeVisible();
  const customerSearch = dialog.getByRole('textbox', { name: 'Search customers' });
  await customerSearch.fill('Tabler QA');
  await expect(customerSearch).toHaveValue('Tabler QA');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(addLead).toBeFocused();

  const notifications = page.getByRole('button', { name: /notifications/i }).first();
  await notifications.click();
  await expect(page.getByRole('button', { name: 'Close notifications' })).toBeVisible();
  await expectCloseAlignment(page.getByRole('button',{name:'Close notifications',exact:true}));
  await page.keyboard.press('Escape');
  await expect(notifications).toBeFocused();

  const userMenu = page.getByRole('button', { name: 'User menu' });
  await userMenu.click();
  const theme = page.getByRole('switch', { name: 'Theme toggle' });
  await theme.check();
  await expect(page.locator('html')).toHaveAttribute('data-bs-theme', 'dark');
  await page.keyboard.press('Escape');
  await expect(userMenu).toBeFocused();

  await page.goto('/quotes-invoices');
  const quotes = page.getByRole('tab', { name: 'Quotes', exact: true });
  const invoices = page.getByRole('tab', { name: 'Invoices', exact: true });
  await quotes.focus();
  await page.keyboard.press('ArrowRight');
  await expect(invoices).toHaveAttribute('aria-selected', 'true');
  await expect(invoices).toBeFocused();
  expect(errors).toEqual([]);
});

test.describe('shop time zone', () => {
  test.use({ timezoneId: 'Asia/Tokyo', locale: 'en-US' });

  test('the picker saves the zone and Calendar uses it for today and appointment emails', async ({ page }) => {
    await page.clock.setFixedTime(new Date('2026-11-10T01:30:00Z'));
    await page.addInitScript(() => {
      localStorage.setItem('pathflow.dev.auth.user', JSON.stringify({
        role: 'admin', email: 'shop-time-qa@example.test', displayName: 'Shop Time QA'
      }));
    });
    let settingsWrites = 0;
    let settings = {
      timeZone: 'US/Central', openHour: 7, closeHour: 16, showWeekends: false,
      bays: [{ id: 'bay-1', name: 'Main Lift' }], holidays: [], federalInitialized: true
    };
    const customer = { id: 'shop-time-customer', name: 'Time Zone Fixture', email: 'customer@example.test' };
    let appointment = {
      id: 'shop-time-appointment', customerId: customer.id, resource: 'bay-1', notes: '',
      start: '2026-11-09T09:00:00', end: '2026-11-09T11:00:00',
      appointmentInfoSentAt: '2026-11-08T18:00:00Z'
    };
    let sentEmail = '';
    await page.route('**/api/**', route => {
      const request = route.request();
      const { pathname, searchParams } = new URL(request.url());
      const post = request.method() === 'POST' ? request.postDataJSON() : null;
      if (pathname === '/api/settings') {
        if (post?.key === 'schedule.settings') {
          settingsWrites++;
          settings = post.value;
        }
        if (searchParams.get('key') === 'schedule.settings' || post?.key === 'schedule.settings') {
          return route.fulfill({ json: { ok: true, value: settings } });
        }
      }
      if (pathname === '/api/customers') return route.fulfill({ json: [customer] });
      if (pathname === '/api/schedule') {
        if (!post) return route.fulfill({ json: [appointment] });
        appointment = { ...appointment, ...post };
        return route.fulfill({ json: { ok: true, id: appointment.id } });
      }
      if (pathname === '/api/email' && post?.message) sentEmail = post.message;
      return route.fulfill({ json: { ok: true, items: [], tasks: [], users: [], vendors: [] } });
    });

    await page.goto('/admin-settings');
    await page.getByRole('button', { name: /^Schedule Business hours/ }).click();
    const picker = page.getByLabel('Shop time zone', { exact: true });
    await expect(picker).toHaveValue('US/Central');
    expect(await picker.locator('option').count()).toBeGreaterThan(100);
    await picker.selectOption('America/Los_Angeles');
    await page.getByRole('button', { name: 'Save schedule settings', exact: true }).click();
    await expect(page.getByText('Schedule settings saved.', { exact: true })).toBeVisible();
    await page.reload();
    await page.getByRole('button', { name: /^Schedule Business hours/ }).click();
    await expect(picker).toHaveValue('America/Los_Angeles');

    await page.goto('/schedule');
    await expect(page.locator('.calendar-range-label')).toHaveText('Monday, Nov 9, 2026 · America/Los_Angeles');
    await page.getByRole('button', { name: 'Today', exact: true }).click();
    const event = page.locator('.evt-content').filter({ hasText: 'Time Zone Fixture' });
    await expect(event).toContainText('9:00 AM–11:00 AM');
    await event.click();
    const editor = page.getByRole('dialog', { name: 'Appointment', exact: true });
    await expect(editor.locator('input[aria-label="Start"]')).toHaveValue('2026-11-09T09:00');
    await editor.locator('input[aria-label="End"]').fill('2026-11-09T12:00');
    await editor.getByRole('button', { name: 'Save', exact: true }).click();
    await expect.poll(() => sentEmail).toContain('20261109T170000Z%2F20261109T200000Z');
    expect(sentEmail).toContain('updated appointment');
    expect(sentEmail).toContain('startdt=2026-11-09T17%3A00%3A00.000Z');

    await page.goto(`/schedule?customerId=${customer.id}`);
    await expect(editor.locator('input[aria-label="Start"]')).toHaveValue('2026-11-10T07:00');
    expect(settingsWrites).toBe(1);
  });

  test('calendar opens each saved view on the current shop date instead of the last browsed date', async ({ page }) => {
    // At this instant the browser is already on Sunday, but the shop is still on Saturday.
    await page.clock.setFixedTime(new Date('2026-11-08T02:30:00Z'));
    await page.addInitScript(() => {
      localStorage.setItem('pathflow.dev.auth.user', JSON.stringify({
        role: 'admin', email: 'calendar-today@example.test', displayName: 'Calendar Today QA'
      }));
    });
    let savedView = 'day';
    let dateRequests = 0;
    await page.route('**/api/**', route => {
      const request = route.request();
      const url = new URL(request.url());
      const setting = url.searchParams.get('key') ?? (request.method() === 'POST' ? request.postDataJSON()?.key : '') ?? '';
      if (setting.toLowerCase().endsWith('schedule.viewstart')) {
        dateRequests++;
        return route.fulfill({ json: { value: '2026-07-01' } });
      }
      if (setting.toLowerCase().endsWith('schedule.viewmode')) return route.fulfill({ json: { value: savedView } });
      if (setting === 'schedule.settings') {
        return route.fulfill({ json: { value: { timeZone: 'America/Los_Angeles', showWeekends: false } } });
      }
      if (url.pathname === '/api/schedule' || url.pathname === '/api/customers') return route.fulfill({ json: [] });
      return route.fulfill({ json: { items: [] } });
    });

    const range = page.locator('.calendar-range-label');
    for (const [view, label] of [
      ['Day', 'Saturday, Nov 7, 2026'],
      ['Week', 'Nov 2 - Nov 8, 2026'],
      ['Month', 'November 2026']
    ]) {
      savedView = view.toLowerCase();
      await page.goto('/schedule');
      const expectedRange = `${label} · America/Los_Angeles`;
      await expect(page.getByRole('button', { name: view, exact: true })).toHaveClass(/\bactive\b/);
      await expect(range).toHaveText(expectedRange);
      if (view === 'Week') {
        await expect(page.locator('.scheduler_default_main').getByText('Sa 7', { exact: true })).toBeInViewport();
      }
      if (view === 'Month') {
        await expect(page.locator('.month-shell [aria-current="date"]')).toHaveText('7');
      }

      await page.getByRole('button', { name: 'Prev', exact: true }).click();
      await expect(range).not.toHaveText(expectedRange);
      await page.getByRole('button', { name: 'Today', exact: true }).click();
      await expect(range).toHaveText(expectedRange);
      await page.getByRole('button', { name: 'Next', exact: true }).click();
      await expect(range).not.toHaveText(expectedRange);
      await page.reload();
      await expect(range).toHaveText(expectedRange);
    }
    expect(dateRequests).toBe(0);
  });
});

async function stubPaylynxCardFields(page: import('@playwright/test').Page, mode: 'test' | 'live' = 'test',
  creditCard = true, reportedFee = creditCard) {
  const host = mode === 'live' ? 'tokenization.paylynxgateway.com' : 'tokenization.sandbox.paylynxgateway.com';
  await page.route(`https://${host}/tokenization/v0.3`, route =>
    route.fulfill({ contentType: 'text/javascript', body: `
      window.HostedTokenization = class {
        constructor(key, options) {
          if (key !== 'pk_fixture') throw new Error('Unexpected tokenization key');
          options.target.textContent = 'Hosted test card fields';
        }
        on(event, callback) { if (event === 'ready') setTimeout(callback, 0); }
        setStyles() {}
        async getSurcharge() {
          return ${JSON.stringify({ binType: creditCard ? 'C' : 'D', surcharge: reportedFee ? { type: 'percent', value: 3 } : null })};
        }
        async getNonceToken() {
          return { nonce: 'TestNonce', expiryMonth: 12, expiryYear: 2030, avsZip: '78130' };
        }
        destroy() {}
      };
    ` })
  );
}

for (const mode of ['test', 'live'] as const) {
test(`PayLynx ${mode} checkout loads matching hosted fields and waits for confirmation`, async ({ page }) => {
  await stubPaylynxCardFields(page, mode);
  await page.route('**/api/**', route => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (pathname === '/api/invoice-response') {
      return route.fulfill({ json: { ok: true, item: {
        invoiceNumber: 'INV-PAYLYNX', customerName: 'Fixture Customer', businessName: 'Fixture Shop',
        amount: '125.00', paidAmount: 0, invoiceData: { total: 125 }, paymentProvider: 'paylynx'
      } } });
    }
    if (pathname === '/api/payment-charge') {
      if (request.method() === 'GET') return route.fulfill({ json: { ok: true, tokenizationKey: 'pk_fixture', mode } });
      expect(request.postDataJSON()).toEqual({
        invoiceId: 'fixture-invoice', publicToken: 'fixture-token', tenantId: 'primary-location',
        amount: '125.00', source: 'nonce-TestNonce', expiryMonth: 12, expiryYear: 2030, billingZip: '78130'
      });
      return route.fulfill({ json: { ok: true, provider: 'paylynx', mode, transactionId: '83001', receiptSent: false } });
    }
    return route.fulfill({ json: { ok: true, items: [] } });
  });
  await page.goto('/invoice-payment?invoiceId=fixture-invoice&publicToken=fixture-token&tenantId=primary-location');
  await expect(page.getByText('Hosted test card fields')).toBeVisible();
  await expect(page.getByText('Sandbox · Test cards only', { exact: true })).toHaveCount(mode === 'test' ? 1 : 0);
  await expect(page.getByRole('heading', { name: 'Your invoice is paid' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Pay Invoice', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Your invoice is paid' })).toBeVisible();
});
}

for (const creditCard of [true, false]) {
  test(`PayLynx reviews the ${creditCard ? 'credit' : 'debit'} card total before submitting invoice payment`, async ({ page }) => {
    await stubPaylynxCardFields(page, 'live', creditCard);
    let submitted = 0;
    await page.route('**/api/**', route => {
      const request = route.request();
      const { pathname } = new URL(request.url());
      if (pathname === '/api/invoice-response') return route.fulfill({ json: { ok: true, item: {
        invoiceNumber: 'INV-PAYLYNX-FEE', amount: '100.00', paidAmount: 0, invoiceData: { total: 100 }, paymentProvider: 'paylynx'
      } } });
      if (pathname === '/api/payment-charge') {
        if (request.method() === 'GET') return route.fulfill({ json: {
          ok: true, tokenizationKey: 'pk_fixture', mode: 'live', surchargeBasisPoints: 300
        } });
        submitted++;
        expect(request.postDataJSON()).toMatchObject({
          amount: '100.00', source: 'nonce-TestNonce',
          surchargeApproval: { basisPoints: 300, feeCents: creditCard ? 300 : 0, mode: 'live', binType: creditCard ? 'C' : 'D' }
        });
        return route.fulfill({ json: { ok: true, provider: 'paylynx', transactionId: '83001', paidAmount: 100,
          ...(creditCard ? { surchargeAmount: 3, chargedAmount: 103 } : {}) } });
      }
      return route.fulfill({ json: { ok: true, items: [] } });
    });
    await page.goto('/invoice-payment?invoiceId=fixture-invoice&publicToken=fixture-token&tenantId=primary-location');
    await expect(page.getByText(/credit card surcharge of up to 3%/)).toBeVisible();
    const review = page.getByRole('button', { name: 'Review payment', exact: true });
    await review.click();
    const confirmation = page.getByRole('button', { name: creditCard ? 'Pay $103.00' : 'Pay $100.00', exact: true });
    await expect(confirmation).toBeVisible();
    await expect(page.getByLabel('Card payment total')).toContainText(creditCard ? '$3.00' : '$0.00');
    expect(submitted).toBe(0);
    await page.getByRole('button', { name: 'Change card', exact: true }).click();
    await expect(page.getByText('Hosted test card fields')).toBeVisible();
    await review.click();
    await confirmation.click();
    await expect(page.getByRole('heading', { name: 'Your invoice is paid' })).toBeVisible();
    if (creditCard) {
      await expect(page.getByText('Total charged to card', { exact: true })).toBeVisible();
      await expect(page.getByText('$103.00', { exact: true })).toBeVisible();
    }
    expect(submitted).toBe(1);
  });
}

test('PayLynx stops checkout if its fee quote identifies a surcharged debit card', async ({ page }) => {
  await stubPaylynxCardFields(page, 'live', false, true);
  let submitted = false;
  await page.route('**/api/**', route => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (pathname === '/api/invoice-response') return route.fulfill({ json: { ok: true, item: {
      invoiceNumber: 'INV-PAYLYNX-FEE', amount: '100.00', invoiceData: { total: 100 }, paymentProvider: 'paylynx'
    } } });
    if (pathname === '/api/payment-charge') {
      if (request.method() === 'POST') submitted = true;
      return route.fulfill({ json: { ok: true, tokenizationKey: 'pk_fixture', mode: 'live', surchargeBasisPoints: 300 } });
    }
    return route.fulfill({ json: { ok: true, items: [] } });
  });
  await page.goto('/invoice-payment?invoiceId=fixture-invoice&publicToken=fixture-token&tenantId=primary-location');
  await page.getByRole('button', { name: 'Review payment', exact: true }).click();
  await expect(page.getByText(/PayLynx returned a fee for this debit card/)).toBeVisible();
  await expect(page.getByLabel('Card payment total')).toHaveCount(0);
  expect(submitted).toBe(false);
});

for (const tender of ['cash', 'card'] as const) {
  test(`invoice POS collects ${tender} without leaving the invoice`, async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('pathflow.dev.auth.user', JSON.stringify({
      role: 'admin', email: 'pos-test@example.test', displayName: 'POS Test'
    })));
    const invoiceId = 'invoice-pos-fixture';
    let paid = false;
    let releaseCharge = () => {};
    const confirmCharge = new Promise<void>(resolve => { releaseCharge = resolve; });
    const submissions: Array<Record<string, unknown>> = [];
    await page.route('https://tokenization.sandbox.paylynxgateway.com/tokenization/v0.3', route => route.fulfill({
      contentType: 'application/javascript', body: `window.HostedTokenization = class {
        constructor(key, {target}) { this.frame = document.createElement('iframe'); target.append(this.frame); }
        on(event, ready) { queueMicrotask(ready); return this; }
        getNonceToken() { return Promise.resolve({ nonce: 'testfixture', expiryMonth: '12', expiryYear: '2030', avsZip: '78130' }); }
        setStyles() {} destroy() { this.frame.remove(); }
      };`
    }));
    await page.route('**/api/**', async route => {
      const request = route.request();
      const { pathname, searchParams } = new URL(request.url());
      if (pathname === '/api/service-documents') return route.fulfill({ json: { items: [{
        id: invoiceId, revision: paid ? '2' : '1', document: {
          id: invoiceId, invoiceNumber: 'INV-POS', documentType: 'invoice', stage: paid ? 'accepted' : 'draft',
          customerName: 'Counter Customer', total: 25, paidAmount: paid ? 25 : 0,
          lineItems: [{ id: 'pos-part', type: 'part', quantity: 1, unitPrice: 25, description: 'Shop part' }]
        }
      }] } });
      if (pathname === '/api/settings' && searchParams.get('key') === 'billing.paymentProviders') {
        return route.fulfill({ json: { value: { defaultProvider: 'paylynx', providers: [
          { key: 'paylynx', label: 'PayLynx', connected: true, mode: 'test' }
        ] } } });
      }
      if (pathname === '/api/payment-charge' && request.method() === 'GET') {
        expect(searchParams.get('staffCharge')).toBe('true');
        expect(searchParams.get('invoiceId')).toBe(invoiceId);
        return route.fulfill({ json: { ok: true, tokenizationKey: 'pk_fixture', mode: 'test',
          invoiceId, amount: 25, paymentProvider: 'paylynx' } });
      }
      if (pathname === '/api/payment-charge' || (pathname === '/api/invoice-response' && request.method() === 'POST')) {
        submissions.push(request.postDataJSON());
        if (pathname === '/api/payment-charge') await confirmCharge;
        paid = true;
        return route.fulfill({ json: { ok: true, stage: 'accepted', invoiceId, provider: 'paylynx', transactionId: 'fixture-charge' } });
      }
      return route.fulfill({ json: ['/api/customers', '/api/schedule', '/api/workitems'].includes(pathname) ? [] : { ok: true, items: [] } });
    });
    await page.setViewportSize({ width: tender === 'cash' ? 390 : 1440, height: 900 });
    await page.goto(`/invoices/${invoiceId}`);
    const collect = page.getByRole('button', { name: 'Collect payment', exact: true });
    await collect.click();
    const dialog = page.getByRole('dialog', { name: 'Collect payment' });
    await expect(dialog).toContainText('$25.00');
    await expect(dialog.getByRole('radio', { name: 'Check', exact: true })).toBeEnabled();
    try {
      await dialog.locator(`label[for="collect-payment-${tender}"]`).click();
      if (tender === 'cash') {
        const received = dialog.getByRole('textbox', { name: 'Cash received' });
        const record = dialog.getByRole('button', { name: 'Record payment' });
        await received.fill('20');
        await expect(record).toBeDisabled();
        await received.fill('40');
        await expect(dialog.getByText('$15.00', { exact: true })).toBeVisible();
        await record.click();
        await expect.poll(() => submissions).toEqual([{ invoiceId, tenantId: 'primary-location', action: 'pay',
          op: 'record-manual-payment', paymentAmount: 25, paymentMethod: 'cash' }]);
      } else {
        await expect(dialog.getByText('Sandbox · Test cards only')).toBeVisible();
        await expect(dialog.locator('iframe[title="PayLynx secure card details"]')).toBeVisible();
        const sent = page.waitForRequest(req => req.url().endsWith('/api/payment-charge') && req.method() === 'POST');
        await dialog.getByRole('button', { name: 'Charge $25.00', exact: true }).click();
        await sent;
        await expect(dialog.getByRole('button', { name: 'Close payment' })).toBeDisabled();
        await page.keyboard.press('Escape');
        await expect(dialog).toBeVisible();
        await expect.poll(() => submissions).toEqual([{ invoiceId, tenantId: 'primary-location', staffCharge: true, amount: '25.00',
          source: 'nonce-testfixture', expiryMonth: '12', expiryYear: '2030', billingZip: '78130' }]);
        releaseCharge();
      }
      await expect(dialog).toBeHidden();
      await expect(page).toHaveURL(new RegExp(`/invoices/${invoiceId}$`));
      await expect(collect).toHaveCount(0);
    } finally {
      releaseCharge();
    }
  });
}

for (const scenario of ['void', 'refund'] as const) {
  test(`a PayLynx ${scenario} records the selected invoice treatment`, async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('pathflow.dev.auth.user', JSON.stringify({
        role: 'admin', email: 'payments-qa@example.test', displayName: 'Payments QA'
      }));
    });
    const invoiceId = 'paylynx-invoice-fixture';
    const amount = scenario === 'void' ? 1 : 0.97;
    const creditInvoice = scenario === 'refund';
    let reversed = false;
    await page.route('**/api/**', route => {
      const request = route.request();
      const { pathname } = new URL(request.url());
      if (pathname === '/api/service-documents') {
        return route.fulfill({ json: { items: [{
          id: invoiceId, revision: 'fixture', document: {
            id: invoiceId, documentType: 'invoice', invoiceNumber: 'INV-PAYLYNX-VOID',
            stage: reversed && !creditInvoice ? 'sent' : 'accepted',
            total: reversed && creditInvoice ? 0.03 : 1, paidAmount: reversed ? 1 - amount : 1,
            returnCreditAmount: reversed && creditInvoice ? amount : 0,
            lineItems: [{ id: 'item', type: 'labor', description: 'Sandbox test', quantity: 1, unitPrice: 1 }],
            paymentTransactions: [{ provider: 'paylynx', transactionId: '83001', amount: 1, createdAt: '2026-11-16T13:00:00Z' }],
            refundTransactions: reversed ? [{
              id: 'reversal-83001', provider: 'paylynx', amount, transactionId: 'reversal-83001',
              originalTransactionId: '83001', operation: scenario, createdAt: '2026-11-16T13:01:00Z',
              creditInvoice, retainedFee: creditInvoice ? 0.03 : 0
            }] : []
          }
        }] } });
      }
      if (pathname === '/api/payment-refund') {
        if (request.method() === 'GET') return route.fulfill({ json: {
          operation: scenario, originalAmount: 1, refundableAmount: 1, invoiceTotal: 1, alreadyReversed: 0
        } });
        expect(request.postDataJSON()).toMatchObject({
          invoiceId, provider: 'paylynx', originalTransactionId: '83001', amount: amount.toFixed(2), alreadyReversed: 0,
          expectedOperation: scenario, creditInvoice, retainedFee: creditInvoice ? 0.03 : 0
        });
        reversed = true;
        return route.fulfill({ json: {
          ok: true, provider: 'paylynx', originalTransactionId: '83001', refundTransactionId: 'reversal-83001',
          operation: scenario, paidAmount: 1 - amount, returnCreditAmount: creditInvoice ? amount : 0,
          reversal: { id: 'reversal-83001', createdAt: '2026-11-16T13:01:00Z' }
        } });
      }
      return route.fulfill({ json: pathname === '/api/schedule' || pathname === '/api/customers' ? [] : { ok: true, items: [] } });
    });
    await page.goto(`/invoices/${invoiceId}`);
    await expect(page.getByRole('heading', { name: 'INV-PAYLYNX-VOID' })).toBeVisible();
    const stage = page.getByRole('combobox', { name: 'Stage', exact: true });
    await expect(stage).toHaveValue('accepted');
    await page.getByRole('button', { name: 'More invoice actions' }).click();
    await page.getByRole('button', { name: 'Return or void payment 83001' }).click();
    await expectCloseAlignment(page.getByRole('button',{name:'Close payment return',exact:true}));
    if (creditInvoice) {
      await page.getByLabel('Invoice treatment').selectOption('credit');
      await page.getByLabel('Card fee to retain (optional)').fill('0.03');
      await expect(page.getByRole('button', { name: 'Confirm Refund' })).toBeDisabled();
      await page.getByLabel('Reason for return (required)').fill('Returned parts');
      await expect(page.getByText('Customer receives').locator('..')).toContainText('$0.97');
      await page.getByRole('button', { name: 'Confirm Refund' }).click();
      await expect(page.getByText('Refunded $0.97 through PayLynx. Invoice credited.')).toBeVisible();
    } else {
      await expect(page.getByText('PayLynx can void the full', { exact: false })).toBeVisible();
      await page.getByRole('button', { name: 'Confirm Void' }).click();
      await expect(page.getByText('Voided $1.00 through PayLynx.')).toBeVisible();
    }
    await expect(stage).toHaveValue(creditInvoice ? 'accepted' : 'sent');

    await page.reload();
    await expect(stage).toHaveValue(creditInvoice ? 'accepted' : 'sent');
    if (creditInvoice) await expect(page.getByText('Return Credit', { exact: true })).toBeVisible();
  });
}

test('manual PayLynx card entry explains declines and blocks retries for an unconfirmed charge', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('pathflow.dev.auth.user', JSON.stringify({
      role: 'admin', email: 'payments-qa@example.test', displayName: 'Payments QA'
    }));
  });
  await stubPaylynxCardFields(page);
  let submissions = 0;
  await page.route('**/api/**', route => {
    const request = route.request();
    const { pathname, searchParams } = new URL(request.url());
    if (pathname === '/api/payment-charge') {
      if (request.method() === 'GET') {
        expect(searchParams.get('staffCharge')).toBe('true');
        expect(searchParams.has('publicToken')).toBe(false);
        return route.fulfill({ json: {
          invoiceNumber: 'INV-STAFF-CARD', paymentProvider: 'paylynx', amount: 125, paidAmount: 0,
          invoiceData: { total: 125 }, tokenizationKey: 'pk_fixture', paymentPending: submissions > 1
        } });
      }
      expect(request.postDataJSON()).toEqual({
        staffCharge: true, invoiceId: 'staff-invoice', tenantId: 'primary-location', amount: '125.00', source: 'nonce-TestNonce',
        expiryMonth: 12, expiryYear: 2030, billingZip: '78130'
      });
      submissions++;
      return submissions === 1
        ? route.fulfill({ status: 400, json: { code: 'security_code', error: 'The security code did not match. Check the card and try again.' } })
        : route.fulfill({ status: 409, json: { code: 'payment_pending' } });
    }
    return route.fulfill({ json: pathname === '/api/schedule' || pathname === '/api/customers' ? [] : { ok: true, items: [] } });
  });
  await page.goto('/invoices/staff-invoice/charge?tenantId=primary-location');
  const charge = page.getByRole('button', { name: 'Charge $125.00' });
  await charge.click();
  await expect(page.getByRole('alert')).toHaveText('The security code did not match. Check the card and try again.');
  await expect(charge).toBeEnabled();
  await charge.click();
  await expect(page.getByRole('alert')).toContainText('Payment is awaiting confirmation');
  await expect(charge).toBeDisabled();
  await page.reload();
  await expect(page.getByRole('alert')).toContainText('Payment is awaiting confirmation');
  await expect(charge).toBeDisabled();
  expect(submissions).toBe(2);
});

test('staff sends only the saved invoice balance to the PayLynx reader', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('pathflow.dev.auth.user', JSON.stringify({
      role: 'admin', email: 'payments-qa@example.test', displayName: 'Payments QA'
    }));
  });
  await stubPaylynxCardFields(page);
  let submissions = 0;
  await page.route('**/api/**', route => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (pathname === '/api/payment-charge') {
      if (request.method() === 'GET') return route.fulfill({ json: {
        invoiceNumber: 'INV-READER', paymentProvider: 'paylynx', amount: 125, paidAmount: 0,
        invoiceData: { total: 125 }, tokenizationKey: 'pk_fixture', terminalName: 'Shop card reader', surchargeBasisPoints: 300
      } });
      expect(request.postDataJSON()).toEqual({
        staffCharge: true, invoiceId: 'staff-invoice', tenantId: 'primary-location', amount: '125.00', channel: 'terminal'
      });
      submissions++;
      return route.fulfill({ json: { ok: true, provider: 'paylynx', invoiceId: 'staff-invoice',
        transactionId: '85201', paidAmount: 125, chargedAmount: 128.75, surchargeAmount: 3.75 } });
    }
    return route.fulfill({ json: pathname === '/api/schedule' || pathname === '/api/customers' ? [] : { ok: true, items: [] } });
  });
  await page.goto('/invoices/staff-invoice/charge?tenantId=primary-location');
  await page.getByRole('button', { name: 'Send to terminal' }).click();
  await expect(page.getByRole('heading', { name: 'Invoice paid' })).toBeVisible();
  expect(submissions).toBe(1);
});

test('day and week calendars fill the page, resize, and scroll in a short window', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1050 });
  await page.addInitScript(() => {
    localStorage.setItem('pathflow.dev.auth.user', JSON.stringify({
      role: 'admin', email: 'calendar-layout@example.test', displayName: 'Calendar Layout QA'
    }));
  });
  await page.route('**/api/**', route => {
    const { pathname } = new URL(route.request().url());
    return route.fulfill({ json: pathname === '/api/schedule' || pathname === '/api/customers' ? [] : { items: [] } });
  });
  await page.goto('/schedule');

  const content = page.locator('.schedule-content');
  const grid = page.locator('.scheduler_default_main');
  const timeline = grid.locator('.scheduler_default_scrollable');
  await expect(timeline).toBeVisible();

  async function expectFillsPage() {
    await expect.poll(() => content.evaluate(element => {
      const panel = element.querySelector('.schedule-shell')!;
      return Math.abs(element.getBoundingClientRect().bottom - panel.getBoundingClientRect().bottom
        - parseFloat(getComputedStyle(element).paddingBottom));
    })).toBeLessThan(2);
    expect(await timeline.evaluate(element => element.clientHeight)).toBeGreaterThan(500);
    expect(await content.evaluate(element => element.scrollHeight - element.clientHeight)).toBeLessThanOrEqual(1);
    const lastBay = grid.locator('.scheduler_default_rowheader').filter({ hasText: 'Four-Post Lift' });
    await expect.poll(async () => {
      const row = await lastBay.boundingBox();
      const area = await timeline.boundingBox();
      return Math.abs(area!.y + area!.height - row!.y - row!.height);
    }).toBeLessThan(6);
  }

  for (const height of [1050, 1400, 920]) {
    await page.setViewportSize({ width: 1440, height });
    for (const view of ['Day', 'Week']) {
      await page.getByRole('button', { name: view, exact: true }).click();
      await expectFillsPage();
    }
  }

  await page.setViewportSize({ width: 1280, height: 540 });
  for (const view of ['Day', 'Week']) {
    await page.getByRole('button', { name: view, exact: true }).click();
    await expect(grid).toBeVisible();
    await expect.poll(() => timeline.evaluate(element => element.clientHeight)).toBe(500);
    await content.evaluate(element => { element.scrollTop = 0; });
    await timeline.hover({ position: { x: 60, y: 80 } });
    await page.mouse.wheel(0, 800);
    await expect.poll(() => content.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
    await expect(grid.getByText('Four-Post Lift', { exact: true })).toBeInViewport();
    expect(await timeline.evaluate(element => element.scrollTop)).toBe(0);
  }

  // Growing a window while the page is scrolled must return to a fitted calendar.
  await page.setViewportSize({ width: 1440, height: 1050 });
  await expectFillsPage();
  await page.getByRole('button', { name: 'Month', exact: true }).click();
  await expect(page.locator('.month_default_main')).toBeVisible();
  await page.getByRole('button', { name: 'Day', exact: true }).click();
  await expectFillsPage();
});

test('month calendar fills the page and grows for a busy week', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1050 });
  await page.clock.setFixedTime(new Date('2026-07-15T17:00:00Z'));
  await page.addInitScript(() => {
    localStorage.setItem('pathflow.dev.auth.user', JSON.stringify({
      role: 'admin', email: 'month-layout@example.test', displayName: 'Month Layout QA'
    }));
  });
  const busyDay = Array.from({ length: 30 }, (_, index) => ({
    id: `month-event-${index}`,
    resource: 'bay-1',
    start: '2026-08-30T09:00:00',
    end: '2026-08-30T10:00:00',
    isBlocked: true,
    title: `Layout fixture ${index + 1}`
  }));
  await page.route('**/api/**', route => {
    const url = new URL(route.request().url());
    const setting = url.searchParams.get('key')?.toLowerCase() || '';
    if (setting.endsWith('schedule.viewmode')) return route.fulfill({ json: { value: 'month' } });
    if (url.pathname === '/api/schedule') return route.fulfill({ json: busyDay });
    if (url.pathname === '/api/customers') return route.fulfill({ json: [] });
    return route.fulfill({ json: { items: [] } });
  });

  await page.goto('/schedule');
  await expect(page.locator('.calendar-toolbar-center')).toHaveText('July 2026');
  const content = page.locator('.schedule-content');
  const month = content.locator('.month-shell');
  const grid = month.locator('.month_default_main');
  await expect(grid).toBeVisible();
  await expect.poll(() => content.evaluate(element => {
    const bottom = element.getBoundingClientRect().bottom;
    const panelBottom = element.querySelector('.schedule-shell')!.getBoundingClientRect().bottom;
    const padding = parseFloat(getComputedStyle(element).paddingBottom);
    return Math.abs(bottom - panelBottom - padding);
  })).toBeLessThan(2);
  await expect.poll(() => month.evaluate(element =>
    element.getBoundingClientRect().bottom - element.querySelector('.month_default_main')!.getBoundingClientRect().bottom
  )).toBeLessThan(8);

  await page.setViewportSize({ width: 1440, height: 540 });
  await expect.poll(() => content.evaluate(element => element.scrollHeight - element.clientHeight)).toBeGreaterThan(0);
  await grid.hover({ position: { x: 120, y: 80 } });
  await page.mouse.wheel(0, 1500);
  await expect.poll(() => content.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
  await expect(grid.locator('.month_default_cell').last()).toBeInViewport();

  await page.setViewportSize({ width: 1440, height: 1050 });
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await expect(page.locator('.calendar-toolbar-center')).toHaveText('August 2026');
  const events = grid.locator('.month_default_event');
  await expect(events).toHaveCount(busyDay.length);
  await expect.poll(() => content.evaluate(element => element.scrollHeight - element.clientHeight)).toBeGreaterThan(100);
  await grid.hover({ position: { x: 120, y: 80 } });
  await page.mouse.wheel(0, 2000);
  await expect(events.last()).toBeInViewport({ ratio: 1 });
  expect(await month.evaluate(element => element.scrollTop)).toBe(0);
});

test.describe('month scheduling', () => {
  test.use({ timezoneId: 'Asia/Tokyo' });

  test('moving a calendar appointment start carries over its duration, including overnight', async ({ page }) => {
    await page.clock.setFixedTime(new Date('2026-11-19T18:00:00Z'));
    await page.addInitScript(() => localStorage.setItem('pathflow.dev.auth.user', JSON.stringify({
      role: 'admin', email: 'calendar-duration@example.test', displayName: 'Calendar Duration QA'
    })));
    const customer = { id: 'overnight-customer', name: 'Overnight Booking' };
    const appointment = {
      id: 'overnight-appointment', customerId: customer.id, resource: 'bay-1',
      start: '2026-11-19T12:30:00', end: '2026-11-20T17:00:00'
    };
    const writes: Array<Record<string, unknown>> = [];
    await page.route('**/api/**', route => {
      const request = route.request();
      const { pathname, searchParams } = new URL(request.url());
      if (pathname === '/api/settings') {
        const key = searchParams.get('key') || '';
        if (key.endsWith('schedule.viewmode')) return route.fulfill({ json: { value: 'month' } });
        if (key === 'schedule.settings') return route.fulfill({ json: { value: {
          bays: [{ id: 'bay-1', name: 'Lift One' }], openHour: 7, closeHour: 17, timeZone: 'America/Chicago',
          holidays: [], federalYear: 2026, federalInitialized: true
        } } });
      }
      if (pathname === '/api/customers') return route.fulfill({ json: [customer] });
      if (pathname === '/api/schedule') {
        if (request.method() === 'GET') return route.fulfill({ json: [appointment] });
        const body = request.postDataJSON();
        if (!body.appointmentInfoSentAt) writes.push(body);
        Object.assign(appointment, body);
        return route.fulfill({ json: { ok: true, id: appointment.id } });
      }
      return route.fulfill({ json: { ok: true, items: [] } });
    });

    await page.goto('/schedule');
    await page.locator('.month_default_event').filter({ hasText: customer.name }).first().click();
    const editor = page.getByRole('dialog', { name: 'Appointment', exact: true });
    const start = editor.locator('input[aria-label="Start"]');
    const end = editor.locator('input[aria-label="End"]');
    const save = editor.getByRole('button', { name: 'Save', exact: true });
    await expect(start).toHaveValue('2026-11-19T12:30');
    await expect(end).toHaveValue('2026-11-20T17:00');
    await start.fill('');
    await expect(end).toHaveValue('2026-11-20T17:00');
    await expect(save).toBeDisabled();
    await start.fill('2026-11-23T14:15');
    await expect(end).toHaveValue('2026-11-24T18:45');

    await end.fill('2026-11-24T20:00');
    await expect(start).toHaveValue('2026-11-23T14:15');
    await start.fill('2026-11-24T09:00');
    await expect(end).toHaveValue('2026-11-25T14:45');
    await save.click();
    await expect(editor).toBeHidden();
    expect(writes).toMatchObject([{ id: appointment.id, start: '2026-11-24T09:00:00', end: '2026-11-25T14:45:00' }]);
  });

  test('clicking a month day or date opens the appointment editor and saves on the chosen shop date', async ({ page }) => {
    await page.clock.setFixedTime(new Date('2026-11-19T18:00:00Z'));
    await page.addInitScript(() => localStorage.setItem('pathflow.dev.auth.user', JSON.stringify({
      role: 'admin', email: 'month-scheduling@example.test', displayName: 'Month Scheduling QA'
    })));
    const customer = { id: 'month-customer', name: 'Month Customer', email: 'month@example.test' };
    const appointments: any[] = [];
    const writes: any[] = [];
    const messages: string[] = [];
    await page.route('**/api/**', route => {
      const request = route.request();
      const url = new URL(request.url());
      const body = request.method() === 'POST' ? request.postDataJSON() : null;
      if (url.pathname === '/api/settings') {
        const key = url.searchParams.get('key') || '';
        if (key.endsWith('schedule.viewmode')) return route.fulfill({ json: { value: 'month' } });
        if (key === 'schedule.settings') return route.fulfill({ json: { value: {
          bays: [{ id: 'bay-1', name: 'Lift One' }, { id: 'bay-2', name: 'Lift Two' }],
          openHour: 9, closeHour: 17, timeZone: 'America/Los_Angeles', showWeekends: false,
          holidays: ['2026-11-24'], federalYear: 2026, federalInitialized: true
        } } });
      }
      if (url.pathname === '/api/customers') return route.fulfill({ json: [customer] });
      if (url.pathname === '/api/schedule') {
        if (!body) return route.fulfill({ json: appointments });
        if (!body.appointmentInfoSentAt) writes.push(body);
        if (body.id) Object.assign(appointments.find(item => item.id === body.id), body);
        else appointments.push({ ...body, id: 'month-appointment' });
        return route.fulfill({ json: { ok: true, id: 'month-appointment' } });
      }
      if (body && (url.pathname === '/api/email' || url.pathname === '/api/sms')) messages.push(url.pathname);
      return route.fulfill({ json: { ok: true, items: [] } });
    });
    await page.goto('/schedule?customerId=month-customer&autoOpen=0');
    const month = page.locator('.month_default_main');
    await expect(month).toBeVisible();
    const cell = (day: number) => month.locator('.month_default_cell').filter({
      has: page.locator('.month_default_cell_header').getByText(String(day), { exact: true })
    });
    const editor = page.getByRole('dialog', { name: 'Appointment', exact: true });
    await cell(20).click({ position: { x: 40, y: 50 } });
    await expect(editor).toBeVisible();
    await expect(editor.locator('input[aria-label="Start"]')).toHaveValue('2026-11-20T09:00');
    await expect(editor.locator('input[aria-label="End"]')).toHaveValue('2026-11-20T13:00');
    await expect(editor.getByRole('combobox', { name: 'Customer', exact: true })).toHaveValue(/month-customer/);
    await editor.getByRole('combobox', { name: 'Lift / Bay (Category)' }).selectOption({ label: 'Lift Two' });
    await editor.getByRole('textbox', { name: 'Notes', exact: true }).fill('Created from Month view');
    await editor.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(editor).toBeHidden();
    await expect.poll(() => writes.length).toBe(1);
    expect(writes[0]).toMatchObject({ customerId: customer.id, resource: 'bay-2', notes: 'Created from Month view' });
    expect(writes[0].start).toMatch(/^2026-11-20T09:00/);
    expect(writes[0].end).toMatch(/^2026-11-20T13:00/);
    await expect.poll(() => messages).toEqual(['/api/email']);
    await expect.poll(() => appointments[0].appointmentInfoSentCustomerId).toBe(customer.id);
    await month.locator('.month_default_event').filter({ hasText: customer.name }).click();
    await expect(editor.locator('input[aria-label="Start"]')).toHaveValue('2026-11-20T09:00');
    await expect(editor.getByRole('textbox', { name: 'Notes', exact: true })).toHaveValue('Created from Month view');
    await expect(editor.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
    for (const width of [768, 320]) {
      await page.setViewportSize({ width, height: 788 });
      await expect.poll(() => editor.locator('footer').evaluate(footer => {
        const [remove, cancel, save] = [...footer.querySelectorAll('button')].map(button => button.getBoundingClientRect());
        const bounds = footer.getBoundingClientRect();
        return Math.abs(remove.top - save.top) < 1 && Math.abs(cancel.top - save.top) < 1 &&
          remove.left >= bounds.left && save.right <= bounds.right &&
          cancel.left > remove.right && save.left > cancel.right;
      })).toBe(true);
    }
    await editor.getByRole('textbox', { name: 'Notes', exact: true }).fill('Internal note changed');
    await editor.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(editor).toBeHidden();

    await page.setViewportSize({ width: 1280, height: 720 });
    await cell(23).locator('.month_default_cell_header').click();
    await expect(editor.locator('input[aria-label="Start"]')).toHaveValue('2026-11-23T09:00');
    await expect(editor.locator('select[aria-label="Customer"] option:checked')).toHaveText('Unassigned');
    await editor.getByRole('button', { name: 'Close appointment', exact: true }).click();
    await cell(24).click({ position: { x: 40, y: 50 } });
    await expect(page.getByText('Closed for holiday.', { exact: true })).toBeVisible();
    await expect(editor).toBeHidden();

    await page.setViewportSize({ width: 390, height: 844 });
    await cell(25).click({ position: { x: 10, y: 50 } });
    await expect(editor.locator('input[aria-label="Start"]')).toHaveValue('2026-11-25T09:00');
    await editor.getByRole('button', { name: 'Close appointment', exact: true }).click();
    expect(writes).toHaveLength(2);
    expect(messages).toEqual(['/api/email']);

    await page.setViewportSize({ width: 1280, height: 720 });
    await month.locator('.month_default_event').filter({ hasText: customer.name }).click();
    await expect(editor.locator('select[aria-label="Lift / Bay (Category)"] option:checked')).toHaveText('Lift Two');
    await editor.getByRole('combobox', { name: 'Lift / Bay (Category)' }).selectOption({ label: 'Lift One' });
    await editor.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(editor).toBeHidden();
    expect(writes[2]).toMatchObject({ id: 'month-appointment', resource: 'bay-1', start: writes[0].start, end: writes[0].end });
    await expect.poll(() => messages).toEqual(['/api/email', '/api/email']);
  });
});

test('the Tabler appointment editor supports selecting a bay and blocking it', async ({ page }) => {
  const email = 'calendar-ui@example.test';
  await page.addInitScript(devEmail => {
    localStorage.setItem('pathflow.dev.auth.user', JSON.stringify({
      role: 'admin', email: devEmail, displayName: 'Calendar QA'
    }));
  }, email);
  const customer = await page.request.post('/api/customers', {
    headers: {
      'x-tenant-id': 'primary-location',
      'x-dev-user-email': email,
      'x-dev-user-roles': 'authenticated,admin'
    },
    data: { name: 'Calendar Fixture', firstName: 'Calendar', lastName: 'Fixture', email: 'fixture@example.test' }
  });
  expect(customer.ok(), await customer.text()).toBeTruthy();
  const { id } = await customer.json();
  await page.goto(`/schedule?customerId=${encodeURIComponent(id)}&autoOpen=0`);
  await page.getByRole('button', { name: 'Pick manually' }).click();
  const editor = page.getByRole('dialog', { name: 'Appointment', exact: true });
  await expect(editor.getByRole('combobox', { name: 'Customer' })).toHaveValue(new RegExp(id));
  const bays = editor.getByRole('combobox', { name: 'Lift / Bay (Category)' });
  await expect(bays.locator('option').first()).toBeAttached();
  await bays.selectOption({ index: 0 });
  await editor.getByRole('checkbox', { name: 'Block bay' }).check();
  await expect(editor.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
  await editor.getByRole('textbox', { name: 'Block label' }).fill('Lift inspection');
  await expect(editor.getByRole('textbox', { name: 'Block label' })).toHaveValue('Lift inspection');
  await editor.getByRole('button', { name: 'Close appointment', exact: true }).click();
  await expect(editor).toBeHidden();
});

test('quote detail sends a saved draft and resends it through selected channels', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('pathflow.dev.auth.user', JSON.stringify({
      role: 'admin', email: 'quote-send-qa@example.test', displayName: 'Quote Send QA'
    }));
  });
  const quoteId = 'draft-quote-fixture';
  const customerId = 'quote-customer-fixture';
  const visitPath = '/visit/primary-location#quote-fixture';
  let shared = {
    id: quoteId, documentType: 'quote', stage: 'draft', invoiceNumber: 'QTE-SEND-QA',
    customerId, customerName: 'Quote Test Customer', customerEmail: 'old-quote@example.test',
    lineItems: [{ id: 'fixture-part', type: 'part', description: 'Brake rotor', quantity: 1, unitPrice: 120 }],
    timeline: [] as Array<{ message: string }>
  };
  let revision = 1;
  let rejectEmail = true;
  const deliveries: Array<{ channel: string; to: string; message: string }> = [];

  await page.route('**/api/**', route => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (pathname === '/api/service-documents') {
      if (request.method() === 'POST') {
        shared = request.postDataJSON().document;
        return route.fulfill({ json: { revision: String(++revision) } });
      }
      return route.fulfill({ json: { items: [{ id: quoteId, revision: String(revision), document: shared }] } });
    }
    if (pathname === '/api/customers') return route.fulfill({ json: [{
      id: customerId, name: shared.customerName, email: 'current-quote@example.test', phone: '+15125550103'
    }] });
    if (pathname === '/api/customer-portal') {
      expect(request.postDataJSON().documentId).toBe(quoteId);
      return route.fulfill({ json: { status: 'active', path: visitPath } });
    }
    if (pathname === '/api/quote-response' && request.method() === 'POST') {
      const { quoteId: publishedId, publicToken, quoteData } = request.postDataJSON();
      expect(publishedId).toBe(quoteId);
      expect(quoteData.lineItems[0].description).toBe('Brake rotor');
      return route.fulfill({ json: { ok: true, quoteId: publishedId, publicToken } });
    }
    if ((pathname === '/api/email' || pathname === '/api/sms') && request.method() === 'POST') {
      const { to, message } = request.postDataJSON();
      deliveries.push({ channel: pathname, to, message });
      if (pathname === '/api/email' && rejectEmail) {
        return route.fulfill({ status: 502, json: { error: 'Test email delivery failed' } });
      }
      return route.fulfill({ json: { ok: true } });
    }
    return route.fulfill({ json: pathname === '/api/schedule' ? [] : { ok: true, items: [] } });
  });

  await page.goto(`/quotes/${quoteId}`);
  const stage = page.getByRole('combobox', { name: 'Stage', exact: true });
  const send = page.getByRole('button', { name: 'Send Quote', exact: true });
  const dialog = page.getByRole('dialog', { name: 'Send Quote', exact: true });
  await expect(send).toBeEnabled();
  await stage.selectOption('sent');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(stage).toHaveValue('draft');
  expect(deliveries).toHaveLength(0);

  await send.click();
  await expect(dialog.getByText('current-quote@example.test')).toBeVisible();
  await expect(dialog.getByText('Amount due to request:')).toHaveCount(0);
  await dialog.getByRole('checkbox', { name: /SMS/ }).uncheck();
  const sendNow = dialog.getByRole('button', { name: 'Send Now', exact: true });
  await sendNow.click();
  await expect(dialog.getByRole('alert')).toHaveText('Quote could not be sent. Email failed: Test email delivery failed');
  await expect(stage).toHaveValue('draft');
  expect(shared.stage).toBe('draft');

  rejectEmail = false;
  await sendNow.click();
  await expect(dialog).toBeHidden();
  await expect(stage).toHaveValue('sent');
  await expect.poll(() => shared.stage).toBe('sent');
  expect(shared.timeline.filter(row => row.message.includes('sent to customer by')).map(row => row.message))
    .toEqual(['Quote sent to customer by email.']);

  await page.setViewportSize({ width: 390, height: 844 });
  const resend = page.getByRole('button', { name: 'Resend Quote', exact: true });
  await resend.click();
  const resendDialog = page.getByRole('dialog', { name: 'Resend Quote', exact: true });
  await expect(resendDialog).toBeInViewport();
  await resendDialog.getByRole('checkbox', { name: /Email/ }).uncheck();
  await resendDialog.getByRole('button', { name: 'Send Now', exact: true }).click();
  await expect(resendDialog).toBeHidden();
  await expect(stage).toHaveValue('sent');
  expect(deliveries.map(({ channel, to }) => [channel, to])).toEqual([
    ['/api/email', 'current-quote@example.test'], ['/api/email', 'current-quote@example.test'], ['/api/sms', '+15125550103']
  ]);
  expect(deliveries.every(({ message }) => message.includes(visitPath))).toBeTruthy();
  await stage.selectOption('accepted');
  await expect(resend).toHaveCount(0);
});

test('quote decision reaches the shared document and one staff notification', async ({ page, request }) => {
  const tenant = await staffWorkspace(request);
  expect(tenant).toBeTruthy();
  const headers = { 'x-tenant-id': tenant };
  const quoteId = randomUUID();
  const token = randomUUID();
  const document = { id: quoteId, documentType: 'quote', stage: 'sent', invoiceNumber: 'QTE-QA', customerName: 'Synthetic Customer' };
  const shared = await request.post('/api/service-documents', { headers, data: { id: quoteId, document } });
  expect(shared.ok()).toBeTruthy();
  const { revision } = await shared.json();
  const latest = await request.post('/api/service-documents', { headers, data: {
    id: quoteId, revision, document: { ...document, customerNote: 'Current revision' }
  } });
  expect(latest.ok()).toBeTruthy();
  const stale = await request.post('/api/service-documents', { headers, data: {
    id: quoteId, revision, document: { ...document, customerNote: 'Older session' }
  } });
  expect(stale.status()).toBe(409);
  const snapshot = await request.post('/api/quote-response', { headers, data: {
    op: 'publish-snapshot', quoteId, publicToken: token, quoteNumber: 'QTE-QA',
    quoteData: { quoteId, quoteNumber: 'QTE-QA', customerName: 'Synthetic Customer', total: 125 }
  } });
  expect(snapshot.ok()).toBeTruthy();
  const query = new URLSearchParams({ quoteId, tenantId: tenant, publicToken: token });
  await page.goto(`/quote-response?${query}`);
  await page.getByRole('button', { name: 'Accept Quote' }).click();
  await expect.poll(async () => {
    const response = await request.get('/api/service-documents', { headers });
    const { items } = await response.json();
    return items.find((row: { id: string }) => row.id === quoteId)?.document?.stage;
  }).toBe('accepted');
  const notifications = await request.get('/api/notifications?scope=all', { headers });
  const feed = await notifications.json();
  expect(feed.items.filter((item: { entityId: string }) => item.entityId === quoteId)).toHaveLength(1);
});

test('a scheduled job does not bring its converted quote back to the dashboard', async ({ page }) => {
  const email = `scheduled-quote-${randomUUID()}@example.test`;
  const password = randomUUID();
  const tenant = await staffWorkspace(page.request, email, password);
  const headers = { 'x-tenant-id': tenant };
  const customerName = 'Scheduled Quote Fixture';
  async function post(path: string, data: object) {
    const response = await page.request.post(`/api/${path}`, { headers, data });
    expect(response.ok(), await response.text()).toBeTruthy();
    return response.json();
  }
  const { id: customerId } = await post('customers', { name: customerName });
  const lanesResponse = await page.request.get('/api/lanes', { headers });
  const lanes = await lanesResponse.json() as Array<{ id: string; stageKey: string }>;
  const quoteLaneId = lanes.find(lane => lane.stageKey === 'quote')!.id;
  const quoteId = randomUUID();
  const invoiceId = randomUUID();
  const otherQuoteId = randomUUID();
  await post('service-documents', { id: quoteId, document: {
    id: quoteId, documentType: 'quote', stage: 'accepted', customerId, customerName, invoiceNumber: 'QTE-SCHEDULED'
  } });
  await post('service-documents', { id: otherQuoteId, document: {
    id: otherQuoteId, documentType: 'quote', stage: 'sent', customerId, customerName, invoiceNumber: 'QTE-OTHER'
  } });
  await post('service-documents', { id: invoiceId, document: {
    id: invoiceId, documentType: 'invoice', stage: 'sent', sourceQuoteId: quoteId,
    customerId, customerName, invoiceNumber: 'INV-SCHEDULED', paidAmount: 0, total: 100
  } });
  await post('invoice-response', {
    op: 'record-manual-payment', action: 'pay', invoiceId, invoiceNumber: 'INV-SCHEDULED',
    customerId, customerName, paymentAmount: 100
  });
  const workItems = async (): Promise<Array<{ id: string; invoiceId?: string; title: string; laneId: string }>> => {
    const response = await page.request.get('/api/workitems', { headers });
    expect(response.ok()).toBeTruthy();
    return response.json();
  };
  const job = (await workItems()).find(item => item.invoiceId === invoiceId);
  expect(job).toBeTruthy();
  await post('settings', { op: 'set', key: 'schedule.settings', value: {
    openHour: 0, closeHour: 24, timeZone: 'America/Chicago', showWeekends: true
  } });
  await post('schedule', {
    start: new Date(Date.now() + 3600000).toISOString(), end: new Date(Date.now() + 7200000).toISOString(),
    resource: 'bay-1', customerId, workItemId: job!.id
  });
  const stale = await post('workitems', {
    title: `Previously created quote [doc=${quoteId}]`, laneId: quoteLaneId, customerId
  });
  const other = await post('workitems', {
    title: `Different quote [doc=${otherQuoteId}]`, laneId: quoteLaneId, customerId
  });

  await signInToDashboard(page, email, password);
  const quotes = page.locator('.lane').filter({ has: page.getByRole('button', { name: 'Add to Quotes', exact: true }) });
  const scheduled = page.locator('.lane').filter({ has: page.getByRole('button', { name: 'Add to Scheduled', exact: true }) });
  await expect(scheduled.getByText(customerName, { exact: true })).toHaveCount(1);
  await expect(quotes.getByRole('button', { name: 'Quote: QTE-OTHER' })).toBeVisible();
  await expect(quotes.getByRole('button', { name: 'Quote: QTE-SCHEDULED' })).toHaveCount(0);

  for (const id of [stale.id, other.id]) {
    const removed = await page.request.delete(`/api/workitems/${id}`, { headers });
    expect(removed.ok()).toBeTruthy();
  }
  // Revisit with documents already loaded to exercise dashboard card rebuilding.
  await page.getByRole('link', { name: 'Quotes & Invoices', exact: true }).click();
  await page.getByRole('link', { name: 'Dashboard', exact: true }).click();
  await expect(scheduled.getByText(customerName, { exact: true })).toHaveCount(1);
  await expect(quotes.getByRole('button', { name: 'Quote: QTE-OTHER' })).toBeVisible();
  expect((await workItems()).filter(item => item.laneId === quoteLaneId && item.title.includes(`[doc=${quoteId}]`))).toHaveLength(0);
});

test('the invoice lane creates and opens the correct invoice for a returning customer', async ({ page }) => {
  const email = `invoice-lane-${randomUUID()}@example.test`;
  const password = randomUUID();
  const tenant = await staffWorkspace(page.request, email, password);
  const headers = { 'x-tenant-id': tenant };
  const customerName = 'Returning Invoice Customer';
  async function post(path: string, data: object) {
    const response = await page.request.post(`/api/${path}`, { headers, data });
    expect(response.ok(), await response.text()).toBeTruthy();
    return response.json();
  }

  const { id: customerId } = await post('customers', { name: customerName, vehicleMake: 'Jeep' });
  const lanes = await (await page.request.get('/api/lanes', { headers })).json();
  const invoiceLaneId = lanes.find((lane: { stageKey: string }) => lane.stageKey === 'invoiced').id;
  const historicalId = randomUUID();
  const otherVisitId = randomUUID();
  const oldCustomerId = randomUUID();
  await post('service-documents', { id: historicalId, document: {
    id: historicalId, documentType: 'invoice', stage: 'accepted', invoiceNumber: 'INV-HISTORICAL',
    customerName, customerId: oldCustomerId, vehicle: '2016 Ford', total: 100, paidAmount: 100
  } });
  await post('service-documents', { id: otherVisitId, document: {
    id: otherVisitId, documentType: 'invoice', stage: 'sent', invoiceNumber: 'INV-OTHER-VISIT',
    customerName, customerId, total: 100, paidAmount: 0
  } });
  await post('invoice-response', {
    op: 'record-manual-payment', action: 'pay', invoiceId: otherVisitId, invoiceNumber: 'INV-OTHER-VISIT',
    customerId, customerName, paymentAmount: 100
  });
  const cards = await (await page.request.get('/api/workitems', { headers })).json();
  const oldJob = cards.find((card: { invoiceId?: string }) => card.invoiceId === otherVisitId);
  await post('settings', { key: 'schedule.settings', value: {
    openHour: 0, closeHour: 24, timeZone: 'America/Chicago', showWeekends: true
  } });
  await post('schedule', {
    start: new Date(Date.now() + 3600000).toISOString(), end: new Date(Date.now() + 7200000).toISOString(),
    resource: 'bay-1', customerId, workItemId: oldJob.id
  });
  const legacy = await post('workitems', { title: customerName, laneId: invoiceLaneId, customerId });

  await signInToDashboard(page, email, password);
  const add = page.getByRole('button', { name: 'Add to Invoices', exact: true });
  const invoices = page.locator('.lane').filter({ has: add });
  const unlinked = invoices.locator('.card').filter({ has: page.getByRole('button', { name: 'Create Invoice', exact: true }) });
  await expect(unlinked.getByRole('button', { name: /Invoice:/ })).toHaveCount(0);
  await expect(invoices.getByRole('button', { name: 'Invoice: INV-HISTORICAL' })).toBeVisible();
  const scheduled = page.locator('.lane').filter({ has: page.getByRole('button', { name: 'Add to Scheduled', exact: true }) });
  await expect(scheduled.getByText(customerName, { exact: true })).toBeVisible();
  await expect(invoices.getByRole('button', { name: 'Invoice: INV-OTHER-VISIT' })).toHaveCount(0);

  await add.click();
  await page.getByRole('textbox', { name: 'Search customers' }).fill(customerName);
  await page.getByRole('button', { name: `Create invoice for ${customerName}` }).click();
  await expect(page.getByRole('heading', { name: 'New Invoice Wizard' })).toBeVisible();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(page.getByText('Saved as draft', { exact: true })).toBeVisible();
  async function drafts() {
    const response = await page.request.get('/api/service-documents', { headers });
    expect(response.ok()).toBeTruthy();
    return (await response.json()).items.map((item: { document: object }) => item.document)
      .filter((doc: { stage?: string }) => doc?.stage === 'draft') as Array<{ id: string; invoiceNumber: string; customerId: string }>;
  }
  await expect.poll(async () => (await drafts()).length).toBe(1);
  const [newDraft] = await drafts();
  expect(newDraft.customerId).toBe(customerId);
  await page.goto('/dashboard');
  await invoices.getByRole('button', { name: `Invoice: ${newDraft.invoiceNumber}`, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/invoices/${newDraft.id}$`));
  await expect(page.getByRole('heading', { name: newDraft.invoiceNumber, exact: true })).toBeVisible();

  await page.goto('/dashboard');
  await unlinked.getByRole('button', { name: 'Create Invoice', exact: true }).click();
  await expect.poll(() => new URL(page.url()).searchParams.get('workItemId')).toBe(legacy.id);
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect.poll(async () => {
    const cards = await (await page.request.get('/api/workitems', { headers })).json();
    return cards.find((card: { id: string }) => card.id === legacy.id)?.title;
  }).toMatch(/\[doc=inv-/);

  await page.goto('/dashboard');
  await add.click();
  await page.getByRole('textbox', { name: 'Search customers' }).fill('New InvoiceCustomer');
  await page.getByRole('button', { name: 'Add New Customer' }).click();
  const customerForm = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: 'Add Customer', exact: true }) });
  await expectCloseAlignment(customerForm.getByRole('button',{name:'Close customer form',exact:true}));
  await expect(customerForm.getByRole('textbox', { name: 'First Name *', exact: true })).toHaveValue('New');
  await expect(customerForm.getByRole('textbox', { name: 'Last Name *', exact: true })).toHaveValue('InvoiceCustomer');
  await customerForm.getByRole('textbox', { name: 'Phone *', exact: true }).fill('5125550106');
  await customerForm.getByRole('textbox', { name: 'Email *', exact: true }).fill('first-invoice@example.test');
  await customerForm.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'New Invoice Wizard' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Continue', exact: true })).toBeEnabled();
});

test('the dashboard saves a phone lead with just a name and phone', async ({ page }) => {
  const email = `phone-lead-${randomUUID()}@example.test`;
  const password = randomUUID();
  const tenant = await staffWorkspace(page.request, email, password);
  const headers = { 'x-tenant-id': tenant };
  await signInToDashboard(page, email, password);
  await page.getByRole('button', { name: 'Add to Leads', exact: true }).click();
  await page.getByRole('button', { name: 'Add New Customer' }).click();
  await expect(page.getByRole('heading', { name: 'New Phone Lead' })).toBeVisible();
  const saveLead = page.getByRole('button', { name: 'Save Lead', exact: true });
  await page.getByRole('textbox', { name: 'First Name *', exact: true }).fill('First-time caller');
  await page.getByRole('textbox', { name: 'Phone *', exact: true }).fill('51255501');
  await expect(saveLead).toBeDisabled();
  await page.getByRole('textbox', { name: 'Phone *', exact: true }).fill('5125550143');
  await expect(saveLead).toBeInViewport();
  await saveLead.click();
  await expect(page.getByRole('heading', { name: 'New Phone Lead' })).toBeHidden();
  await expect(page.locator('.card').getByText('First-time caller', { exact: true })).toBeVisible();

  const customers = async (): Promise<Array<{ id: string; name: string; phone: string; email: string }>> =>
    (await page.request.get('/api/customers', { headers })).json();
  const cards = async (): Promise<Array<{ customerId: string; leadSource: string; message: string }>> =>
    (await page.request.get('/api/workitems', { headers })).json();
  const customer = (await customers()).find(row => row.name === 'First-time caller');
  expect(customer).toMatchObject({ phone: '+15125550143', email: '' });
  expect((await cards()).find(row => row.customerId === customer!.id)).toMatchObject({ leadSource: 'phone', message: '' });

  await page.reload();
  await expect(page.locator('.card').getByText('First-time caller', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Add to Leads', exact: true }).click();
  await page.getByRole('textbox', { name: 'Phone inquiry notes' }).fill('Called back about a lift');
  await page.getByRole('button', { name: 'Add New Customer' }).click();
  await page.getByRole('textbox', { name: 'Phone *', exact: true }).fill('5125550143');
  await page.getByRole('button', { name: 'Use existing customer First-time caller' }).click();
  await expect.poll(async () => (await cards()).find(row => row.message === 'Called back about a lift')).toMatchObject({
    customerId: customer!.id, leadSource: 'phone'
  });
  expect((await customers()).filter(row => row.phone === '+15125550143')).toHaveLength(1);
});

test('the Exodus widget requires a VIN and accepts a callback from another origin', async ({ page, context, request }) => {
  await page.addInitScript(() => {
    localStorage.setItem('pathflow.dev.auth.user', JSON.stringify({
      role: 'admin', email: 'widget-qa@example.test', displayName: 'Widget QA'
    }));
  });
  await page.goto('/admin-settings');
  await page.getByText('Web Widget', { exact: true }).first().click();
  const testVin = page.getByRole('textbox', { name: 'VIN (required)' });
  await expect(testVin).toBeVisible();
  await page.getByRole('textbox', { name: 'First Name', exact: true }).fill('Callback');
  await page.getByRole('textbox', { name: 'Last Name', exact: true }).fill('Fixture');
  await page.getByRole('textbox', { name: 'Phone', exact: true }).fill('5125550102');
  const submit = page.getByRole('button', { name: 'Submit Test Lead' });
  await expect(submit).toBeDisabled();
  await testVin.fill('1FMDE5BH0MLA00001');
  await expect(submit).toBeEnabled();
  const generated = await page.locator('ui-textarea.widget-code textarea').inputValue();
  expect(generated).toContain("const apiUrl = '/api/widget/lead'");
  const snippet = generated.replace("const apiUrl = '/api/widget/lead'", "const apiUrl = 'http://127.0.0.1:7071/api/widget/lead'");
  const site = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(snippet);
  });
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  try {
    const address = site.address();
    if (!address || typeof address === 'string') throw new Error('The widget fixture has no HTTP port.');
    const phone = await context.newPage();
    await phone.setViewportSize({ width: 390, height: 844 });
    await phone.goto(`http://127.0.0.1:${address.port}/contact`);
    await phone.locator('[name=firstName]').fill('Callback');
    await phone.locator('[name=lastName]').fill('Fixture');
    await phone.locator('[name=phone]').fill('5125550102');
    await phone.locator('[name=message]').fill('Please call about a synthetic service request.');
    for (const [label, route] of [['Privacy Policy', 'privacy-policy'], ['Terms', 'terms-and-conditions']]) {
      const link = phone.getByRole('link', { name: label, exact: true });
      await expect(link).toHaveAttribute('href', 'https://www.pathflow-app.com/' + route + '?shop=exodus4x4');
      await page.goto('/' + route + '?shop=exodus4x4');
      await expect(page.locator('a[href^="mailto:"]')).toHaveAttribute('href', 'mailto:support@exodus4x4.com');
      await expect(page.locator('body')).not.toContainText('robert@');
      await page.goto('/' + route);
      await expect(page.locator('a[href^="mailto:"]')).toHaveAttribute('href', /^mailto:.*@pathflow-app\.com$/);
    }
    const vin = phone.getByRole('textbox', { name: 'VIN (required)' });
    await expect(vin).toHaveAttribute('required', '');
    for (const value of ['', '1FMDE5BH0MLA0000I']) {
      await vin.fill(value);
      await phone.getByRole('button', { name: 'Send Request' }).click();
      await expect(phone.locator('input[name=vin]:invalid')).toHaveCount(1);
      await expect(phone.getByRole('status')).toBeEmpty();
    }
    await vin.fill('1fmde5bh0mla00001');
    const [response] = await Promise.all([
      phone.waitForResponse('http://127.0.0.1:7071/api/widget/lead', { timeout: 8000 }),
      phone.getByRole('button', { name: 'Send Request' }).click()
    ]);
    const lead = await response.json();
    expect(lead.leadCreated).toBe(true);
    expect(lead.sms.confirmationAttempted).toBe(false);
    await expect(phone.getByRole('status')).toContainText('Your request was sent');
    const cards = await request.get('/api/workitems', { headers: {
      'x-tenant-id': lead.tenantId, 'x-dev-user-email': 'widget-qa@example.test', 'x-dev-user-roles': 'authenticated,admin'
    } });
    expect((await cards.json()).filter((item: { id: string }) => item.id === lead.leadId)).toMatchObject([
      { vin: '1FMDE5BH0MLA00001' }
    ]);
  } finally {
    site.close();
  }
});

test('external checkout stays pending in a non-default workspace', async ({ page, context, request }) => {
  const tenant = await staffWorkspace(request);
  const headers = { 'x-tenant-id': tenant };
  const invoiceId = randomUUID();
  const publicToken = randomUUID();
  const published = await request.post('/api/invoice-response', { headers, data: {
    op: 'publish-snapshot', invoiceId, publicToken, invoiceNumber: 'INV-QA',
    amount: '180.00', paymentProvider: 'stripe', paymentUrl: 'https://checkout.example.test/invoice',
    invoiceData: { total: 180, subtotal: 180, lineItems: [] }
  } });
  expect(published.ok()).toBeTruthy();
  await context.route('https://checkout.example.test/**', route => route.fulfill({ body: 'Isolated checkout fixture' }));
  const query = new URLSearchParams({ invoiceId, tenantId: tenant, publicToken, paid: '1' });
  await page.goto(`/invoice-payment?${query}`);
  await page.getByRole('button', { name: 'Checkout & Pay' }).click();
  await expect(page.getByText(/Payment is not yet confirmed here/)).toBeVisible();
  const pending = await request.get(`/api/invoice-response?invoiceId=${invoiceId}`, { headers });
  expect((await pending.json()).item.paidAmount).toBe(0);
});
test('one customer visit link follows the quote, invoice, appointment and pickup', async ({ page, browser }) => {
  const email = `portal-staff-${randomUUID()}@example.test`;
  const password = randomUUID();
  const tenant = await staffWorkspace(page.request, email, password);
  const headers = { 'x-tenant-id': tenant };
  async function post(path: string, data: object) {
    const response = await page.request.post(`/api/${path}`, { headers, data });
    expect(response.ok(), await response.text()).toBeTruthy();
    return response.json();
  }
  const { id: customerId } = await post('customers', {
    name: 'Portal Test Customer', email: 'portal-customer@example.test', phone: '+15125550129',
    vehicleYear: '2024', vehicleMake: 'Jeep', vehicleModel: 'Wrangler'
  });
  await post('settings', {
    key: 'billing.paymentProviders', value: {
      defaultProvider: 'stripe', providers: [{ key: 'stripe', label: 'Stripe', connected: true, mode: 'test' }]
    }
  });
  await post('settings', { key: 'schedule.settings', value: {
    openHour: 0, closeHour: 24, timeZone: 'America/Chicago', showWeekends: true
  } });
  await post('settings', { key: 'business.tax.rate', value: 8.25 });
  await post('settings', { key: 'business.labor.rates', value: [
    { id: 'installation', name: 'Installation labor', price: 40, taxable: true },
    { id: 'inspection', name: 'Final inspection', price: 10, taxable: false }
  ] });
  await post('inventory', { op: 'upsertItem', name: 'Alignment Hardware Kit', sku: 'ALIGN-KIT', unitCost: 100, price: 100 });

  await page.context().clearCookies();
  await signInToDashboard(page, email, password);
  await page.goto(`/invoices/new?type=quote&customerId=${customerId}`);
  const next = page.getByRole('button', { name: 'Continue', exact: true });
  await next.click();
  const quoteViewport = page.viewportSize()!;
  await page.setViewportSize({ width: 390, height: 844 });
  const addLabor = page.getByRole('button', { name: 'Add Labor Line' });
  const removeLabor = page.getByRole('button', { name: 'Remove Labor', exact: true });
  await addLabor.click();
  await removeLabor.click();
  await expect(removeLabor).toHaveCount(0);
  await addLabor.click();
  const labor = page.locator('.line-item-row').filter({ has: removeLabor });
  await labor.getByRole('spinbutton', { name: 'Price', exact: true }).fill('100');
  await labor.getByRole('spinbutton', { name: 'Tax rate' }).fill('0');
  await labor.getByRole('textbox', { name: 'Description' }).fill('Wheel alignment');
  const partOption = page.getByRole('button', { name: /Alignment Hardware Kit/ }).first();
  const removePart = page.getByRole('button', { name: 'Remove Alignment Hardware Kit', exact: true });
  await page.getByLabel('Add part from inventory').fill('ALIGN-KIT');
  await partOption.click();
  await removePart.click();
  await expect(removePart).toHaveCount(0);
  await partOption.click();
  const part = page.locator('.line-item-row').filter({ has: removePart });
  await part.getByRole('spinbutton', { name: 'Price', exact: true }).fill('100');
  await part.getByRole('spinbutton', { name: 'Tax rate' }).fill('0');
  await page.setViewportSize(quoteViewport);
  await next.click();
  await next.click();
  await page.locator('textarea.field-textarea').first().fill('INTERNAL SHOP NOTE');
  await next.click();
  const preview = page.locator('.preview-body');
  await expect(preview.getByText('Open your visit', { exact: true })).toBeVisible();
  await expect(preview.getByRole('link', { name: /Accept Quote|Decline Quote|Open your visit/ })).toHaveCount(0);
  await expect(preview.locator('.pf-totals')).toContainText('$200.00');
  const quoteSms = page.waitForResponse(response =>
    response.url().endsWith('/api/sms') && response.request().method() === 'POST');
  await page.getByRole('button', { name: 'Send Quote', exact: true }).click();
  const smsResponse = await quoteSms;
  expect(smsResponse.ok()).toBeTruthy();
  const message = smsResponse.request().postDataJSON().message as string;
  const link = new URL(message.slice(message.indexOf('http')));
  expect(link.pathname).toBe(`/visit/${tenant}`);
  expect(link.search).toBe('');
  expect(message.length).toBeLessThan(250);

  const portal = await browser.newContext({ baseURL: link.origin });
  const customer = await portal.newPage();
  try {
    await customer.goto(link.href);
    await expect(customer.getByText('Wheel alignment', { exact: false })).toBeVisible();
    await expect(customer.getByText(QUOTE_LABOR_NOTICE, { exact: true })).toBeVisible();
    await expect(customer.getByText('INTERNAL SHOP NOTE')).toHaveCount(0);
    const timeline = customer.getByRole('region', { name: 'Visit timeline', exact: true });
    await expect(timeline.locator('[aria-current="step"]')).toContainText('Quote & approval');
    await downloadPdf(customer, timeline.getByRole('button', { name: 'Download quote', exact: true }), /^quote-.*\.pdf$/);
    await customer.getByRole('button', { name: 'Accept Quote', exact: true }).click();
    await expect(customer.getByText('Quote accepted.', { exact: true })).toBeVisible();
    await page.waitForURL(/\/quotes\/[^/]+$/);
    const quoteId = decodeURIComponent(new URL(page.url()).pathname.split('/').at(-1)!);
    const quoteCards = await (await page.request.get('/api/workitems', { headers })).json();
    const quoteCard = quoteCards.find((item: { title: string }) => item.title.includes(`[doc=${quoteId}]`));
    expect(quoteCard?.id).toBeTruthy();
    await page.reload();
    await page.getByRole('button', { name: 'Create Invoice', exact: true }).click();
    await page.waitForURL(/\/invoices\/[^/]+$/);
    const invoicePath = new URL(page.url()).pathname;
    const invoiceId = decodeURIComponent(invoicePath.split('/').at(-1)!);
    const staffTimeline = page.locator('.timeline-card');
    await expect(staffTimeline.locator('.is-customer-entry')).toContainText(/Customer accepted quote QTE-/);
    await expect(page.locator('#invoice-labor')).toHaveCount(0);
    await expect(page.getByText(/Quoted labor estimate/)).toHaveCount(0);
    await expect(page.getByText(QUOTE_LABOR_NOTICE, { exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'Send Parts Invoice', exact: true }).click();
    const invoiceSms = page.waitForResponse(response =>
      response.url().endsWith('/api/sms') && response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Send Now', exact: true }).click();
    const invoiceSmsResponse = await invoiceSms;
    expect(invoiceSmsResponse.ok()).toBeTruthy();
    expect(invoiceSmsResponse.request().postDataJSON().message).toContain(link.href);

    const token = link.hash.slice(1);
    await expect.poll(async () => {
      const { items } = await (await page.request.get('/api/service-documents', { headers })).json();
      return items.find((row: { id: string }) => row.id === invoiceId)?.document?.stage;
    }).toBe('sent');
    await customer.getByRole('button', { name: 'Refresh', exact: true }).click();
    await expect(timeline.locator('[aria-current="step"]')).toContainText('Payment');
    await timeline.getByRole('button', { name: /^Invoice / }).click();
    await downloadPdf(customer, timeline.getByRole('button', { name: 'Download invoice', exact: true }), /^invoice-.*\.pdf$/);
    await customer.locator('.status-card').getByRole('link', { name: 'Pay $100.00', exact: true }).click();
    await expect(customer.getByRole('link', { name: 'Back to your visit' })).toBeVisible();
    await expect(customer.getByRole('button', { name: 'Checkout & Pay' })).toBeVisible();
    await customer.getByRole('link', { name: 'Back to your visit' }).click();
    await expect(customer).toHaveURL(link.href);

    const { invoice } = await (await customer.request.get('/api/customer-portal', {
      headers: { ...headers, 'x-visit-token': token }
    })).json();
    expect(invoice.id).toBe(invoiceId);
    expect(invoice.balance).toBe(100);
    expect(invoice.lines.map((line: { description: string }) => line.description)).toEqual(['Alignment Hardware Kit']);
    const invoiceCard = customer.locator('section.card').filter({ has: customer.getByRole('heading', { name: `Invoice ${invoice.number}`, exact: true }) });
    await expect(invoiceCard.getByText(/labor/i)).toHaveCount(0);
    const unrelated = randomUUID();
    await post('service-documents', { id: unrelated, document: {
      id: unrelated, documentType: 'invoice', stage: 'sent', customerId,
      customerName: 'Portal Test Customer', invoiceNumber: 'INV-UNRELATED'
    } });
    await post('invoice-response', {
      op: 'publish-snapshot', invoiceId: unrelated, invoiceNumber: 'INV-UNRELATED',
      publicToken: randomUUID(), amount: '100.00', invoiceData: { total: 100 }, paymentProvider: 'stripe'
    });
    const otherInvoice = await customer.request.get('/api/invoice-response', {
      headers, params: { invoiceId: unrelated, publicToken: token }
    });
    expect(otherInvoice.status()).toBe(404);
    const otherTenant = await customer.request.get('/api/customer-portal', {
      headers: { 'x-tenant-id': 'unrelated-workspace', 'x-visit-token': token }
    });
    expect(otherTenant.status()).toBe(404);

    const partsPayment = await post('invoice-response', {
      op: 'record-manual-payment', action: 'pay', invoiceId, invoiceNumber: invoice.number,
      customerId, customerName: 'Portal Test Customer', paymentAmount: 100
    });
    expect(partsPayment.inventoryNeedsCreated).toBe(1);
    const cards = await (await page.request.get('/api/workitems', { headers })).json();
    const job = cards.find((item: { invoiceId?: string }) => item.invoiceId === invoiceId);
    expect(job).toBeTruthy();
    expect(job.id).toBe(quoteCard.id);
    await customer.getByRole('button', { name: 'Refresh', exact: true }).click();
    await expect(timeline.locator('[aria-current="step"]')).toContainText('Awaiting scheduling');
    await expect(timeline.getByRole('button', { name: /^Scheduled\b/ })).toHaveCount(0);
    await expect(customer.getByRole('link', { name: 'Add to Google Calendar' })).toHaveCount(0);
    const appointmentStart = new Date(Date.now() + 3600000).toISOString();
    const appointmentEnd = new Date(Date.now() + 7200000).toISOString();
    await post('schedule', {
      start: appointmentStart, end: appointmentEnd,
      resource: 'bay-1', customerId, workItemId: job.id
    });
    await page.goto('/dashboard');
    await page.getByRole('button', { name: 'Send scheduled info', exact: true }).click();
    const appointmentDelivery = page.waitForResponse(response =>
      response.url().endsWith('/api/email') && response.request().method() === 'POST');
    const appointmentDialog = page.getByRole('dialog', { name: 'Send Scheduled Info' });
    await appointmentDialog.getByRole('button', { name: 'Send Info', exact: true }).click();
    const appointmentResponse = await appointmentDelivery;
    expect(appointmentResponse.ok()).toBeTruthy();
    expect(appointmentResponse.request().postDataJSON().message).toContain(link.href);
    expect(appointmentResponse.request().postDataJSON().calendarAppointment).toMatchObject({ start: appointmentStart, end: appointmentEnd });
    await expect(appointmentDialog).toBeHidden();
    await customer.getByRole('button', { name: 'Refresh', exact: true }).click();
    await expect(customer.getByRole('heading', { name: 'Appointment', exact: true })).toBeVisible();
    const calendarActions = timeline.locator('.appointment');
    await expect(calendarActions.locator('time')).toHaveAttribute('datetime', appointmentStart);
    const google = new URL((await calendarActions.getByRole('link', { name: 'Add to Google Calendar' }).getAttribute('href'))!);
    const outlook = new URL((await calendarActions.getByRole('link', { name: 'Add to Outlook' }).getAttribute('href'))!);
    const icalTime = (value: string) => value.replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
    expect(google.searchParams.get('dates')).toBe(`${icalTime(appointmentStart)}/${icalTime(appointmentEnd)}`);
    expect(outlook.searchParams.get('startdt')).toBe(appointmentStart);
    const calendarDownload = customer.waitForEvent('download');
    await calendarActions.getByRole('button', { name: 'Apple, Yahoo or other (.ics)' }).click();
    const calendarFile = await calendarDownload;
    expect(calendarFile.suggestedFilename()).toBe('appointment.ics');
    const ics = await readFile((await calendarFile.path())!, 'utf8');
    expect(ics).toContain(`DTSTART:${icalTime(appointmentStart)}\r\nDTEND:${icalTime(appointmentEnd)}\r\n`);
    expect(ics).not.toContain(link.hash.slice(1));
    await expect(customer.getByRole('heading', { name: 'Transaction history', exact: true })).toBeVisible();
    await expect(timeline.locator('[aria-current="step"]')).toContainText('Scheduled');
    await downloadPdf(customer, customer.getByRole('button', { name: 'Download receipt' }), /^receipt-.*\.pdf$/);
    const dashboardLanes = await (await page.request.get('/api/lanes', { headers })).json();
    const inProgressLane = dashboardLanes.find((lane: { stageKey: string }) => lane.stageKey === 'inprogress');
    await post('workitems', { id: job.id, laneId: inProgressLane.id, checkedInAt: new Date().toISOString(), workClockAction: 'check-in' });
    await post('workitems', { id: job.id, workClockAction: 'start' });
    await customer.getByRole('button', { name: 'Refresh', exact: true }).click();
    await expect(customer.locator('.status-card').getByText('In the shop', { exact: true })).toBeVisible();
    await expect(timeline.locator('[aria-current="step"]')).toContainText('In the shop');
    await page.goto(invoicePath);
    await expect(staffTimeline.getByText('$100.00 payment received.', { exact: true })).toHaveCount(1);
    await expect(page.locator('#invoice-labor')).toHaveCount(0);
    const { items } = await (await page.request.get('/api/service-documents', { headers })).json();
    const savedInvoice = items.find((row: { id: string }) => row.id === invoiceId);
    const premature = await page.request.post('/api/service-documents', { headers, data: {
      id: invoiceId, revision: savedInvoice.revision, document: {
        ...savedInvoice.document, lineItems: [...savedInvoice.document.lineItems, { id: 'too-soon', type: 'labor', lineTotal: 125 }],
        total: 225
      }
    } });
    expect(premature.status()).toBe(409);
    expect(await premature.text()).toContain('Mark this job complete');
    const prematureOutbound: string[] = [];
    page.on('request', request => {
      if (request.method() === 'POST' && /\/api\/(sms|email)$/.test(request.url())) prematureOutbound.push(request.url());
    });
    await page.goto('/dashboard');
    const jobCard = page.locator(`[data-work-item-id="${job.id}"]`);
    await expect(jobCard.getByRole('button', { name: 'Complete job', exact: true })).toBeVisible();
    await jobCard.getByRole('button', { name: 'Complete job', exact: true }).click();
    const mileageDialog = page.getByRole('dialog', { name: 'Vehicle mileage' });
    await mileageDialog.getByRole('button', { name: 'Skip mileage', exact: true }).click();
    const billingPrompt = page.getByRole('dialog', { name: 'Review final invoice' });
    await expect(billingPrompt).toContainText('Quoted labor estimate');
    await expect(billingPrompt).toContainText('$100.00');
    await expect(billingPrompt).toContainText('Labor has not been billed yet');
    await expect(billingPrompt.getByText('Invoice balance due')).toHaveCount(0);
    expect(prematureOutbound).toEqual([]);
    await billingPrompt.getByRole('button', { name: 'Open invoice', exact: true }).click();
    await page.waitForURL(url => url.pathname === invoicePath && url.hash === '#invoice-labor');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    const partsSection = page.getByRole('region', { name: 'Parts', exact: true });
    const laborSection = page.getByRole('region', { name: 'Final labor', exact: true });
    await expect(laborSection).toBeFocused();
    await expect(partsSection.getByRole('textbox', { name: 'Part description' })).toHaveValue('Alignment Hardware Kit');
    await expect(laborSection.getByRole('columnheader', { name: 'Part Status' })).toHaveCount(0);
    await expect(laborSection.getByRole('textbox', { name: 'Labor description' })).toHaveCount(0);

    await page.setViewportSize({ width: 390, height: 844 });
    await laborSection.getByRole('button', { name: 'Add saved labor' }).click();
    const picker = page.getByRole('dialog', { name: 'Select Labor' });
    const search = picker.getByRole('searchbox', { name: 'Search saved labor rates' });
    await search.fill('not in catalog');
    await expect(picker.getByRole('status')).toHaveText('No matching labor rates.');
    await search.fill('labor INSTALL');
    await expect(picker.getByRole('button', { name: 'Add Final inspection' })).toHaveCount(0);
    await expect(picker.getByText('Taxable (8.25%)', { exact: false })).toBeVisible();
    await expect(picker.getByRole('button', { name: 'Add Installation labor' })).toBeInViewport();
    await picker.getByRole('button', { name: 'Add Installation labor' }).click();
    const installation = laborSection.getByRole('row').filter({ has: page.getByRole('button', { name: 'Remove Installation labor' }) });
    await expect(installation.getByRole('spinbutton', { name: 'Price' })).toHaveValue('40');
    await expect(installation.getByRole('spinbutton', { name: 'Tax rate' })).toHaveValue('8.25');
    await installation.getByRole('spinbutton', { name: 'Quantity' }).fill('1.5');
    await expect(installation).toContainText('$64.95');

    await laborSection.getByRole('button', { name: 'Add saved labor' }).click();
    await picker.getByRole('button', { name: 'Add Final inspection' }).click();
    const inspection = laborSection.getByRole('row').filter({ has: page.getByRole('button', { name: 'Remove Final inspection' }) });
    await expect(inspection.getByRole('spinbutton', { name: 'Tax rate' })).toHaveValue('0');
    await expect(inspection).toContainText('$10.00');
    await laborSection.getByRole('button', { name: 'Custom labor' }).click();
    const actualLaborDescription = laborSection.getByRole('textbox', { name: 'Labor description' }).last();
    await expect(actualLaborDescription).toHaveValue('');
    await actualLaborDescription.fill('Custom fabrication');
    const manual = laborSection.getByRole('row').filter({ has: page.getByRole('button', { name: 'Remove Custom fabrication' }) });
    await expect(manual.getByRole('spinbutton', { name: 'Tax rate' })).toHaveValue('8.25');
    await manual.getByRole('spinbutton', { name: 'Tax rate' }).fill('0');
    await manual.getByRole('spinbutton', { name: 'Price' }).fill('50.05');
    await expect(partsSection.getByRole('textbox', { name: 'Labor description' })).toHaveCount(0);
    await page.setViewportSize(quoteViewport);
    const finalInvoice = page.getByRole('button', { name: 'Send Final Invoice', exact: true });
    await expect(finalInvoice).toBeDisabled();
    await page.getByRole('button', { name: 'Save Invoice', exact: true }).click();
    await expect(finalInvoice).toBeEnabled();
    await finalInvoice.click();
    const finalDialog = page.getByRole('dialog', { name: 'Send Final Invoice' });
    await expect(finalDialog).toContainText('Amount due to request: $125.00');
    const finalSms = page.waitForResponse(response => response.url().endsWith('/api/sms') && response.request().method() === 'POST');
    await finalDialog.getByRole('button', { name: 'Send Now', exact: true }).click();
    const finalSmsResponse = await finalSms;
    expect(finalSmsResponse.ok()).toBeTruthy();
    expect(finalSmsResponse.request().postDataJSON().message).toContain('$125.00');
    expect(finalSmsResponse.request().postDataJSON().message).toContain(link.href);
    await expect(finalDialog).toBeHidden();
    await customer.getByRole('button', { name: 'Refresh', exact: true }).click();
    await expect(customer.locator('.status-card').getByText('Ready for pickup', { exact: true })).toBeVisible();
    await expect(timeline.locator('[aria-current="step"]')).toContainText('Ready for pickup');
    await expect(customer.locator('.status-card').getByRole('link', { name: 'Pay $125.00', exact: true })).toBeVisible();
    const laborPayment = await post('invoice-response', { op: 'record-manual-payment', action: 'pay', invoiceId, paymentAmount: 125 });
    expect(laborPayment.jobId).toBe(partsPayment.jobId);
    expect(laborPayment.inventoryNeedsCreated).toBe(0);
    await post('workitems', { id: job.id, markPickedUp: true });
    await customer.getByRole('button', { name: 'Refresh', exact: true }).click();
    await expect(customer.locator('.status-card').getByText('Picked up', { exact: true })).toBeVisible();
    await expect(timeline.locator('.timeline-step.is-complete')).toHaveCount(7);
    await timeline.getByRole('button', { name: /^Picked up / }).click();
    await downloadPdf(customer, timeline.getByRole('button', { name: /^Receipt · \$100\.00/ }), /^receipt-.*\.pdf$/);
    await expect(customer.getByText('Paperwork is available through', { exact: false })).toBeVisible();
    await expect(customer.getByRole('link', { name: /^Pay \$/ })).toHaveCount(0);

    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    const staffViewport = page.viewportSize()!;
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/customers/${customerId}`);
    await page.getByRole('button', { name: 'Customer Portal', exact: true }).click();
    const profilePortal = page.getByRole('dialog', { name: 'Customer Portal', exact: true });
    const visit = profilePortal.getByRole('combobox', { name: 'Visit', exact: true });
    await expect(visit.locator('option')).toHaveCount(3);
    await visit.selectOption(invoiceId);
    await expect(profilePortal.getByRole('textbox', { name: 'Visit link' })).toHaveValue(link.href);
    await profilePortal.getByRole('button', { name: 'Copy link', exact: true }).click();
    await expect(profilePortal.getByRole('status')).toHaveText('Link copied.');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(link.href);
    const otherCustomer = await page.request.post('/api/customer-portal', { headers, data: {
      action: 'issue', documentId: invoiceId, expectedCustomerId: randomUUID()
    } });
    expect(otherCustomer.status()).toBe(404);
    await profilePortal.getByRole('button', { name: 'Close customer portal', exact: true }).click();

    await page.setViewportSize(staffViewport);
    await page.goto(invoicePath);
    await page.getByRole('button', { name: 'Customer Portal', exact: true }).click();
    const access = page.getByRole('dialog', { name: 'Customer Portal' });
    await expectCloseAlignment(access.getByRole('button',{name:'Close customer portal',exact:true}));
    await expect(access.getByRole('textbox', { name: 'Visit link' })).toHaveValue(link.href);
    await access.getByRole('button', { name: 'Revoke link' }).click();
    await expect(access.getByText('Link revoked.', { exact: true })).toBeVisible();
    await customer.reload();
    await expect(customer.getByRole('alert')).toContainText('unavailable');
    await access.getByRole('button', { name: 'Create new link' }).click();
    await expect(access.getByText('New link created.', { exact: true })).toBeVisible();
    const replacement = await access.getByRole('textbox', { name: 'Visit link' }).inputValue();
    expect(replacement).not.toBe(link.href);
    await customer.goto(replacement);
    await expect(customer.getByText('Paperwork is available through', { exact: false })).toBeVisible();
  } finally {
    await portal.close();
  }
});
