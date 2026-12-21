import { randomUUID } from 'node:crypto';
import { expect, test, type Page, type APIRequestContext } from '@playwright/test';
import { DEFAULT_SHOP_TIME_ZONE, shopWallTime } from '../src/app/utils/shop-time';
import { expectCloseAlignment } from './close-alignment';

async function workspace(request: APIRequestContext) {
  const email = 'release-' + randomUUID() + '@example.test';
  const password = randomUUID();
  const signup = await request.post('/api/access', {
    data: { op: 'password-signup', email, password, displayName: 'Release Test', phone: '5125550100' }
  });
  expect(signup.ok(), await signup.text()).toBeTruthy();
  const setup = await request.post('/api/access', { data: { op: 'bootstrap', locations: ['Release Test Shop'] } });
  expect(setup.ok(), await setup.text()).toBeTruthy();
  const profile = await setup.json();
  return { email, password, tenant: profile.profile.defaultLocationId as string };
}

async function signIn(page: Page, email: string, password: string) {
  await page.goto('/login');
  await page.getByRole('textbox', { name: 'Email', exact: true }).fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}

test('quote staff see missing requirements and can save and reuse exact line items', async ({ page, request, playwright, baseURL }) => {
  const admin = await workspace(request);
  const headers = { 'x-tenant-id': admin.tenant };
  const email = 'template-staff-' + randomUUID() + '@example.test';
  const password = randomUUID();
  const staff = await playwright.request.newContext({ baseURL, ignoreHTTPSErrors: true });
  try {
    const signup = await staff.post('/api/access', { data: {
      op: 'password-signup', email, password, displayName: 'Quote Template Staff', phone: '5125550100'
    } });
    expect(signup.ok(), await signup.text()).toBeTruthy();
    const invite = await request.post('/api/access', { headers, data: {
      op: 'invite-user', name: 'Quote Template Staff', email, role: 'user'
    } });
    expect(invite.ok(), await invite.text()).toBeTruthy();
    const profile = await (await staff.get('/api/access?scope=me')).json();
    expect(profile.profile.email).toBe(email);
    expect(profile.profile.roles).not.toContain('admin');
    const access = await request.post('/api/access', { headers, data: {
      op: 'update-user-access', email, areaAccess: { quotes: true, invoices: false }
    } });
    expect(access.ok(), await access.text()).toBeTruthy();

    const customer = await request.post('/api/customers', { headers, data: {
      name: 'Template Quote Customer', email: 'template-quote@example.test'
    } });
    expect(customer.ok(), await customer.text()).toBeTruthy();
    const customerId = (await customer.json()).id;
    const part = await request.post('/api/inventory', { headers, data: {
      op: 'upsertItem', name: 'Template Catalog Part', sku: 'TPL-PART', price: 100
    } });
    expect(part.ok(), await part.text()).toBeTruthy();
    const partId = (await part.json()).item.id;
    const laborRate = { id: 'template-install', name: 'Catalog Installation', price: 120, cost: 50, taxable: false, linkedPartItemId: partId };
    const settings = async (key: string, value: unknown) => {
      const result = await request.post('/api/settings', { headers, data: { op: 'set', key, value } });
      expect(result.ok(), await result.text()).toBeTruthy();
    };
    const extraRates = Array.from({ length: 4 }, (_, index) => ({
      id: 'extra-rate-' + index, name: 'Extra rate ' + index, price: 10, cost: 5, taxable: false
    }));
    await settings('business.labor.rates', [laborRate, ...extraRates]);
    for (let index = 0; index < 4; index++) {
      const extra = await request.post('/api/inventory', { headers, data: {
        op: 'upsertItem', name: 'Extra part ' + index, sku: 'EXTRA-' + index, price: 10
      } });
      expect(extra.ok(), await extra.text()).toBeTruthy();
    }

    let rejectSave = true;
    await page.route('**/api/settings', route => {
      const req = route.request();
      if (rejectSave && req.method() === 'POST' && req.postDataJSON()?.key === 'business.document.templates') {
        rejectSave = false;
        return route.fulfill({ status: 403, json: { error: 'Forbidden' } });
      }
      return route.continue();
    });
    await signIn(page, email, password);
    await expect(page).toHaveURL(/\/dashboard$/);
    await page.goto('/invoices/new?type=quote&customerId=' + customerId);
    const next = page.getByRole('button', { name: 'Continue', exact: true });
    await next.click();
    await expect(page.getByRole('heading', { name: 'Step 2: Template' })).toBeVisible();
    const requirement = page.locator('#quote-step-requirement');
    await expect(next).toBeDisabled();
    await expect(requirement).toContainText('add a part or labor line');
    await page.getByRole('checkbox', { name: /Save this manual quote as a template/ }).check();
    const name = page.getByRole('textbox', { name: 'Template name', exact: true });
    const subject = page.getByRole('textbox', { name: 'Subject', exact: true });
    const message = page.getByRole('textbox', { name: 'Message', exact: true });
    for (const field of [name, subject, message]) await expect(field).toHaveAttribute('required', '');
    await expect(requirement).toHaveText('Required to save as a template: template name.');
    await name.fill('Suspension service template');
    const defaultSubject = await subject.inputValue();
    const defaultMessage = await message.inputValue();
    await subject.clear();
    await message.clear();
    await expect(next).toBeDisabled();
    await expect(requirement).toHaveText('Required to save as a template: subject, message.');
    await subject.fill(defaultSubject);
    await message.fill(defaultMessage);
    const parts = page.getByRole('region', { name: 'Parts', exact: true });
    const labor = page.getByRole('region', { name: 'Labor', exact: true });
    const items = page.getByRole('region', { name: 'Quote Items', exact: true });
    await parts.getByRole('button', { name: 'Next parts' }).click();
    await expect(parts.getByRole('navigation', { name: 'Parts results' })).toContainText('2 / 2');
    await labor.getByRole('button', { name: 'Next labor rates' }).click();
    await expect(labor.getByRole('navigation', { name: 'Labor rates' })).toContainText('2 / 2');
    await parts.getByLabel('Add part from inventory').fill('TPL-PART');
    await parts.getByRole('button', { name: /Template Catalog Part/ }).click();
    await parts.getByRole('button', { name: 'Custom Part' }).click();
    await labor.getByRole('button', { name: 'Add Labor Line' }).click();
    const expectedLines = [
      { description: 'Template Catalog Part', unitPrice: 94.5, quantity: 3, taxRate: 5 },
      { description: 'Catalog Installation', unitPrice: 177, quantity: 1.5, taxRate: 0 },
      { description: 'Shop hardware', unitPrice: 15, quantity: 4, taxRate: 0 },
      { description: 'Additional prep time', unitPrice: 45.25, quantity: 2, taxRate: 0 }
    ];
    const rows = items.locator('.line-item-row:not(.line-item-header)');
    await expect(rows).toHaveCount(expectedLines.length);
    for (const [index, line] of expectedLines.entries()) {
      const row = rows.nth(index);
      await row.getByRole('textbox', { name: 'Description' }).fill(line.description);
      await row.getByRole('spinbutton', { name: 'Price' }).fill(String(line.unitPrice));
      await row.getByRole('spinbutton', { name: 'Quantity' }).fill(String(line.quantity));
      await row.getByRole('spinbutton', { name: 'Tax rate' }).fill(String(line.taxRate));
    }
    await next.click();
    await expect(page.locator('.status-row')).toContainText('You do not have permission to save this template.');
    await expect(name).toHaveValue('Suspension service template');
    await next.click();
    await expect(page.getByRole('heading', { name: 'Step 3: Delivery channels' })).toBeVisible();
    const recipient = page.getByRole('checkbox', { name: 'template-quote@example.test' });
    await recipient.uncheck();
    await expect(next).toBeDisabled();
    await expect(requirement).toContainText('Select at least one email address or phone number');
    const templates = await (await request.get('/api/settings?key=business.document.templates', { headers })).json();
    expect(templates.value).toHaveLength(1);
    const saved = templates.value[0];
    expect(saved).toMatchObject({ name: 'Suspension service template', documentType: 'quote', lineItems: expectedLines });
    expect(saved.lineItems[0].relatedInventoryItemId).toBe(partId);
    expect(saved.lineItems[1].linkedPartLineId).toBe(saved.lineItems[0].id);
    const changedPart = await request.post('/api/inventory', { headers, data: {
      op: 'upsertItem', id: partId, name: 'Template Catalog Part', sku: 'TPL-PART', price: 250
    } });
    expect(changedPart.ok(), await changedPart.text()).toBeTruthy();
    await settings('business.labor.rates', [{ ...laborRate, price: 300 }]);
    await settings('business.document.templates', [saved, {
      id: 'legacy-template', name: 'Legacy Catalog Defaults', documentType: 'quote',
      partItemIds: [partId], laborRateIds: [laborRate.id]
    }]);

    await page.reload();
    await next.click();
    const template = page.getByLabel('Template (optional)');
    await template.selectOption(saved.id);
    await expect(rows).toHaveCount(expectedLines.length);
    for (const [index, line] of expectedLines.entries()) {
      const row = rows.nth(index);
      await expect(row.getByRole('textbox', { name: 'Description' })).toHaveValue(line.description);
      await expect(row.getByRole('spinbutton', { name: 'Price' })).toHaveValue(String(line.unitPrice));
      await expect(row.getByRole('spinbutton', { name: 'Quantity' })).toHaveValue(String(line.quantity));
      await expect(row.getByRole('spinbutton', { name: 'Tax rate' })).toHaveValue(String(line.taxRate));
    }
    await items.getByRole('button', { name: 'Remove Template Catalog Part' }).click();
    await expect(rows).toHaveCount(2);
    await expect(rows.first().getByRole('textbox', { name: 'Description' })).toHaveValue('Shop hardware');
    await template.selectOption('legacy-template');
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0).getByRole('spinbutton', { name: 'Price' })).toHaveValue('250');
    await expect(rows.nth(1).getByRole('spinbutton', { name: 'Price' })).toHaveValue('300');
  } finally {
    await staff.dispose();
  }
});

test('a labor rate can be linked and relinked to a catalog part for quotes only', async ({ page, request }) => {
  const account = await workspace(request);
  const headers = { 'x-tenant-id': account.tenant };
  async function post(path: string, data: object) {
    const response = await request.post('/api/' + path, { headers, data });
    expect(response.ok(), await response.text()).toBeTruthy();
    return response.json();
  }
  const { item: firstPart } = await post('inventory', { op: 'upsertItem', name: 'QA Leveling Kit', sku: 'QA-LEVEL', price: 110 });
  const { item: linkedPart } = await post('inventory', { op: 'upsertItem', name: 'QA Suspension Kit', sku: 'QA-SUSP', price: 250 });
  const { id: customerId } = await post('customers', { name: 'Labor Link Customer', email: 'labor-link@example.test' });
  const invoiceId = randomUUID();
  await post('service-documents', { id: invoiceId, document: {
    id: invoiceId, documentType: 'invoice', invoiceNumber: 'INV-LABOR-QA', stage: 'draft', customerId,
    customerName: 'Labor Link Customer', total: 0, lineItems: []
  } });

  await signIn(page, account.email, account.password);
  await expect(page).toHaveURL(/\/dashboard$/);
  await page.goto('/admin-settings?section=branding');
  await page.getByRole('button', { name: 'Add Labor Rate' }).click();
  const row = page.locator('.labor-rate-row').last();
  const link = row.getByRole('checkbox', { name: 'Link to a part' });
  const search = row.getByRole('searchbox', { name: 'Search parts to link' });
  const save = page.getByRole('button', { name: 'Save Business Profile' });
  await row.getByRole('textbox', { name: 'Labor Name' }).fill('Suspension install labor');
  await row.getByRole('spinbutton', { name: 'Default Price' }).fill('89.50');
  await link.check();
  await search.fill(firstPart.sku);
  await row.getByRole('button', { name: /QA Leveling Kit/ }).click();
  await save.click();
  await expect(page.getByText('Business profile saved.')).toBeVisible();
  await page.reload();
  await expect(row).toContainText(firstPart.sku);
  await row.getByRole('button', { name: 'Edit', exact: true }).click();
  await search.fill(linkedPart.sku);
  await row.getByRole('button', { name: /QA Suspension Kit/ }).click();
  await save.click();
  await expect(page.getByText('Business profile saved.')).toBeVisible();

  await page.goto('/invoices/new?type=quote');
  await page.getByLabel('Search customers').fill('Labor Link Customer');
  await page.getByRole('button', { name: /Labor Link Customer/ }).click();
  const next = page.getByRole('button', { name: 'Continue', exact: true });
  await next.click();
  const addPart = async (sku: string) => {
    await page.getByLabel('Add part from inventory').fill(sku);
    await page.locator('.inventory-option').filter({ hasText: sku }).click();
  };
  const labor = page.locator('.line-item-row').filter({ hasText: 'Labor estimate' });
  await addPart(firstPart.sku);
  await expect(labor).toHaveCount(0);
  await addPart(linkedPart.sku);
  await expect(labor).toHaveCount(1);
  await expect(labor.getByLabel('Description')).toHaveValue('Suspension install labor');
  await expect(labor.getByLabel('Price')).toHaveValue('89.5');
  await labor.getByLabel('Price').fill('95');
  await next.click();
  const quoteDocument = async () => {
    const { items } = await (await request.get('/api/service-documents', { headers })).json();
    return items.find((item: any) => item.document?.documentType === 'quote')?.document;
  };
  await expect.poll(async () => (await quoteDocument())?.lineItems?.find((item: any) => item.type === 'labor'))
    .toMatchObject({ unitPrice: 95, linkedPartLineId: expect.any(String) });

  const quote = await quoteDocument();
  await page.goto('/invoices/' + quote.id);
  await expect(page.getByPlaceholder('Labor description')).toHaveValue('Suspension install labor');
  await page.getByRole('button', { name: 'Remove QA Suspension Kit', exact: true }).click();
  await expect(page.getByPlaceholder('Labor description')).toHaveCount(0);

  const pickLinkedPart = async () => {
    await page.getByRole('button', { name: '+ Part', exact: true }).click();
    const picker = page.getByRole('dialog', { name: 'Select Part' });
    await picker.getByLabel('Search inventory').fill(linkedPart.sku);
    await picker.getByRole('row').filter({ hasText: linkedPart.sku }).getByRole('button', { name: 'Add', exact: true }).click();
  };
  await pickLinkedPart();
  await expect(page.getByPlaceholder('Labor description')).toHaveValue('Suspension install labor');
  await page.goto('/invoices/' + invoiceId);
  await pickLinkedPart();
  await expect(page.getByRole('button', { name: 'Remove QA Suspension Kit', exact: true })).toBeVisible();
  await expect(page.getByPlaceholder('Labor description')).toHaveCount(0);
});

test('the production Jobs link opens the staff portal without simulated purchasing', async ({ page, request }) => {
  const account = await workspace(request);
  const headers = { 'x-tenant-id': account.tenant };
  async function post(path: string, data: object) {
    const response = await request.post('/api/' + path, { headers, data });
    expect(response.ok(), await response.text()).toBeTruthy();
    return response.json();
  }
  const { id: customerId } = await post('customers', {
    name: 'Job Portal Customer', phone: '+15125550189'
  });
  const invoiceId = randomUUID();
  const invoiceNumber = 'INV-PORTAL-QA';
  const invoiceData = { total: 100, lineItems: [{ id: 'qa-line', type: 'labor', description: 'Inspection',
    quantity: 1, unitPrice: 100, lineSubtotal: 100, lineTotal: 100 }] };
  await post('service-documents', { id: invoiceId, document: {
    id: invoiceId, documentType: 'invoice', invoiceNumber, stage: 'sent', customerId,
    customerName: 'Job Portal Customer', vehicle: '2023 Ford Bronco', ...invoiceData
  } });
  await post('invoice-response', { op: 'publish-snapshot', invoiceId, invoiceNumber, publicToken: randomUUID(),
    customerId, amount: '100.00', invoiceData, paymentProvider: 'stripe' });
  expect((await request.get('/api/lanes', { headers })).ok()).toBeTruthy();
  await post('invoice-response', { op: 'record-manual-payment', action: 'pay', invoiceId, invoiceNumber, customerId, paymentAmount: 100 });
  const work = await (await request.get('/api/workitems', { headers })).json();
  const job = work.find((row: { invoiceId: string }) => row.invoiceId === invoiceId);
  expect(job?.id).toBeTruthy();
  await post('settings', { op: 'set', key: 'schedule.settings', value: {
    timeZone: 'America/Chicago', openHour: 7, closeHour: 17,
    bays: [{ id: 'lift-a', name: 'Lift A' }, { id: 'lift-b', name: 'Lift B' }, { id: 'lift-c', name: 'Lift C' }]
  } });
  const start = '2099-01-15T09:00:00';
  const end = '2099-01-15T11:00:00';
  const { id: slotId } = await post('schedule', { start, end, resource: 'lift-a', customerId, workItemId: job.id });
  await post('schedule', { start, end, resource: 'lift-b', isBlocked: true, title: 'Inspection block' });
  expect((await request.get('/api/parts-requests?scope=catalog', { headers })).status()).toBe(404);
  expect((await (await request.get('/api/job-portal', { headers })).json()).workOrders).toEqual([]);
  await post('workitems', { id: job.id, checkedInAt: new Date().toISOString(), workClockAction: 'check-in' });
  const visit = await post('customer-portal', { action: 'issue', documentId: invoiceId });
  const visitHeaders = { ...headers, 'x-visit-token': visit.path.split('#')[1] };
  const photo = 'data:image/webp;base64,UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==';
  const privatePhoto = await post('job-portal', { op: 'save-job-photo', jobId: job.id, dataUrl: photo });
  expect(privatePhoto.id).toBeTruthy();
  expect((await (await request.get('/api/customer-portal', { headers: visitHeaders })).json()).photos).toEqual([]);

  await signIn(page, account.email, account.password);
  await expect(page).toHaveURL(/\/dashboard$/);
  await page.goto('/tasks');
  const popup = page.waitForEvent('popup');
  await page.getByRole('link', { name: /Open Job Portal/ }).click();
  const portal = await popup;
  await expect(portal.getByRole('heading', { name: 'Job Portal', exact: true })).toBeVisible();
  await expect(portal.getByRole('button', { name: /Sample|Approvals|Order status/ })).toHaveCount(0);
  const jobTable = portal.getByRole('table', { name: 'Jobs' });
  for (const width of [1280, 375]) {
    await portal.setViewportSize({ width, height: 844 });
    const [header, cell] = await Promise.all([
      jobTable.getByRole('columnheader', { name: 'Lift / Appointment' }).boundingBox(),
      jobTable.getByRole('cell', { name: /Lift A/ }).boundingBox()
    ]);
    expect(header!.x).toBe(cell!.x);
    expect(await portal.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  }
  await portal.getByRole('button', { name: /2023 Ford Bronco/ }).click();
  await expect(portal.getByRole('region', { name: 'Labor', exact: true })).toContainText('Inspection');
  await expect(portal.getByRole('heading', { name: 'Parts', exact: true })).toBeVisible();
  const jobPhoto = portal.getByRole('img', { name: /Job photo/ });
  await expect(jobPhoto).toBeVisible();
  await expect.poll(() => jobPhoto.evaluate((photo: HTMLImageElement) => photo.naturalWidth)).toBeGreaterThan(0);
  await portal.getByRole('button', { name: 'Request Parts', exact: true }).click();
  await portal.getByRole('textbox', { name: /Part description/ }).fill('Front brake clips');
  await portal.getByRole('button', { name: 'Send Request', exact: true }).click();
  await expect(portal.getByText('Parts request sent to an approver.')).toBeVisible();
  await page.goto('/dashboard');
  await page.getByRole('button', { name: /Parts requests awaiting approval/ }).click();
  await expect(page.getByRole('dialog', { name: 'Review parts request' })).toContainText('Front brake clips');
  await page.getByRole('button', { name: 'Approve for Ordering', exact: true }).click();
  await expect(page.getByRole('button', { name: /Parts requests awaiting approval/ })).toHaveCount(0);
  await portal.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(portal.getByText('Approved for ordering', { exact: true })).toBeVisible();
  await portal.getByRole('button', { name: 'Change Lift', exact: true }).click();
  const lift = portal.getByRole('combobox', { name: 'New lift' });
  await expect(lift.getByRole('option', { name: 'Lift B (Booked)' })).toBeDisabled();
  await lift.selectOption('lift-c');
  await portal.getByRole('button', { name: 'Save Lift', exact: true }).click();
  await expect(portal.getByText('Lift updated.')).toBeVisible();
  const calendar = await (await request.get('/api/schedule', { headers })).json();
  expect(calendar.find((row: { id: string }) => row.id === slotId)).toMatchObject({ resource: 'lift-c', start, end });

  await portal.getByRole('button', { name: 'Add Photos', exact: true }).click();
  await portal.getByLabel('Choose from library').setInputFiles('public/exodus-logo.png');
  await portal.getByRole('button', { name: 'Share & Text Link', exact: true }).click();
  await expect(portal.getByRole('alert')).toContainText('has not opted in');
  const shared = (await (await request.get('/api/customer-portal', { headers: visitHeaders })).json()).photos;
  expect(shared).toHaveLength(1);
  expect(shared[0].id).not.toBe(privatePhoto.id);
  const photoMessages = async () => {
    const thread = await (await request.get('/api/sms', { headers, params: { scope: 'customer', customerId } })).json();
    return thread.items.filter((row: { message: string }) => row.message.includes('We shared new photos'));
  };
  expect(await photoMessages()).toEqual([]);
  await post('customers', { id: customerId, smsConsentStatus: 'opted-in', smsConsentConfirmedAt: new Date().toISOString() });
  await portal.getByRole('button', { name: 'Retry Text', exact: true }).click();
  await expect(portal.getByText('Photo shared. Mock SMS logged.')).toBeVisible();
  const [text] = await photoMessages();
  expect(text).toMatchObject({ customerId, to: '+15125550189', simulated: true });
  expect(text.message).toContain('https://www.pathflow-app.com' + visit.path);

  const completedAt = new Date().toISOString();
  await post('workitems', { id: job.id, completedAt });
  await portal.getByRole('button', { name: 'Jobs', exact: true }).click();
  await portal.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(portal.getByText('Awaiting pickup', { exact: true })).toBeVisible();
  await post('workitems', { id: job.id, markPickedUp: true });
  await portal.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(portal.getByText('Picked up', { exact: true })).toBeVisible();
  await portal.getByRole('button', { name: 'All Jobs', exact: true }).click();
  const completed = jobTable.getByRole('row').filter({ hasText: '2023 Ford Bronco' });
  await expect(completed.getByText('Completed', { exact: true })).toBeVisible();
  await expect(completed.locator('ui-icon[name="circle-check"]')).toBeVisible();
  await expect(completed.locator('time')).toHaveAttribute('datetime', completedAt);
});

test('inventory bulk delete selects all search results across pages and requires confirmation', async ({ page, request }) => {
  const account = await workspace(request);
  const matching = Array.from({ length: 31 }, (_, i) => ({
    id: `bulk-${i}`, name: `QA Filter ${String(i).padStart(2, '0')}`, sku: `FLT-${i}`,
    onHand: 1, onOrder: 0
  }));
  const unrelated = { id: 'keep-me', name: 'QA Steering Rack', sku: 'RACK-1' };
  const deleted: string[] = [];
  await page.route('**/api/inventory*', route => {
    if (route.request().method() === 'POST') {
      const { id, op } = route.request().postDataJSON();
      if (op !== 'deleteItem' || !matching.some(item => item.id === id)) {
        return route.fulfill({ status: 400, json: { error: 'Unexpected inventory write' } });
      }
      deleted.push(id);
      return route.fulfill({ json: { ok: true, id } });
    }
    return route.fulfill({ json: { ok: true, items: [...matching, unrelated], needs: [] } });
  });
  await signIn(page, account.email, account.password);
  await expect(page).toHaveURL(/\/dashboard$/);
  await page.goto('/inventory?section=stock');

  const search = page.getByRole('searchbox', { name: 'Search Parts' });
  await search.fill('QA Filter');
  const bulkDelete = page.getByRole('button', { name: /Delete selected/ });
  await page.getByRole('checkbox', { name: 'Select QA Filter 00 (FLT-0)', exact: true }).check();
  await expect(bulkDelete).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Close part details' })).toHaveCount(0);
  await page.getByRole('checkbox', { name: 'Select QA Filter 01 (FLT-1)', exact: true }).check();
  await expect(bulkDelete).toHaveText('Delete selected (2)');
  await page.getByRole('checkbox', { name: 'Select all 31 results' }).check();
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await expect(page.getByRole('checkbox', { name: 'Select QA Filter 30 (FLT-30)', exact: true })).toBeChecked();
  await expect(bulkDelete).toHaveText('Delete selected (31)');

  const cancel = page.waitForEvent('dialog').then(async dialog => {
    const message = dialog.message();
    await dialog.dismiss();
    expect(message).toContain('all 31 parts matching "QA Filter"');
  });
  await Promise.all([cancel, bulkDelete.click()]);
  expect(deleted).toEqual([]);

  const accept = page.waitForEvent('dialog').then(dialog => dialog.accept());
  await Promise.all([accept, bulkDelete.click()]);
  await expect(page.getByText('Deleted 31 parts.', { exact: true })).toBeVisible();
  expect([...deleted].sort()).toEqual(matching.map(item => item.id).sort());
  await expect(bulkDelete).toHaveCount(0);
  await search.fill('');
  await expect(page.getByText('QA Steering Rack', { exact: true })).toBeVisible();
});

test('close icons stay aligned in customer forms, search, inventory, suppliers and feedback with long titles', async ({page,request},testInfo) => {
  test.setTimeout(60000);
  const account=await workspace(request);
  const partName='Suspension part '+ 'A'.repeat(120);
  await page.route('**/api/settings?*',route=>new URL(route.request().url()).searchParams.get('key')?.endsWith('dashboard.onboarding.v1.completed')
    ? route.fulfill({json:{value:true}}) : route.continue());
  await page.route('**/api/inventory*',route=>route.fulfill({json:{ok:true,items:[{id:'close-alignment-part',name:partName,sku:'ALIGN-1'}],needs:[]}}));
  await page.route('**/api/vendors*',route=>route.fulfill({json:{vendors:[]}}));
  await signIn(page,account.email,account.password);await expect(page).toHaveURL(/\/dashboard$/);
  await page.getByRole('textbox',{name:'Global search',exact:true}).fill('close alignment');
  await expectCloseAlignment(page.getByRole('button',{name:'Close search',exact:true}));
  await page.getByRole('button',{name:'Close search',exact:true}).click();
  for(const width of [1440,390]) {
    await page.setViewportSize({width,height:800});
    await page.goto('/dashboard');await page.getByRole('button',{name:'Add to Invoices',exact:true}).click();
    await expectCloseAlignment(page.getByRole('button',{name:'Close customer search',exact:true}));
    await page.getByRole('button',{name:'Add New Customer',exact:true}).click();
    const customerClose=page.getByRole('button',{name:'Close customer form',exact:true});
    await expectCloseAlignment(customerClose);await customerClose.click();
    if(await page.getByRole('button',{name:'Close customer search',exact:true}).isVisible()) await page.getByRole('button',{name:'Close customer search',exact:true}).click();
    await page.getByRole('button',{name:'Feedback',exact:true}).click();
    const feedbackClose=page.getByRole('button',{name:'Close feedback panel',exact:true});
    await expectCloseAlignment(feedbackClose);await feedbackClose.click();
    await page.goto('/inventory');await page.locator('.inventory-table tbody tr').filter({hasText:'ALIGN-1'}).click();
    const partClose=page.getByRole('button',{name:'Close part details',exact:true});
    await expectCloseAlignment(partClose);
    await page.locator('.inventory-modal').screenshot({path:testInfo.outputPath('long-part-header-'+width+'.png')});
    await page.getByPlaceholder('Search or add supplier',{exact:true}).fill('Close Alignment Supplier');
    await page.getByRole('button',{name:/No results. Add supplier/}).click();
    const supplierClose=page.getByRole('button',{name:'Close supplier details',exact:true});
    await expectCloseAlignment(supplierClose);await supplierClose.click();await partClose.click();
  }
});

test('optional mileage follows check-in and completion, persists per vehicle and preserves earlier visits', async ({ page, request }, testInfo) => {
  test.setTimeout(90000);
  await page.setViewportSize({width:3000,height:1000});
  await page.route('**/api/settings?*',route=>new URL(route.request().url()).searchParams.get('key')?.endsWith('dashboard.onboarding.v1.completed')
    ? route.fulfill({json:{value:true}}) : route.continue());
  const account = await workspace(request), headers = {'x-tenant-id':account.tenant};
  async function post(path: string, data: object) {
    const response = await request.post('/api/'+path,{headers,data});
    expect(response.ok(),await response.text()).toBeTruthy(); return response.json();
  }
  const vehicles = [
    {id:'mileage-ford',vehicleYear:'2024',vehicleMake:'Ford',vehicleModel:'Raptor'},
    {id:'mileage-jeep',vehicleYear:'2022',vehicleMake:'Jeep',vehicleModel:'Wrangler'}
  ];
  const {id:customerId} = await post('customers',{name:'Mileage Customer',phone:'+15125550152',vehicles,primaryVehicleId:vehicles[0].id});
  await post('settings',{key:'schedule.settings',value:{openHour:0,closeHour:24,timeZone:'America/Chicago',showWeekends:true,holidays:[],bays:[{id:'bay-1',name:'Lift 1'}]}});
  const lanes = await (await request.get('/api/lanes',{headers})).json();
  const scheduledId = lanes.find((lane:any)=>lane.stageKey==='scheduled').id;
  const jobs:any[] = [];
  const list = async () => (await (await request.get('/api/workitems',{headers})).json());
  for (let index=0;index<3;index++) {
    const id=randomUUID(), vehicle=vehicles[index===2?1:0], number='INV-MILEAGE-'+index;
    const invoiceData={subtotal:100,taxTotal:0,total:100,lineItems:[{id:'labor',type:'labor',description:'Inspection',quantity:1,unitPrice:100,taxRate:0,lineSubtotal:100,taxAmount:0,lineTotal:100}]};
    await post('service-documents',{id,document:{id,documentType:'invoice',invoiceNumber:number,stage:'sent',customerId,customerName:'Mileage Customer',vehicleId:vehicle.id,vehicle:`${vehicle.vehicleYear} ${vehicle.vehicleMake} ${vehicle.vehicleModel}`,...invoiceData,paidAmount:0,timeline:[]}});
    await post('invoice-response',{op:'publish-snapshot',invoiceId:id,invoiceNumber:number,publicToken:randomUUID(),customerName:'Mileage Customer',amount:'100.00',invoiceData,paymentProvider:'stripe'});
    await post('invoice-response',{op:'record-manual-payment',action:'pay',invoiceId:id,invoiceNumber:number,customerId,customerName:'Mileage Customer',paymentAmount:100});
    const job=(await list()).find((item:any)=>item.invoiceId===id);expect(job?.jobId).toBeTruthy();
    await post('workitems',{id:job.id,vehicleId:vehicle.id,laneId:scheduledId});
    await post('schedule',{customerId,workItemId:job.id,vehicleId:vehicle.id,resource:'bay-1',start:new Date(Date.now()+(index+1)*86400000).toISOString(),end:new Date(Date.now()+(index+1)*86400000+3600000).toISOString()});
    jobs.push(job);
  }
  await signIn(page,account.email,account.password);await expect(page).toHaveURL(/\/dashboard$/);
  await expect(page.getByRole('button',{name:'Add to Scheduled',exact:true})).toBeVisible();
  if(await page.getByRole('button',{name:'Skip',exact:true}).isVisible()) await page.getByRole('button',{name:'Skip',exact:true}).click();
  const modal=page.getByRole('dialog',{name:'Vehicle mileage',exact:true});
  const card=(index:number)=>page.locator(`[data-work-item-id="${jobs[index].id}"]`);
  async function drop(index:number,targetName:string) {
    const target=page.locator('.lane').filter({has:page.getByRole('button',{name:'Add to '+targetName,exact:true})}).locator('.cards');
    const handle=card(index).locator('.card-drag-handle');
    await expect(handle).toBeVisible();await expect(target).toBeVisible();
    type Box={x:number;y:number;width:number;height:number};
    const bounds:{from:Box|null;to:Box|null}={from:null,to:null};
    await expect.poll(async()=>{bounds.from=await handle.boundingBox();bounds.to=await target.boundingBox();return !!(bounds.from&&bounds.to);}).toBe(true);
    const from=bounds.from!,to=bounds.to!;
    const x=from!.x+from!.width/2,y=from!.y+from!.height/2;
    await page.mouse.move(x,y);await page.mouse.down();await page.mouse.move(x+10,y+3,{steps:3});
    await page.mouse.move(to!.x+to!.width/2,to!.y+60,{steps:25});await expect(target).toHaveClass(/cdk-drop-list-dragging/);await page.mouse.up();
  }
  await card(0).getByRole('button',{name:'Check-in',exact:true}).click();
  await expect(modal).toBeVisible();await modal.getByRole('button',{name:'Cancel mileage entry',exact:true}).click();
  expect((await list()).find((j:any)=>j.id===jobs[0].id).checkedInAt).toBeFalsy();
  await card(0).getByRole('button',{name:'Check-in',exact:true}).click();
  await modal.getByLabel('Mileage in (optional)',{exact:true}).fill('45200');
  await expectCloseAlignment(modal.getByRole('button',{name:'Cancel mileage entry',exact:true}));
  await modal.screenshot({path:testInfo.outputPath('mileage-in.png')});
  for (const theme of ['light','dark']) {
    await page.setViewportSize({width:390,height:720});
    await page.evaluate(theme=>{
      document.documentElement.setAttribute('data-theme',theme);document.documentElement.setAttribute('data-bs-theme',theme);
      document.documentElement.style.colorScheme=theme;
    },theme);
    expect(await modal.evaluate(element=>element.scrollWidth<=element.clientWidth)).toBeTruthy();
    await expectCloseAlignment(modal.getByRole('button',{name:'Cancel mileage entry',exact:true}));
    await modal.screenshot({path:testInfo.outputPath('mileage-mobile-'+theme+'.png')});
  }
  await page.setViewportSize({width:3000,height:1000});
  await page.evaluate(()=>{document.documentElement.setAttribute('data-theme','light');document.documentElement.setAttribute('data-bs-theme','light');document.documentElement.style.colorScheme='light';});
  await modal.getByRole('button',{name:'Check in vehicle',exact:true}).click();
  await expect.poll(async()=>(await list()).find((j:any)=>j.id===jobs[0].id).mileageIn).toBe(45200);
  await drop(0,'Completed');await expect(modal).toBeVisible();
  await modal.getByLabel('Mileage out (optional)',{exact:true}).fill('45199');
  await modal.getByRole('button',{name:'Complete job',exact:true}).click();await expect(modal.getByRole('alert')).toContainText('less than');
  expect((await list()).find((j:any)=>j.id===jobs[0].id).completedAt).toBeFalsy();
  const rejected=await request.post('/api/workitems',{headers,data:{id:jobs[0].id,completedAt:new Date().toISOString(),mileageOut:45199}});
  expect(rejected.status()).toBe(400);
  await modal.getByLabel('Mileage out (optional)',{exact:true}).fill('45205');await modal.getByRole('button',{name:'Complete job',exact:true}).click();
  await expect.poll(async()=>(await list()).find((j:any)=>j.id===jobs[0].id).mileageOut).toBe(45205);
  await drop(1,'In-Progress');await expect(modal).toBeVisible();
  await modal.getByLabel('Mileage in (optional)',{exact:true}).fill('45220');await modal.getByRole('button',{name:'Check in vehicle',exact:true}).click();
  await expect.poll(async()=>(await list()).find((j:any)=>j.id===jobs[1].id).mileageIn).toBe(45220);
  await drop(1,'Completed');await modal.getByRole('button',{name:'Skip mileage',exact:true}).click();
  await expect.poll(async()=>!!(await list()).find((j:any)=>j.id===jobs[1].id).completedAt).toBe(true);
  expect((await list()).find((j:any)=>j.id===jobs[1].id).mileageOut).toBeNull();
  await card(2).getByRole('button',{name:'Check-in',exact:true}).click();await modal.getByRole('button',{name:'Check in vehicle',exact:true}).click();
  await expect.poll(async()=>!!(await list()).find((j:any)=>j.id===jobs[2].id).checkedInAt).toBe(true);
  await drop(2,'Completed');await modal.getByRole('button',{name:'Skip mileage',exact:true}).click();
  await expect.poll(async()=>!!(await list()).find((j:any)=>j.id===jobs[2].id).completedAt).toBe(true);
  expect((await list()).find((j:any)=>j.id===jobs[2].id).mileageIn).toBeNull();
  await post('customers',{id:customerId,name:'Mileage Customer',vehicles:vehicles.map(vehicle=>({...vehicle,vehicleTrim:'Updated profile'}))});
  expect((await list()).find((j:any)=>j.id===jobs[0].id).mileageOut).toBe(45205);
  await page.goto('/customers/'+customerId);
  const history=page.getByRole('region',{name:'Vehicle mileage history',exact:true});
  await expect(history.locator('tbody tr')).toHaveCount(2);await expect(history).toContainText('45,200');await expect(history).toContainText('45,205');await expect(history).toContainText('45,220');
  await page.getByRole('tab',{name:/2022 Jeep Wrangler/}).click();await expect(history).toContainText('No mileage recorded');
  await page.getByRole('tab',{name:/2024 Ford Raptor/}).click();await expect(history.locator('tbody tr')).toHaveCount(2);
  await page.reload();await expect(history.locator('tbody tr')).toHaveCount(2);
  await page.route('**/api/workitems?customerId=*',route=>route.fulfill({status:503,json:{error:'Temporarily unavailable'}}));
  await page.reload();await expect(history.getByRole('alert')).toContainText('could not be loaded');
  await page.unroute('**/api/workitems?customerId=*');
  await history.getByRole('button',{name:'Retry mileage history',exact:true}).click();await expect(history.locator('tbody tr')).toHaveCount(2);
  const filtered=await (await request.get('/api/workitems?customerId=not-this-customer',{headers})).json();expect(filtered).toEqual([]);
});

async function notificationFixture(request: APIRequestContext) {
  const account = await workspace(request);
  const headers = { 'x-tenant-id': account.tenant };
  const customerResponse = await request.post('/api/customers', { headers, data: {
    name: 'Notification Customer', email: 'notification@example.invalid', phone: '+15125550150'
  } });
  expect(customerResponse.ok(), await customerResponse.text()).toBeTruthy();
  const customerId = (await customerResponse.json()).id;
  const ids = [randomUUID(), randomUUID(), randomUUID()];
  for (let index = 0; index < ids.length; index++) {
    const id = ids[index];
    const response = await request.post('/api/service-documents', { headers, data: { id, document: {
      id, documentType: index === 2 ? 'quote' : 'invoice', stage: index === 2 ? 'sent' : 'accepted',
      invoiceNumber: 'READ-' + index, customerId, customerName: 'Notification Customer',
      subtotal: 100, taxTotal: 0, total: 100, paidAmount: index === 2 ? 0 : 100,
      lineItems: [{ id: 'labor', type: 'labor', description: 'Installation', quantity: 1,
        unitPrice: 100, taxRate: 0, lineSubtotal: 100, taxAmount: 0, lineTotal: 100 }], timeline: []
    } } });
    expect(response.ok(), await response.text()).toBeTruthy();
  }
  async function notify(index: number, title: string) {
    const type = index === 2 ? 'quote' : 'invoice';
    const response = await request.post('/api/notifications', { headers, data: {
      op: 'createMention', targetEmail: account.email, title, message: title,
      entityType: type, entityId: ids[index], route: `/${type === 'quote' ? 'quotes' : 'invoices'}/${ids[index]}`,
      metadata: { [`${type}Id`]: ids[index], customerId }
    } });
    expect(response.ok(), await response.text()).toBeTruthy();
    return (await response.json()).item.id;
  }
  async function unread() {
    const response = await request.get('/api/notifications?scope=all&limit=100', { headers });
    expect(response.ok()).toBeTruthy();
    return (await response.json()).items.filter((item: any) => !item.read).map((item: any) => item.id).sort();
  }
  return { ...account, customerId, ids, notify, unread };
}

test('reading exact invoices and quotes persists notifications and synchronizes another tab without clearing another visit', async ({ page, request }) => {
  const fixture = await notificationFixture(request);
  await signIn(page, fixture.email, fixture.password);
  await expect(page).toHaveURL(/\/dashboard$/);
  await page.goto('/customers');
  const first = await fixture.notify(0, 'First invoice paid');
  const second = await fixture.notify(1, 'Second invoice paid');
  const quote = await fixture.notify(2, 'Quote accepted');
  await page.reload();
  const bell = page.locator('#notifications-trigger');
  await expect(bell).toHaveAttribute('aria-label', 'Open notifications (3 unread)');
  await bell.click();
  await expect(page.locator('.notification-item.unread')).toHaveCount(3);
  expect(await fixture.unread()).toEqual([first, second, quote].sort());
  await expect(bell).toHaveAttribute('aria-label', 'Open notifications (3 unread)');
  await expectCloseAlignment(page.getByRole('button', { name: 'Close notifications', exact: true }));
  await page.getByRole('button', { name: 'Close notifications', exact: true }).click();
  await page.goto('/customers/' + fixture.customerId);
  await expect(page.getByRole('heading', { name: 'Customer Profile', exact: true })).toBeVisible();
  expect(await fixture.unread()).toEqual([first, second, quote].sort());

  const otherTab = await page.context().newPage();
  try {
    await otherTab.goto('/customers');
    await expect(otherTab.locator('#notifications-trigger')).toHaveAttribute('aria-label', 'Open notifications (3 unread)');
    await page.goto('/invoices/' + fixture.ids[0]);
    await expect(page.locator('.stage-field select')).toHaveValue('accepted');
    await expect.poll(fixture.unread).toEqual([second, quote].sort());
    await expect(otherTab.locator('#notifications-trigger')).toHaveAttribute('aria-label', 'Open notifications (2 unread)');
    await page.reload();
    expect(await fixture.unread()).toEqual([second, quote].sort());
    await bell.click();
    await page.locator('.notification-item').filter({ hasText: 'Second invoice paid' }).click();
    await expect(page).toHaveURL(new RegExp('/invoices/' + fixture.ids[1] + '$'));
    await expect.poll(fixture.unread).toEqual([quote]);
    await page.goto('/quotes/' + fixture.ids[2]);
    await expect(page.locator('.stage-field select')).toHaveValue('sent');
    await expect.poll(fixture.unread).toEqual([]);
    await page.goto('/customers');
    const later = await fixture.notify(0, 'New final invoice payment');
    await page.reload();
    await expect(bell).toHaveAttribute('aria-label', 'Open notifications (1 unread)');
    expect(await fixture.unread()).toEqual([later]);
    await page.goto('/invoices/' + fixture.ids[0]);
    await expect.poll(fixture.unread).toEqual([]);
  } finally { await otherTab.close(); }
});

test('failed or missing document reads leave notifications unread and keep the invoice usable', async ({ page, request }) => {
  const fixture = await notificationFixture(request);
  const first = await fixture.notify(0, 'Invoice still unread');
  await signIn(page, fixture.email, fixture.password);
  await expect(page).toHaveURL(/\/dashboard$/);
  await page.goto('/invoices/missing-notification-document');
  await expect(page.getByText('Invoice not found.', { exact: true })).toBeVisible();
  expect(await fixture.unread()).toEqual([first]);
  await page.route('**/api/notifications', route => route.request().method() === 'POST'
    && route.request().postDataJSON()?.op === 'markRelatedRead'
    ? route.fulfill({ status: 503, json: { error: 'Temporary failure' } }) : route.continue());
  await page.goto('/invoices/' + fixture.ids[0]);
  await expect(page.locator('.stage-field select')).toHaveValue('accepted');
  await expect(page.locator('#notifications-trigger')).toHaveAttribute('aria-label', 'Open notifications (1 unread)');
  expect(await fixture.unread()).toEqual([first]);
  await page.unroute('**/api/notifications');
  await page.reload();
  await expect.poll(fixture.unread).toEqual([]);
});

test('the production build signs in using a secure cookie and survives reload and protected navigation', async ({ page, request }) => {
  const account = await workspace(request);
  await signIn(page, account.email, account.password);
  await expect(page).toHaveURL(/\/dashboard$/);
  const cookie = (await page.context().cookies()).find(item => item.name === 'pf_session');
  expect(cookie).toMatchObject({ secure: true, httpOnly: true, sameSite: 'Lax' });
  expect(await page.evaluate(() => localStorage.getItem('pathflow.dev.auth.user'))).toBeNull();
  await page.reload();
  await expect(page).toHaveURL(/\/dashboard$/);
  await page.getByRole('link', { name: 'Customers', exact: true }).click();
  await expect(page).toHaveURL(/\/customers$/);

  const denied = await page.request.get('/api/customers', { headers: { 'x-tenant-id': 'other-release-tenant' } });
  expect(denied.status()).toBe(403);
  const allowed = await page.request.get('/api/customers', { headers: { 'x-tenant-id': account.tenant } });
  expect(allowed.ok()).toBeTruthy();
});

test('initial anonymous bootstrap cannot erase a login cookie when its delayed response arrives', async ({ page, request }) => {
  const account = await workspace(request);
  let release!: () => void;
  let blocked!: () => void;
  const started = new Promise<void>(resolve => blocked = resolve);
  const pending = new Promise<void>(resolve => release = resolve);
  let delayed = false;
  await page.route('**/api/access?scope=me', async route => {
    if (delayed) return route.continue();
    delayed = true;
    const response = await route.fetch();
    blocked();
    await pending;
    await route.fulfill({ response });
  });
  await page.goto('/login');
  await started;
  const login = await page.request.post('/api/access', {
    data: { op: 'password-login', email: account.email, password: account.password }
  });
  expect(login.ok()).toBeTruthy();
  release();
  await page.reload();
  await page.goto('/dashboard');
  await expect(page).toHaveURL(/\/dashboard$/);
});

test('hosted workspaces have complimentary access and billing does not request a card', async ({ page, request }) => {
  const account = await workspace(request);
  await signIn(page, account.email, account.password);
  await expect(page).toHaveURL(/\/dashboard$/);
  await page.goto('/billing');
  await expect(page.getByRole('status')).toContainText('without a subscription charge');
  await expect(page.getByLabel('Card number', { exact: true })).toHaveCount(0);
});

test('temporary profile failure leaves a session cookie recoverable and shows a retry action', async ({ page, request }) => {
  const account = await workspace(request);
  await signIn(page, account.email, account.password);
  await expect(page).toHaveURL(/\/dashboard$/);
  const before = (await page.context().cookies()).find(item => item.name === 'pf_session')!.value;
  await page.route('**/api/access?scope=me', route => route.fulfill({ status: 503, json: { ok: false } }));
  await page.reload();
  await expect(page).toHaveURL(/\/login\?/);
  await expect(page.getByRole('alert')).toContainText('check your sign-in');
  expect((await page.context().cookies()).find(item => item.name === 'pf_session')!.value).toBe(before);
  await page.unroute('**/api/access?scope=me');
  await page.getByRole('button', { name: 'Try again', exact: true }).click();
  await expect(page).toHaveURL(/\/dashboard$/);
});

test('password success without session confirmation stays on login with an actionable error', async ({ page, request }) => {
  const account = await workspace(request);
  await page.route('**/api/access?scope=me', route => route.fulfill({
    json: { ok: false, principal: null, profile: null, roles: [] }
  }));
  await signIn(page, account.email, account.password);
  await expect(page.getByText('Unable to confirm your sign-in. Please try again.', { exact: false })).toBeVisible();
  await expect(page).toHaveURL(/\/login$/);
});

test('production ignores browser-seeded admin data and rejects external post-login redirects', async ({ page, request }) => {
  const account = await workspace(request);
  await page.addInitScript(() => localStorage.setItem('pathflow.dev.auth.user', JSON.stringify({
    role: 'admin', email: 'forged@example.test', isSuperAdmin: true
  })));
  await page.goto('/dashboard');
  await expect(page).toHaveURL(/\/login\?/);
  await page.goto('/login?redirect=' + encodeURIComponent('//external.example/'));
  await page.getByRole('textbox', { name: 'Email', exact: true }).fill(account.email);
  await page.getByLabel('Password', { exact: true }).fill(account.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL(/\/dashboard$/);
});

test('a protected API 401 rechecks the session and avoids an injection error', async ({ page, request }) => {
  const account = await workspace(request);
  await signIn(page, account.email, account.password);
  await expect(page).toHaveURL(/\/dashboard$/);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  let rejected = false;
  await page.route('**/api/customers', route => {
    rejected = true;
    return route.fulfill({ status: 401, json: { error: 'Expired' } });
  });
  await page.route('**/api/access?scope=me', route => rejected
    ? route.fulfill({ json: { ok: false, principal: null } }) : route.continue());
  await page.goto('/customers');
  await expect(page).toHaveURL(/\/login\?redirect=/);
  expect(rejected).toBeTruthy();
  expect(errors.filter(message => /NG0203|inject\(\)/.test(message))).toEqual([]);
});

test('the password reset view validates matching passwords and sends the single-use token', async ({ page }) => {
  const token = 'a'.repeat(64);
  await page.route('**/api/access', async route => {
    const body = route.request().postDataJSON();
    if (body?.op === 'reset-password') {
      expect(body.token).toBe(token);
      expect(body.password).toBe('NewReleasePassword-123');
      return route.fulfill({ json: { ok: true } });
    }
    return route.continue();
  });
  await page.goto('/login#reset_' + token);
  await page.getByLabel('New password', { exact: true }).fill('NewReleasePassword-123');
  await page.getByLabel('Confirm new password', { exact: true }).fill('DifferentPassword-123');
  await page.getByRole('button', { name: 'Save password', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('same password');
  await page.getByLabel('Confirm new password', { exact: true }).fill('NewReleasePassword-123');
  await page.getByRole('button', { name: 'Save password', exact: true }).click();
  await expect(page.getByText('Password saved. Sign in with your new password.', { exact: true })).toBeVisible();
  await expect(page).toHaveURL(/\/login$/);
});

test('Technician signs in to the Job Portal only, including on staff deep links', async ({ page, request, browser, baseURL }) => {
  const admin = await workspace(request);
  const email = 'technician-' + randomUUID() + '@example.test';
  const password = randomUUID();
  const headers = { 'x-tenant-id': admin.tenant };
  const tech = await browser.newContext({ baseURL, ignoreHTTPSErrors: true });
  try {
    const signup = await tech.request.post('/api/access', { data: {
      op: 'password-signup', email, password, displayName: 'Portal Staff', phone: '5125550100'
    } });
    expect(signup.ok(), await signup.text()).toBeTruthy();
    await tech.request.post('/api/access', { data: { op: 'logout' } });
    await signIn(page, admin.email, admin.password);
    await expect(page).toHaveURL(/\/dashboard$/);
    await page.goto('/admin-settings?section=users');
    await page.getByRole('textbox', { name: 'Name', exact: true }).fill('Portal Staff');
    await page.getByRole('textbox', { name: 'Email', exact: true }).fill(email);
    await page.getByRole('combobox', { name: 'Role', exact: true }).selectOption({ label: 'Technician' });
    await page.getByRole('button', { name: 'Add User', exact: true }).click();
    const row = page.getByRole('article', { name: 'Portal Staff' });
    await expect(row.getByText('Technician', { exact: true })).toBeVisible();
    await row.getByRole('button', { name: 'Edit access' }).click();
    const editor = row.getByRole('form', { name: 'Edit user access' });
    await expect(editor.getByRole('combobox', { name: 'Access level' })).toHaveValue('technician');
    await expect(editor.getByRole('checkbox')).toHaveCount(0);

    const portal = await tech.newPage();
    const destination = '/job-portal?shop=' + encodeURIComponent(admin.tenant);
    const staffRequests: string[] = [];
    portal.on('request', req => {
      const path = new URL(req.url()).pathname;
      if (/^\/api\/(customers|service-documents|workitems|inventory|settings|reports|notifications)$/.test(path)) staffRequests.push(path);
    });
    await signIn(portal, email, password);
    await expect(portal).toHaveURL(destination);
    await expect(portal.getByRole('heading', { name: 'Job Portal', exact: true })).toBeVisible();
    await expect(portal.getByRole('button', { name: 'Jobs', exact: true })).toBeVisible();
    await expect(portal.getByRole('link', { name: 'Dashboard' })).toHaveCount(0);
    await portal.getByRole('button', { name: 'My Requests' }).click();
    await expect(portal.getByText('No parts requests yet.')).toBeVisible();
    for (const path of ['/dashboard', '/customers', '/invoices', '/reports', '/admin-settings?section=users',
      '/website-store/orders', '/billing', '/register', '/exodus-editor-preview', '/signup', '/', '/job-portal?shop=other-shop']) {
      await portal.goto(path);
      await expect(portal).toHaveURL(destination);
    }
    expect(staffRequests).toEqual([]);
    const allowed = await tech.request.get('/api/job-portal', { headers });
    expect(allowed.status()).toBe(200);
    expect((await allowed.json()).role).toBe('tech');
    for (const path of ['customers', 'inventory', 'workitems', 'service-documents', 'reports', 'settings', 'access?scope=users']) {
      expect((await tech.request.get('/api/' + path, { headers })).status(), path).toBe(403);
    }
    expect((await tech.request.get('/api/job-portal', { headers: { 'x-tenant-id': 'other-shop' } })).status()).toBe(403);
    await portal.getByRole('button', { name: 'Sign Out' }).click();
    await expect(portal).toHaveURL(/\/login$/);
    expect((await tech.request.get('/api/job-portal', { headers })).status()).toBe(401);
    await portal.goto('/reports');
    await expect(portal).toHaveURL(/\/login\?redirect=/);
    await portal.getByRole('textbox', { name: 'Email', exact: true }).fill(email);
    await portal.getByLabel('Password', { exact: true }).fill(password);
    await portal.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(portal).toHaveURL(destination);
    await expect(portal.getByRole('button', { name: 'Jobs', exact: true })).toBeVisible();
    expect(staffRequests).toEqual([]);

    await editor.getByRole('combobox', { name: 'Access level' }).selectOption('user');
    await editor.getByRole('button', { name: 'Save access' }).click();
    await expect(row.getByText('User', { exact: true })).toBeVisible();
    expect((await tech.request.get('/api/job-portal', { headers })).status()).toBe(401);
    await row.getByRole('button', { name: 'Edit access' }).click();
    await editor.getByRole('combobox', { name: 'Access level' }).selectOption('technician');
    await expect(editor.getByRole('checkbox')).toHaveCount(0);
    await editor.getByRole('button', { name: 'Save access' }).click();
    await expect(row.getByText('Technician', { exact: true })).toBeVisible();
    await signIn(portal, email, password);
    await expect(portal).toHaveURL(destination);
    await expect(portal.getByRole('button', { name: 'Jobs', exact: true })).toBeVisible();
  } finally {
    await tech.close();
  }
});

test('Admin User Access edits and confirms account changes without leaving the tab', async ({ page, request, playwright, baseURL }) => {
  const admin = await workspace(request);
  const headers = { 'x-tenant-id': admin.tenant };
  const email = 'access-' + randomUUID() + '@example.test';
  const password = randomUUID();
  const staff = await playwright.request.newContext({ baseURL, ignoreHTTPSErrors: true });
  try {
    const signup = await staff.post('/api/access', { data: {
      op: 'password-signup', email, password, displayName: 'Access Test Staff', phone: '5125550100'
    } });
    expect(signup.ok(), await signup.text()).toBeTruthy();
    const invite = await request.post('/api/access', { headers, data: {
      op: 'invite-user', name: 'Access Test Staff', email, role: 'user'
    } });
    expect(invite.ok(), await invite.text()).toBeTruthy();
    expect((await (await staff.get('/api/access?scope=me')).json()).profile.email).toBe(email);
    await signIn(page, admin.email, admin.password);
    await expect(page).toHaveURL(/\/dashboard$/);
    await page.goto('/admin-settings');
    await page.getByRole('button', { name: /^User Access/ }).click();
    await expect(page).toHaveURL(/\/admin-settings\?section=users$/);
    const row = page.getByRole('article', { name: 'Access Test Staff' });
    await expect(row.getByText('active', { exact: true })).toBeVisible();
    await row.getByRole('button', { name: 'Edit access' }).click();
    const editor = row.getByRole('form', { name: 'Edit user access' });
    await editor.getByRole('combobox', { name: 'Access level' }).selectOption('admin');
    await expect(editor.getByRole('checkbox', { name: 'Reports' })).toHaveCount(0);
    await editor.getByRole('button', { name: 'Save access' }).click();
    await expect(row.getByText('Admin', { exact: true })).toBeVisible();

    await page.setViewportSize({ width: 390, height: 844 });
    await row.getByRole('button', { name: 'Edit access' }).click();
    await editor.getByRole('combobox', { name: 'Access level' }).selectOption('user');
    await editor.getByRole('checkbox', { name: 'Reports' }).uncheck();
    await editor.getByRole('checkbox', { name: 'Also allow Job Portal access' }).check();
    expect(await editor.evaluate(el => el.scrollWidth <= el.clientWidth)).toBeTruthy();
    await editor.getByRole('button', { name: 'Save access' }).click();
    await expect(row.getByText('Job Portal access', { exact: true })).toBeVisible();
    let pageLoads = 0;
    page.on('request', request => {
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) pageLoads++;
    });
    const deactivate = row.getByRole('button', { name: 'Deactivate', exact: true });
    const deactivateDialog = page.getByRole('dialog', { name: 'Deactivate user' });
    await deactivate.click();
    await expect(deactivateDialog).toContainText(email);
    await expect(deactivateDialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await deactivateDialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(deactivateDialog).not.toBeVisible();
    await expect(row.getByText('active', { exact: true })).toBeVisible();
    await deactivate.click();
    await deactivateDialog.getByRole('button', { name: 'Deactivate', exact: true }).click();
    await expect(deactivateDialog).not.toBeVisible();
    await expect(row.getByText('Deactivated', { exact: true })).toBeVisible();
    await expect(page).toHaveURL(/\/admin-settings\?section=users$/);
    expect(pageLoads).toBe(0);
    await page.reload();
    await expect(row.getByText('Deactivated', { exact: true })).toBeVisible();
    const signInAgain = () => staff.post('/api/access', { data: { op: 'password-login', email, password } });
    expect((await signInAgain()).status()).toBe(403);

    await row.getByRole('button', { name: 'Reactivate', exact: true }).click();
    await expect(row.getByText('active', { exact: true })).toBeVisible();
    expect((await signInAgain()).ok()).toBeTruthy();
    const profile = (await (await staff.get('/api/access?scope=me')).json()).profile;
    expect(profile.roles).not.toContain('admin');
    expect(profile.areaAccess.reports).toBe(false);
    await row.getByRole('button', { name: 'Edit access' }).click();
    await expect(editor.getByRole('checkbox', { name: 'Reports' })).not.toBeChecked();
    await expect(editor.getByRole('checkbox', { name: 'Also allow Job Portal access' })).toBeChecked();

    const loadsBeforeDelete = pageLoads;
    const remove = row.getByRole('button', { name: 'Delete user' });
    const deleteDialog = page.getByRole('dialog', { name: 'Delete user' });
    await remove.click();
    await expect(deleteDialog).toContainText('cannot be undone');
    await page.keyboard.press('Escape');
    await expect(deleteDialog).not.toBeVisible();
    await expect(row).toBeVisible();
    await remove.click();
    await deleteDialog.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(deleteDialog).not.toBeVisible();
    await expect(row).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'User Access', exact: true })).toBeVisible();
    await expect(page).toHaveURL(/\/admin-settings\?section=users$/);
    expect(pageLoads).toBe(loadsBeforeDelete);
  } finally {
    await staff.dispose();
  }
});

test('a failed invitation remains visible, reports the email error and can be resent without a false success', async ({ page, request }) => {
  const account = await workspace(request);
  await signIn(page, account.email, account.password);
  await expect(page).toHaveURL(/\/dashboard$/);
  const email = 'invited-' + randomUUID() + '@example.test';
  let invitationAttempts = 0;
  await page.route('**/api/access', async route => {
    const body = route.request().postDataJSON();
    if (body?.op !== 'invite-user') return route.continue();
    expect(body).toMatchObject({ name: 'Invited Staff', email, role: 'admin', tenantId: account.tenant });
    invitationAttempts++;
    if (invitationAttempts > 1) return route.continue();
    return route.fulfill({ status: 503, json: {
      ok: false, code: 'INVITATION_EMAIL_FAILED', emailSent: false, tenantId: account.tenant,
      error: 'The user was saved, but the invitation email could not be sent. Use Resend invite to try again.',
      items: [{ id: email, name: 'Invited Staff', email, role: 'admin', status: 'invited' }]
    } });
  });
  await page.goto('/admin-settings?section=users');
  await expect(page.getByRole('heading', { name: 'User Access', exact: true })).toBeVisible();
  await page.getByRole('textbox', { name: 'Name', exact: true }).fill('Invited Staff');
  await page.getByRole('textbox', { name: 'Email', exact: true }).fill(email);
  await page.getByRole('combobox', { name: 'Role', exact: true }).selectOption('admin');
  await page.getByRole('button', { name: 'Add User', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('invitation email could not be sent');
  await expect(page.getByText('Invite sent to ' + email, { exact: false })).toHaveCount(0);
  const user = page.locator('.user-row').filter({ hasText: email });
  await expect(user).toHaveCount(1);
  await expect(user.getByText('invited', { exact: true })).toBeVisible();
  await user.getByRole('button', { name: 'Resend invite', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Invite sent to ' + email })).toContainText('72 hours (3 days)');
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(user).toHaveCount(1);
  expect(invitationAttempts).toBe(2);
});

test('server WebAuthn passkeys register and authenticate in the production build', async ({ page, request, context }) => {
  const account = await workspace(request);
  const protocol = await context.newCDPSession(page);
  await protocol.send('WebAuthn.enable');
  await protocol.send('WebAuthn.addVirtualAuthenticator', { options: {
    protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true,
    isUserVerified: true, automaticPresenceSimulation: true
  } });
  await page.goto('/login');
  await page.getByRole('textbox', { name: 'Email', exact: true }).fill(account.email);
  await page.getByLabel('Password', { exact: true }).fill(account.password);
  await page.getByLabel('Use biometrics next time').check();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL(/\/dashboard$/);
  const logout = await page.request.post('/api/access', { data: { op: 'logout' } });
  expect(logout.ok()).toBeTruthy();
  await page.goto('/login');
  const dialog = page.getByRole('dialog', { name: 'Sign in with Face ID / Touch ID' });
  await expect(dialog).toBeVisible();
  await expectCloseAlignment(dialog.getByRole('button',{name:'Close biometric sign-in',exact:true}));
  await page.setViewportSize({width:390,height:720});
  await expectCloseAlignment(dialog.getByRole('button',{name:'Close biometric sign-in',exact:true}));
  await dialog.getByRole('button', { name: 'Log In', exact: true }).click();
  await expect(page).toHaveURL(/\/dashboard$/);
});


test('a returning website lead keeps both vehicles and carries the new vehicle into its quote', async ({ page, request }) => {
  const account = await workspace(request);
  const headers = { 'x-tenant-id': account.tenant };
  const customerResponse = await request.post('/api/customers', { headers, data: {
    name: 'Returning Vehicle Customer', email: 'returning@example.invalid', phone: '+15125550182',
    vehicleYear: '2013', vehicleMake: 'Ford', vehicleModel: 'Raptor', vehicleTrim: 'SVT', wheelTorque: '150'
  } });
  expect(customerResponse.ok(), await customerResponse.text()).toBeTruthy();
  const { id } = await customerResponse.json();
  const lead = await request.post('/api/widget/lead', { data: {
    tenantId: account.tenant, name: 'Returning Vehicle Customer', email: 'returning@example.invalid',
    phone: '+15125550182', vehicleYear: '2021', vehicleMake: 'Jeep', vehicleModel: 'Wrangler',
    vehicleTrim: 'Sport', message: 'Second vehicle visit', smsOptIn: false
  } });
  expect(lead.ok(), await lead.text()).toBeTruthy();
  const customers = await (await request.get('/api/customers', { headers })).json();
  const customer = customers.find((row: any) => row.id === id);
  expect(customer.vehicles).toHaveLength(2);
  expect(customer.vehicleModel).toBe('Raptor');
  const jeep = customer.vehicles.find((row: any) => row.vehicleMake === 'Jeep');
  await signIn(page, account.email, account.password);
  await expect(page).toHaveURL(/\/dashboard$/);
  const card = page.locator('.cards .card').filter({ hasText: 'Returning Vehicle Customer' });
  await expect(card).toContainText('2021 Jeep Wrangler');
  await card.getByRole('button', { name: 'Create Quote', exact: true }).click();
  await expect(page).toHaveURL(new RegExp('vehicleId=' + jeep.id));
  await expect(page.getByLabel('Vehicle for this quote')).toHaveValue(jeep.id);
  const next = page.getByRole('button', { name: 'Continue', exact: true });
  await next.click();
  await page.getByRole('button', { name: 'Add Labor Line' }).click();
  const fields = page.locator('.line-item-row .line-field');
  await fields.nth(0).fill('Second vehicle alignment');
  await fields.nth(1).fill('100');
  await next.click();
  await expect.poll(async () => {
    const result = await (await request.get('/api/service-documents', { headers })).json();
    return result.items.some((row: any) => row.document?.vehicleId === jeep.id && row.document?.vehicle?.includes('Jeep'));
  }).toBeTruthy();
  await page.goto('/customers');
  await page.getByRole('textbox', { name: 'Name, phone, email, year/make/model', exact: true }).fill('Jeep');
  await expect(page.locator('tbody tr').filter({ hasText: 'Returning Vehicle Customer' })).toHaveCount(1);
  await page.goto('/customers/' + id);
  const tabs = page.getByRole('tablist', { name: 'Customer vehicles' });
  await expect(tabs.getByRole('tab')).toHaveCount(2);
  const save = page.getByRole('button', { name: 'Save Customer', exact: true }).first();
  await expect(save).toBeDisabled();
  await tabs.getByRole('tab', { name: /2021 Jeep Wrangler/ }).click();
  await expect(save).toBeDisabled();
  await page.getByRole('textbox', { name: 'Trim', exact: true }).fill('Rubicon');
  await tabs.getByRole('tab', { name: /2013 Ford Raptor/ }).click();
  await expect(page.getByRole('textbox', { name: 'Trim', exact: true })).toHaveValue('SVT');
  await page.getByRole('textbox', { name: 'Trim', exact: true }).fill('SVT preserved');
  await save.click();
  await expect(save).toBeDisabled();
  await page.reload();
  await tabs.getByRole('tab', { name: /2021 Jeep Wrangler/ }).click();
  await expect(page.getByRole('textbox', { name: 'Trim', exact: true })).toHaveValue('Rubicon');
  await page.getByRole('button', { name: 'Add vehicle', exact: true }).click();
  await page.getByRole('textbox', { name: 'Make', exact: true }).fill('Toyota');
  await page.getByRole('textbox', { name: 'Model', exact: true }).fill('Tacoma');
  await page.getByRole('textbox', { name: 'Year', exact: true }).fill('2024');
  await save.click();
  await expect(save).toBeDisabled();
  await expect(tabs.getByRole('tab')).toHaveCount(3);
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: 'Remove Vehicle', exact: true }).click();
  await save.click();
  await expect(save).toBeDisabled();
  await page.reload();
  await expect(tabs.getByRole('tab')).toHaveCount(2);
  await expect(tabs).toContainText('SVT preserved');
  await expect(tabs).toContainText('Rubicon');
  const today = shopWallTime(Date.now(), DEFAULT_SHOP_TIME_ZONE).slice(0, 10);
  await page.route('**/api/schedule', route => route.fulfill({ json: [{ id: 'second-vehicle-appointment',
    customerId: id, vehicleId: jeep.id, vehicle: '2021 Jeep Wrangler Sport', resource: 'bay-1',
    start: today + 'T09:00:00', end: today + 'T11:00:00' }] }));
  await page.goto('/schedule');
  await expect(page.getByText('Returning Vehicle Customer — 2021 Jeep Wrangler Sport', { exact: true }).first()).toBeVisible();
});

test('a business reset clears cached quotes without uploading them again', async ({ page, request }) => {
  const account = await workspace(request);
  const headers = { 'x-tenant-id': account.tenant };
  const id = 'cached-quote-' + randomUUID();
  const seed = await request.post('/api/service-documents', { headers, data: {
    id, revision: null, document: { id, documentType: 'quote', invoiceNumber: 'QTE-CACHE-RESET',
      stage: 'draft', customerName: 'Old cached customer', total: 10, subtotal: 10, taxTotal: 0,
      lineItems: [], timeline: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
  } });
  expect(seed.ok(), await seed.text()).toBeTruthy();
  await signIn(page, account.email, account.password);
  await expect(page).toHaveURL(/\/dashboard$/);
  const key = 'pathflow.invoices.v1.' + account.tenant;
  await expect.poll(() => page.evaluate(key => localStorage.getItem(key), key)).toContain(id);
  // Finish the original page's legitimate card creation before simulating a reset.
  await expect(page.locator('.cards .card').filter({ hasText: 'QTE-CACHE-RESET' })).toHaveCount(1);
  const uploads: string[] = [];
  const recreatedCards: string[] = [];
  await page.route('**/api/workitems', async route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: [] });
    recreatedCards.push(route.request().postData() || '');
    return route.fulfill({ status: 409, json: { code: 'BUSINESS_DATA_RESET' } });
  });
  await page.route('**/api/service-documents', async route => {
    if (route.request().method() === 'GET') {
      // Let the board finish loading before the reset response arrives.
      await new Promise(resolve => setTimeout(resolve, 500));
      return route.fulfill({ json: { items: [], resetVersion: 'fresh-business-reset' } });
    }
    uploads.push(route.request().postData() || '');
    return route.fulfill({ json: { ok: true } });
  });
  await page.reload();
  await expect.poll(() => page.evaluate(key => localStorage.getItem(key), key)).not.toContain(id);
  expect(uploads.some(body => body.includes(id))).toBeFalsy();
  await expect(page.locator('.cards .card')).toHaveCount(0);
  expect(recreatedCards).toEqual([]);
});

for (const paid of [true, false]) test(`dragging a${paid ? ' paid' : 'n unpaid'} invoice into Scheduled moves only the saved work order`, async ({ page, request }) => {
  await page.setViewportSize({ width: 1800, height: 1100 });
  const account = await workspace(request);
  const headers = { 'x-tenant-id': account.tenant };
  async function post(path: string, data: object) {
    const response = await request.post('/api/' + path, { headers, data });
    expect(response.ok(), await response.text()).toBeTruthy();
    return response.json();
  }
  const { id: customerId } = await post('customers', {
    name: 'Invoice Scheduling Customer', email: 'schedule-drag@example.invalid', phone: '+15125550128',
    vehicleYear: '2013', vehicleMake: 'Ford', vehicleModel: 'Raptor'
  });
  await post('settings', { key: 'schedule.settings', value: {
    openHour: 0, closeHour: 24, timeZone: 'America/Chicago', showWeekends: true,
    holidays: [], bays: [{ id: 'bay-1', name: 'Lift 1' }]
  } });
  await signIn(page, account.email, account.password);
  await expect(page).toHaveURL(/\/dashboard$/);
  await expect(page.getByRole('button', { name: 'Add to Scheduled', exact: true })).toBeVisible();
  const onboardingSaved = page.waitForResponse(response => response.url().endsWith('/api/settings')
    && response.request().method() === 'POST'
    && String(response.request().postDataJSON()?.key || '').endsWith('dashboard.onboarding.v1.completed'));
  await page.getByRole('button', { name: 'Skip', exact: true }).click();
  expect((await onboardingSaved).ok()).toBeTruthy();
  const olderId = randomUUID(), invoiceId = randomUUID();
  for (const [id, number, vehicle] of [[olderId, 'INV-SCHEDULE-OLDER', '2013 Ford Raptor'], [invoiceId, 'INV-SCHEDULE-NEW', '2024 Jeep Wrangler']]) {
    const invoiceData = { total: 200, subtotal: 200, taxTotal: 0, lineItems: [{ id: 'labor', type: 'labor',
      description: 'Installation', quantity: 2, unitPrice: 100, taxRate: 0, lineSubtotal: 200, taxAmount: 0, lineTotal: 200 }] };
    await post('service-documents', { id, document: { id, documentType: 'invoice', stage: 'sent', invoiceNumber: number,
      customerId, customerName: 'Invoice Scheduling Customer', vehicle, ...invoiceData, paidAmount: 0, timeline: [] } });
    await post('invoice-response', { op: 'publish-snapshot', invoiceId: id, invoiceNumber: number,
      publicToken: randomUUID(), customerName: 'Invoice Scheduling Customer', vehicle, amount: '200.00', invoiceData, paymentProvider: 'stripe' });
    if (id === olderId || paid) await post('invoice-response', { op: 'record-manual-payment', action: 'pay', invoiceId: id,
      invoiceNumber: number, customerId, customerName: 'Invoice Scheduling Customer', paymentAmount: 200 });
  }
  const cards = await (await request.get('/api/workitems', { headers })).json();
  const olderJob = cards.find((card: any) => card.invoiceId === olderId);
  expect(olderJob?.jobId).toBeTruthy();
  const job = paid ? cards.find((card: any) => card.invoiceId === invoiceId) : await post('workitems', {
    laneId: olderJob.laneId, customerId, title: `Invoice Scheduling Customer [doc=${invoiceId}]`
  });
  expect(job?.id).toBeTruthy();
  const olderStart = new Date(Date.now() + 86400000).toISOString(), olderEnd = new Date(Date.now() + 90000000).toISOString();
  const oldAppointment = await post('schedule', { start: olderStart, end: olderEnd, resource: 'bay-1', customerId, workItemId: olderJob.id });
  await page.reload();
  const invoices = page.locator('.lane').filter({ has: page.getByRole('button', { name: 'Add to Invoices', exact: true }) });
  const scheduled = page.locator('.lane').filter({ has: page.getByRole('button', { name: 'Add to Scheduled', exact: true }) });
  const card = invoices.locator('.cards > .card').filter({ hasText: 'INV-SCHEDULE-NEW' });
  await expect(card.getByRole('button', { name: 'Schedule job', exact: true })).toBeVisible();
  await expect(card.getByText('Needs Scheduled', { exact: true })).toHaveCount(paid ? 1 : 0);
  await expect(card.getByText('Balance Due', { exact: true })).toHaveCount(paid ? 0 : 1);
  const invoiceLaneId = await invoices.locator('.cards').getAttribute('id');
  const scheduledLaneId = await scheduled.locator('.cards').getAttribute('id');
  async function dropIntoScheduled() {
    const target = scheduled.locator('.cards');
    await target.scrollIntoViewIfNeeded();
    const from = await card.locator('.card-drag-handle').boundingBox(), to = await target.boundingBox();
    const x = from!.x + from!.width / 2, y = from!.y + from!.height / 2;
    await page.mouse.move(x, y); await page.mouse.down();
    await page.mouse.move(x + 10, y + 3, { steps: 3 });
    await page.mouse.move(to!.x + to!.width / 2, to!.y + 60, { steps: 25 });
    await expect(target).toHaveClass(/cdk-drop-list-dragging/);
    await page.mouse.up();
  }
  const editor = page.getByRole('dialog', { name: 'Appointment', exact: true });
  const warning = page.getByRole('dialog', { name: 'Open invoice balance', exact: true });
  if (!paid) {
    await card.getByRole('button', { name: 'Schedule job', exact: true }).click();
    await expect(warning).toContainText('$200.00 due');
    await expect(editor).toBeHidden();
    await warning.getByRole('button', { name: 'Collect payment', exact: true }).click();
    await expect(page.getByRole('dialog', { name: 'Collect payment', exact: true })).toContainText('$200.00');
    await expect(page).toHaveURL(new RegExp(`/invoices/${invoiceId}$`));
    await page.goto('/dashboard');
    await expect(card).toBeVisible();
  }
  await dropIntoScheduled();
  if (!paid) {
    await expect(warning).toContainText('$200.00 due');
    await warning.getByRole('button', { name: 'Schedule anyway', exact: true }).click();
  }
  await expect(editor).toBeVisible();
  await expectCloseAlignment(editor.getByRole('button',{name:'Close appointment',exact:true}));
  await expectCloseAlignment(page.getByRole('button',{name:'Close schedule',exact:true}));
  await expect(editor.locator('select[aria-label="Customer"] option:checked')).toHaveText('Invoice Scheduling Customer');
  await expect(page.locator('dialog[aria-label="Schedule"][open]')).toBeVisible();
  await expect(page).toHaveURL(/\/dashboard$/);
  await editor.getByRole('button', { name: 'Close appointment', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Schedule', exact: true })).toBeHidden();
  await expect(card).toBeVisible();
  const afterCancel = await (await request.get('/api/workitems', { headers })).json();
  expect(afterCancel.find((item: any) => item.id === job.id).laneId).toBe(invoiceLaneId);
  expect((await (await request.get('/api/schedule', { headers })).json())).toHaveLength(1);

  if (paid) await dropIntoScheduled();
  else {
    await card.getByRole('button', { name: 'Schedule job', exact: true }).click();
    await warning.getByRole('button', { name: 'Schedule anyway', exact: true }).click();
  }
  await expect(editor).toBeVisible();
  const day = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
  await editor.locator('input[type="datetime-local"]').nth(0).fill(day + 'T09:00');
  await editor.locator('input[type="datetime-local"]').nth(1).fill(day + 'T11:00');
  await expect(editor.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
  await editor.getByRole('radio', { name: 'Lift 1 Open', exact: true }).check();
  const saved = page.waitForResponse(response => response.url().endsWith('/api/schedule') && response.request().method() === 'POST');
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  const savedResponse = await saved;
  expect(savedResponse.ok(), await savedResponse.text()).toBeTruthy();
  expect(savedResponse.request().postDataJSON()).toMatchObject({ customerId, workItemId: job.id, resource: 'bay-1' });
  await expect(editor).toBeHidden();
  await expect(scheduled.locator('.cards > .card').filter({ hasText: '2024 Jeep Wrangler' })).toBeVisible();
  await expect(card).toHaveCount(0);
  const appointments = await (await request.get('/api/schedule', { headers })).json();
  expect(appointments).toHaveLength(2);
  expect(appointments.find((item: any) => item.workItemId === job.id)).toMatchObject({ customerId, vehicle: '2024 Jeep Wrangler' });
  expect(appointments.find((item: any) => item.id === oldAppointment.id)).toMatchObject({ start: olderStart, end: olderEnd, workItemId: olderJob.id });
  await expect.poll(async () => {
    const appointments = await (await request.get('/api/schedule', { headers })).json();
    return appointments.find((item: any) => item.workItemId === job.id)?.appointmentInfoSentVia;
  }).toBe('email');
  const afterSave = await (await request.get('/api/workitems', { headers })).json();
  expect(afterSave.filter((item: any) => item.invoiceId === invoiceId || item.title.includes(`[doc=${invoiceId}]`))).toHaveLength(1);
  expect(afterSave.find((item: any) => item.id === job.id).laneId).toBe(scheduledLaneId);
  if (!paid) {
    await post('invoice-response', { op: 'record-manual-payment', action: 'pay', invoiceId, customerId, paymentAmount: 200 });
    const settled = await (await request.get('/api/workitems', { headers })).json();
    expect(settled.find((item: any) => item.id === job.id)).toMatchObject({ laneId: scheduledLaneId, invoiceId });
  }
});

test('only the matching check-in switches an open balance to final invoice wording', async ({ page, request }) => {
  const account = await workspace(request);
  const headers = { 'x-tenant-id': account.tenant };
  async function post(path: string, data: object) {
    const response = await request.post('/api/' + path, { headers, data });
    expect(response.ok(), await response.text()).toBeTruthy();
    return response.json();
  }
  const { id: customerId } = await post('customers', { name: 'Check-in Billing Test', email: 'billing-test@example.test' });
  const invoiceId = randomUUID();
  await post('service-documents', { id: invoiceId, document: {
    id: invoiceId, documentType: 'invoice', stage: 'sent', invoiceNumber: 'INV-CHECKIN', customerId,
    customerName: 'Check-in Billing Test', customerEmail: 'billing-test@example.test', total: 258.86, paidAmount: 150,
    lineItems: [{ id: 'build', type: 'labor', description: 'Build work', quantity: 1, unitPrice: 258.86, taxRate: 0 }],
    timeline: [{ id: 'premature-final', createdAt: new Date(Date.now() - 86400000).toISOString(),
      message: 'Final invoice sent to customer.', actorType: 'system' }]
  } });
  const lanes = await (await request.get('/api/lanes', { headers })).json();
  const invoiced = lanes.find((lane: { stageKey: string }) => lane.stageKey === 'invoiced').id;
  const inProgress = lanes.find((lane: { stageKey: string }) => lane.stageKey === 'inprogress').id;
  const { id: item } = await post('workitems', { customerId, laneId: invoiced, title: `Build work [doc=${invoiceId}]` });
  const otherInvoiceId = randomUUID();
  await post('service-documents', { id: otherInvoiceId, document: {
    id: otherInvoiceId, documentType: 'invoice', stage: 'sent', invoiceNumber: 'INV-OTHER-CHECKIN', customerId, timeline: []
  } });
  const { id: other } = await post('workitems', { customerId, laneId: inProgress, title: `Another visit [doc=${otherInvoiceId}]` });
  await post('workitems', { id: other, checkedInAt: new Date().toISOString(), workClockAction: 'check-in' });

  await signIn(page, account.email, account.password);
  await expect(page).toHaveURL(/\/dashboard$/);
  const loadedVisit = page.waitForResponse(response => response.url().includes('/api/workitems?customerId=') && response.ok());
  await page.goto('/invoices/' + invoiceId);
  const visits = await (await loadedVisit).json();
  expect(visits.find((visit: { id: string }) => visit.id === other)?.checkedInAt).toBeTruthy();
  const ordinary = page.getByRole('button', { name: 'Send Invoice', exact: true });
  const final = page.getByRole('button', { name: 'Send Final Invoice', exact: true });
  await expect(ordinary).toBeEnabled();
  await expect(final).toHaveCount(0);
  await ordinary.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: 'Send Invoice', exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Close send invoice' }).click();

  await post('workitems', { id: item, laneId: inProgress, checkedInAt: new Date().toISOString(), workClockAction: 'check-in' });
  await page.reload();
  await expect(final).toBeEnabled();
  await final.click();
  await expect(dialog.getByRole('heading', { name: 'Send Final Invoice', exact: true })).toBeVisible();
});

test('invoice delivery uses the linked profile instead of the invoice contact snapshot', async ({ page, request }) => {
  const account = await workspace(request);
  const headers = { 'x-tenant-id': account.tenant };
  const email = 'current-recipient@example.test';
  const phone = '(512) 555-0128';
  const customer = await request.post('/api/customers', { headers, data: { name: 'Invoice Recipient', email, phone } });
  expect(customer.ok(), await customer.text()).toBeTruthy();
  const { id: customerId } = await customer.json();
  const invoiceId = randomUUID();
  const document = await request.post('/api/service-documents', { headers, data: { id: invoiceId, document: {
    id: invoiceId, documentType: 'invoice', stage: 'sent', invoiceNumber: 'INV-RECIPIENT', customerId,
    customerName: 'Invoice Recipient', customerEmail: 'old-recipient@example.test', customerPhone: '',
    paymentProviderKey: 'stripe', paymentLinkUrl: 'https://example.test/checkout', includePaymentLink: true,
    lineItems: [{ id: 'labor', type: 'labor', description: 'Installation', quantity: 1, unitPrice: 100, taxRate: 0 }]
  } } });
  expect(document.ok(), await document.text()).toBeTruthy();

  const deliveries: { channel: string; customerId: string; to: string }[] = [];
  for (const channel of ['email', 'sms']) {
    await page.route(`**/api/${channel}`, route => {
      if (route.request().method() !== 'POST') return route.continue();
      const { customerId, to } = route.request().postDataJSON();
      deliveries.push({ channel, customerId, to });
      return route.fulfill({ json: { ok: true, id: channel + '-test', simulated: true } });
    });
  }
  await signIn(page, account.email, account.password);
  await expect(page).toHaveURL(/\/dashboard$/);
  await page.goto('/invoices/' + invoiceId);
  const sendInvoice = page.getByRole('button', { name: 'Send Invoice', exact: true });
  await expect(sendInvoice).toBeEnabled();
  const profileUnavailable = (route: import('@playwright/test').Route) => route.fulfill({ status: 503, json: {} });
  await page.route(`**/api/customers?customerId=${customerId}`, profileUnavailable);

  await sendInvoice.click();
  const dialog = page.getByRole('dialog');
  const sendNow = dialog.getByRole('button', { name: 'Send Now', exact: true });
  await expect(dialog.getByRole('alert')).toContainText('Could not load the customer');
  await expect(sendNow).toBeDisabled();
  await expect(dialog.getByText('old-recipient@example.test')).toHaveCount(0);
  expect(deliveries).toEqual([]);

  await page.unroute(`**/api/customers?customerId=${customerId}`, profileUnavailable);
  await dialog.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(dialog.getByText(email, { exact: true })).toBeVisible();
  await expect(dialog.getByText(phone, { exact: true })).toBeVisible();
  await expect(dialog.getByRole('checkbox', { name: /SMS/ })).toBeChecked();
  await sendNow.click();
  await expect(dialog).toBeHidden();
  expect(deliveries).toEqual(expect.arrayContaining([
    { channel: 'email', customerId, to: email },
    { channel: 'sms', customerId, to: '+15125550128' }
  ]));
  expect(deliveries).toHaveLength(2);
});

test('customer profile shows the linked invoice instead of an accepted quote after conversion', async ({ page, request }) => {
  const account = await workspace(request);
  const headers = { 'x-tenant-id': account.tenant };
  async function post(path: string, data: object) {
    const result = await request.post('/api/' + path, { headers, data });
    expect(result.ok(), await result.text()).toBeTruthy();
    return result.json();
  }
  const name = 'Profile Quote Customer';
  const { id: customerId } = await post('customers', { name });
  const { id: otherCustomerId } = await post('customers', { name: 'Other Profile Customer' });
  const quoteId = randomUUID(), legacyQuoteId = randomUUID(), unconvertedQuoteId = randomUUID(), invoiceId = randomUUID();
  const docs = [
    { id: quoteId, documentType: 'quote', invoiceNumber: 'QTE-PROFILE-ACCEPTED', stage: 'accepted', vehicle: 'Ford Bronco' },
    { id: invoiceId, documentType: 'invoice', invoiceNumber: 'INV-PROFILE-PARTS', stage: 'sent', vehicle: 'Ford Bronco', sourceQuoteId: quoteId },
    { id: legacyQuoteId, documentType: 'quote', invoiceNumber: 'QTE-PROFILE-LEGACY', stage: 'accepted', vehicle: 'Jeep Wrangler' },
    { id: 'invoice-' + legacyQuoteId, documentType: 'invoice', invoiceNumber: 'INV-PROFILE-COMPLETE', stage: 'completed',
      paidAmount: 100, vehicle: 'Jeep Wrangler' },
    { id: unconvertedQuoteId, documentType: 'quote', invoiceNumber: 'QTE-PROFILE-UNCONVERTED', stage: 'accepted', vehicle: 'Toyota Tacoma' },
    { id: randomUUID(), documentType: 'invoice', invoiceNumber: 'INV-PROFILE-OTHER', stage: 'sent', vehicle: 'Other',
      sourceQuoteId: unconvertedQuoteId, customerId: otherCustomerId }
  ];
  for (const doc of docs) {
    await post('service-documents', { id: doc.id, document: {
      customerId, customerName: name, subtotal: 100, total: 100, taxTotal: 0, paidAmount: 0,
      lineItems: [{ id: 'part', type: 'part', description: 'Mounting kit', quantity: 1, unitPrice: 100,
        taxRate: 0, lineSubtotal: 100, taxAmount: 0, lineTotal: 100 }], timeline: [], ...doc
    } });
  }
  await signIn(page, account.email, account.password);
  await expect(page).toHaveURL(/\/dashboard$/);
  const profile = `/customers/${customerId}?tab=invoices`;
  await page.goto(profile);
  const invoice = page.getByRole('button', { name: /INV-PROFILE-PARTS/ });
  const unconverted = page.getByRole('button', { name: /QTE-PROFILE-UNCONVERTED/ });
  await expect(invoice).toContainText('Type: Invoice');
  await expect(unconverted).toBeVisible();
  await expect(page.getByRole('button', { name: /QTE-PROFILE-ACCEPTED|QTE-PROFILE-LEGACY|INV-PROFILE-OTHER/ })).toHaveCount(0);
  await invoice.click();
  await expect(page).toHaveURL(new RegExp(`/invoices/${invoiceId}$`));
  await expect(page.getByRole('heading', { name: 'INV-PROFILE-PARTS', exact: true })).toBeVisible();

  await post('invoice-response', { op: 'record-manual-payment', invoiceId, action: 'pay', paymentMethod: 'cash', paymentAmount: 100 });
  await page.goto(profile);
  await expect(unconverted).toBeVisible();
  await expect(invoice).toHaveCount(0);
  await expect(page.getByRole('button', { name: /QTE-PROFILE-ACCEPTED/ })).toHaveCount(0);
  await page.getByRole('button', { name: 'Paid/Complete', exact: true }).click();
  await expect(invoice).toContainText('Paid');
  await expect(page.getByRole('button', { name: /INV-PROFILE-COMPLETE/ })).toContainText('Completed');
  const { items } = await (await request.get('/api/service-documents', { headers })).json();
  expect(items.find((row: { id: string }) => row.id === quoteId)?.document.stage).toBe('accepted');
});

test('invoice collection is offered on saved drafts and issued invoices with a balance', async ({ page, request }) => {
  const account = await workspace(request);
  const headers = { 'x-tenant-id': account.tenant };
  await page.route('**/api/settings?key=billing.paymentProviders', route => route.fulfill({ json: {
    ok: true, value: { defaultProvider: 'paylynx', providers: [
      { key: 'paylynx', label: 'PayLynx', connected: true, mode: 'test' }
    ] }
  } }));
  const stages = ['draft', 'sent', 'accepted', 'completed'] as const;
  const ids = new Map<string, string>();
  for (const stage of stages) {
    const id = randomUUID();
    ids.set(stage, id);
    const seeded = await request.post('/api/service-documents', { headers, data: { id, document: {
      id, documentType: 'invoice', stage, invoiceNumber: 'INV-ACTIONS-' + stage.toUpperCase(),
      customerName: 'Invoice Actions Customer', jobNumber: 'JOB-ACTIONS', subtotal: 200, taxTotal: 0,
      total: 200, paidAmount: ['accepted', 'completed'].includes(stage) ? 200 : 0,
      lineItems: [{ id: 'labor', type: 'labor', description: 'Installation', quantity: 2,
        unitPrice: 100, taxRate: 0, lineSubtotal: 200, taxAmount: 0, lineTotal: 200 }], timeline: []
    } } });
    expect(seeded.ok(), await seeded.text()).toBeTruthy();
  }
  await signIn(page, account.email, account.password);
  await expect(page).toHaveURL(/\/dashboard$/);
  for (const stage of stages) {
    await page.goto('/invoices/' + ids.get(stage));
    await expect(page.locator('.stage-field select')).toHaveValue(stage);
    await expect(page.getByRole('button', { name: 'Open Job', exact: true })).toHaveCount(stage === 'draft' ? 0 : 2);
    if (stage === 'draft') {
      await expect(page.getByRole('button', { name: 'Send Invoice', exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Save Invoice', exact: true })).toBeVisible();
    }
    const collect = page.getByRole('button', { name: 'Collect payment', exact: true });
    if (stage === 'sent' || stage === 'draft') await expect(collect).toBeEnabled();
    else await expect(collect).toHaveCount(0);
    await page.getByRole('button', { name: 'More invoice actions', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Print Invoice', exact: true })).toBeVisible();
  }
});

test('pickup opens payment for a saved balance and never charges an unbilled estimate', async ({ page, request }) => {
  const account = await workspace(request);
  const headers = { 'x-tenant-id': account.tenant };
  async function post(path: string, data: object) {
    const result = await request.post('/api/' + path, { headers, data });
    expect(result.ok(), await result.text()).toBeTruthy();
    return result.json();
  }
  const lanes = await (await request.get('/api/lanes', { headers })).json();
  const completed = lanes.find((lane: { stageKey: string }) => lane.stageKey === 'completed');
  const parts = { id: 'part', type: 'part', description: 'Mounting kit', quantity: 1,
    unitPrice: 80, lineSubtotal: 80, taxAmount: 0, lineTotal: 80 };
  async function seed(label: string, staged: boolean) {
    const { id: customerId } = await post('customers', { name: label, vehicleYear: '2023', vehicleMake: 'Ford', vehicleModel: 'Bronco' });
    const id = randomUUID();
    const document = { id, documentType: 'invoice', customerId, customerName: label, stage: 'sent', invoiceNumber: 'INV-' + label.split(' ')[0],
      billingPlan: staged ? 'parts-then-labor' : undefined, subtotal: 80, taxTotal: 0, total: 80, lineItems: [parts], timeline: [] };
    await post('service-documents', { id, document });
    await post('invoice-response', { op: 'record-manual-payment', action: 'pay', invoiceId: id, paymentAmount: 80, paymentMethod: 'cash' });
    const work = await (await request.get('/api/workitems', { headers })).json();
    const job = work.find((item: { invoiceId: string }) => item.invoiceId === id);
    expect(job?.id).toBeTruthy();
    await post('workitems', { id: job.id, checkedInAt: new Date().toISOString(), workClockAction: 'check-in' });
    await post('workitems', { id: job.id, laneId: completed.id, completedAt: new Date().toISOString() });
    return { id, workItemId: job.id, number: document.invoiceNumber };
  }
  const due = await seed('Billable Pickup', true);
  const unbilled = await seed('Unbilled Pickup', true);
  const paid = await seed('Paid Pickup', false);
  const { items } = await (await request.get('/api/service-documents', { headers })).json();
  const saved = items.find((row: { id: string }) => row.id === due.id);
  await post('service-documents', { id: due.id, revision: saved.revision, document: {
    ...saved.document, total: 125, subtotal: 125, lineItems: [parts, {
      id: 'labor', type: 'labor', description: 'Install kit', quantity: 1, unitPrice: 45, taxAmount: 0, lineSubtotal: 45, lineTotal: 45
    }]
  } });
  await post('workitems', { id: unbilled.workItemId, markPickedUp: true });
  let paymentWrites = 0;
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/invoice-response' &&
        request.postDataJSON().op === 'record-manual-payment') paymentWrites++;
  });
  await signIn(page, account.email, account.password);
  const card = (id: string) => page.locator(`[data-work-item-id="${id}"]`);
  const payment = page.getByRole('dialog', { name: 'Collect payment', exact: true });
  await card(paid.workItemId).getByRole('button', { name: 'Mark picked up', exact: true }).click();
  await expect(card(paid.workItemId).getByText('Picked up', { exact: true })).toBeVisible();
  await expect(page).toHaveURL(/\/dashboard$/);
  await expect(payment).toHaveCount(0);

  await card(due.workItemId).getByRole('button', { name: 'Mark picked up', exact: true }).click();
  await expect(payment).toContainText(due.number);
  await expect(payment).toContainText('$45.00');
  await expect(page).toHaveURL(new RegExp(`/invoices/${due.id}$`));
  expect(paymentWrites).toBe(0);
  await payment.getByRole('button', { name: 'Close payment' }).click();
  await page.reload();
  await expect(page.getByRole('button', { name: 'Collect payment', exact: true })).toBeVisible();
  await expect(payment).toHaveCount(0);

  await page.goto('/dashboard');
  await expect(card(due.workItemId).getByText('Picked up', { exact: true })).toBeVisible();
  await card(due.workItemId).getByRole('button', { name: 'Collect payment', exact: true }).click();
  await expect(payment).toContainText('$45.00');
  await page.goto('/dashboard');
  await card(unbilled.workItemId).getByRole('button', { name: 'Add final labor', exact: true }).click();
  const labor = page.getByRole('region', { name: 'Final labor', exact: true });
  await expect(labor).toBeFocused();
  await expect(payment).toHaveCount(0);
  await labor.getByRole('button', { name: 'Custom labor' }).click();
  await labor.getByRole('textbox', { name: 'Labor description' }).fill('Actual labor');
  await labor.getByRole('spinbutton', { name: 'Price' }).fill('62.00');
  await labor.getByRole('spinbutton', { name: 'Tax rate' }).fill('0');
  await page.getByRole('button', { name: 'Save Invoice', exact: true }).click();
  await expect(payment).toContainText(unbilled.number);
  await expect(payment).toContainText('$62.00');
  expect(paymentWrites).toBe(0);
  await payment.getByRole('button', { name: 'Record payment', exact: true }).click();
  await expect(payment).toBeHidden();
  expect(paymentWrites).toBe(1);
});

test('dragging an accepted quote into Invoices opens its new invoice and send dialog without sending', async ({ page, request }) => {
  await page.setViewportSize({ width: 1800, height: 1100 });
  const account = await workspace(request);
  const headers = { 'x-tenant-id': account.tenant };
  const customer = await request.post('/api/customers', { headers, data: {
    name: 'Quote Drag Customer', email: 'quote-drag@example.invalid', phone: '+15125550127',
    vehicleYear: '2021', vehicleMake: 'Jeep', vehicleModel: 'Wrangler'
  } });
  expect(customer.ok(), await customer.text()).toBeTruthy();
  const { id: customerId } = await customer.json();
  const acceptedId = 'accepted-' + randomUUID(), pendingId = 'pending-' + randomUUID(), historicalId = randomUUID();
  for (const [id, documentType, stage, invoiceNumber] of [
    [acceptedId, 'quote', 'accepted', 'QTE-DRAG-ACCEPTED'],
    [pendingId, 'quote', 'sent', 'QTE-DRAG-PENDING'],
    [historicalId, 'invoice', 'accepted', 'INV-OLDER-PAID']
  ]) {
    const seeded = await request.post('/api/service-documents', { headers, data: { id, document: {
      id, documentType, stage, invoiceNumber, customerId, customerName: 'Quote Drag Customer',
      customerEmail: 'quote-drag@example.invalid', customerPhone: '+15125550127', vehicle: '2021 Jeep Wrangler',
      subtotal: 200, taxTotal: 0, total: 200, paidAmount: documentType === 'invoice' ? 200 : 0,
      lineItems: [{ id: 'quoted-part', type: 'part', description: 'Quoted parts', quantity: 2,
        unitPrice: 100, taxRate: 0, lineSubtotal: 200, taxAmount: 0, lineTotal: 200 },
        { id: 'quoted-labor', type: 'labor', description: 'Quoted installation', quantity: 2,
        unitPrice: 100, taxRate: 0, lineSubtotal: 200, taxAmount: 0, lineTotal: 200 }], timeline: []
    } } });
    expect(seeded.ok(), await seeded.text()).toBeTruthy();
  }
  const outbound: string[] = [];
  page.on('request', request => {
    if (request.method() !== 'POST' || !/\/api\/(sms|email)$/.test(new URL(request.url()).pathname)) return;
    const body = request.postDataJSON();
    if (body?.message || body?.subject || body?.op === 'send') outbound.push(request.url());
  });
  await signIn(page, account.email, account.password);
  await expect(page).toHaveURL(/\/dashboard$/);
  const quotes = page.locator('.lane').filter({ has: page.getByRole('button', { name: 'Add to Quotes', exact: true }) });
  const invoices = page.locator('.lane').filter({ has: page.getByRole('button', { name: 'Add to Invoices', exact: true }) });
  const accepted = quotes.locator('.cards > .card').filter({ hasText: 'QTE-DRAG-ACCEPTED' });
  const pending = quotes.locator('.cards > .card').filter({ hasText: 'QTE-DRAG-PENDING' });
  await expect(accepted).toBeVisible();
  await expect(pending).toBeVisible();
  const invoiceLaneId = await invoices.locator('.cards').getAttribute('id');
  async function dragToInvoices(card: import('@playwright/test').Locator) {
    const target = invoices.locator('.cards');
    await target.scrollIntoViewIfNeeded();
    const from = await card.locator('.card-drag-handle').boundingBox(), to = await target.boundingBox();
    expect(from).not.toBeNull(); expect(to).not.toBeNull();
    const x = from!.x + from!.width / 2, y = from!.y + from!.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 10, y + 3, { steps: 3 });
    await page.mouse.move(to!.x + to!.width / 2, to!.y + 60, { steps: 25 });
    await expect(target).toHaveClass(/cdk-drop-list-dragging/);
    await page.mouse.up();
  }
  await dragToInvoices(pending);
  await expect(page.getByText('The quote must be accepted before creating an invoice.', { exact: true }).first()).toBeVisible();
  await expect(page).toHaveURL(/\/dashboard$/);
  await expect(pending).toBeVisible();
  const documents = async () => (await (await request.get('/api/service-documents', { headers })).json()).items.map((item: any) => item.document);
  expect((await documents()).filter((item: any) => item?.sourceQuoteId === pendingId)).toHaveLength(0);
  await dragToInvoices(accepted);
  const invoiceId = 'invoice-' + acceptedId;
  await expect(page).toHaveURL(new RegExp('/invoices/' + invoiceId + '(?:\\?|$)'));
  const send = page.getByRole('dialog').filter({ has: page.getByText('Select how to send this invoice:', { exact: true }) });
  await expect(send).toBeVisible();
  await expect(send).toContainText('$200.00');
  expect(outbound).toEqual([]);
  await expect.poll(async () => (await documents()).filter((item: any) => item?.sourceQuoteId === acceptedId).length).toBe(1);
  const saved = await documents();
  expect(saved.find((item: any) => item.id === invoiceId)).toMatchObject({ documentType: 'invoice', stage: 'draft', customerId, sourceQuoteId: acceptedId,
    billingPlan: 'parts-then-labor', paidAmount: 0, total: 200, lineItems: [{ id: 'quoted-part', type: 'part' }] });
  expect(saved.find((item: any) => item.id === acceptedId).stage).toBe('accepted');
  expect(saved.find((item: any) => item.id === historicalId).paidAmount).toBe(200);
  await send.getByRole('button', { name: 'Close send invoice', exact: true }).click();
  await page.reload();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.goto('/dashboard');
  await expect(quotes.getByText('QTE-DRAG-ACCEPTED', { exact: false })).toHaveCount(0);
  const workitems = await (await request.get('/api/workitems', { headers })).json();
  const invoiceCards = workitems.filter((item: any) => item.title?.includes('[doc=' + invoiceId + ']'));
  expect(invoiceCards).toHaveLength(1);
  expect(invoiceCards[0].laneId).toBe(invoiceLaneId);
  expect(outbound).toEqual([]);
});

test('desktop dashboard lanes leave only the horizontal scrollbar above the footer', async ({ page, request }) => {
  const { email, password } = await workspace(request);
  await page.setViewportSize({ width: 1590, height: 780 });
  await signIn(page, email, password);
  const board = page.locator('#board-content .board');
  const lanes = board.locator('.lane');
  await expect(lanes.first()).toBeVisible();
  for (const height of [780, 600]) {
    await page.setViewportSize({ width: 1590, height });
    const layout = await board.evaluate(element => {
      const footer = document.querySelector('app-shell-footer')!.getBoundingClientRect();
      const scrollbar = element.offsetHeight - element.clientHeight;
      const gaps = Array.from(element.querySelectorAll('.lane'), lane =>
        footer.top - lane.getBoundingClientRect().bottom - scrollbar);
      return { footerBottom: footer.bottom, gaps, scrolls: element.scrollWidth > element.clientWidth };
    });
    expect(layout.footerBottom).toBeCloseTo(height, 0);
    expect(layout.scrolls).toBe(true);
    for (const gap of layout.gaps) expect(Math.abs(gap)).toBeLessThan(1);
  }
  await board.evaluate(element => element.scrollLeft = element.scrollWidth);
  await expect(lanes.last()).toBeInViewport();
});

test('website referrals appear on the customer and in Lead Sources with one row per source', async ({ page, request }) => {
  const account = await workspace(request);
  const contact = {
    tenantId: account.tenant, name: 'Referral Customer', source: 'website-widget',
    email: 'referral@example.invalid', phone: '+12105550191', smsOptIn: false
  };
  const submit = async (message: string) => {
    const response = await request.post('/api/widget/lead', { data: { ...contact, message } });
    expect(response.ok(), await response.text()).toBeTruthy();
    return response.json();
  };
  const first = 'Lift kit\n\nVehicle: Ford Bronco\nModel and year: 2024 Bronco\nHeard about us: YouTube';
  const lead = await submit(first);
  expect((await submit(first)).leadId).toBe(lead.leadId);
  expect((await submit('Alignment\nHeard about us: Google Search')).customerId).toBe(lead.customerId);
  await submit('Winch mount');
  await signIn(page, account.email, account.password);
  await expect(page).toHaveURL(/\/dashboard$/);
  await page.goto('/customers/' + lead.customerId);
  await expect(page.locator('.profile-source')).toContainText('YouTube');
  await expect(page.locator('.profile-source ui-icon')).toHaveAttribute('data-icon', 'brand-youtube');
  await page.goto('/reports');
  const tabs = page.getByRole('tablist', { name: 'Report sections' });
  await expect(tabs.getByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('heading', { name: 'Sales Performance' })).toBeVisible();
  const initialRange = await page.getByLabel('Report start date').inputValue();
  await tabs.getByRole('tab', { name: 'Lead Sources' }).click();
  await expect(page).toHaveURL(/section=lead-sources/);
  await expect(page.getByRole('heading', { name: 'Sales Performance' })).toHaveCount(0);
  const section = page.getByRole('region', { name: 'Lead Sources' });
  await expect(section).toContainText('2 of 3');
  await expect(section.locator('tbody tr')).toHaveCount(3);
  for (const label of ['YouTube', 'Google Search', 'Not provided']) {
    await expect(section.getByRole('row', { name: new RegExp(label) })).toContainText('33.3%');
  }
  const download = page.waitForEvent('download');
  await section.getByRole('button', { name: 'Download lead sources CSV' }).click();
  expect((await download).suggestedFilename()).toMatch(/^lead-sources-.*\.csv$/);
  await page.setViewportSize({ width: 375, height: 740 });
  await expect(section.getByText('Google Search')).toBeVisible();
  expect(await section.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  expect(await tabs.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  for (const [label, heading] of [
    ['Collections', 'Invoiced Sales and Collections'], ['Forecast', 'Forecast Outlook'],
    ['Pipeline', 'Pipeline & Cashflow'], ['Profitability', 'Job Profitability & Timeline'], ['Labor', 'Labor Accuracy']
  ]) {
    await tabs.getByRole('tab', { name: label, exact: true }).click();
    await expect(page.getByRole('heading', { name: heading, exact: true })).toBeVisible();
    await expect(section).toHaveCount(0);
    await expect(page.getByLabel('Report start date')).toHaveValue(initialRange);
  }
  await tabs.getByRole('tab', { name: 'Labor' }).press('ArrowRight');
  await expect(tabs.getByRole('tab', { name: 'Overview' })).toBeFocused();
  await expect(page.getByRole('heading', { name: 'Sales Performance' })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole('heading', { name: 'Labor Accuracy' })).toBeVisible();
  await page.reload();
  await expect(tabs.getByRole('tab', { name: 'Labor' })).toHaveAttribute('aria-selected', 'true');
});

test('every populated report fits the pane without horizontal scrolling', async ({ page, request }) => {
  const account = await workspace(request);
  const headers = { 'x-tenant-id': account.tenant };
  const post = async (path: string, data: object) => {
    const response = await request.post('/api/' + path, { headers, data });
    expect(response.ok(), await response.text()).toBeTruthy();
    return response.json();
  };
  const { customerId } = await post('widget/lead', {
    tenantId: account.tenant, name: 'Report Customer', email: 'reports@example.invalid',
    source: 'website-widget', message: 'Alignment\nHeard about us: Google Search'
  });
  // Include an invoice with labor so the two widest tables actually render.
  const id = randomUUID();
  await post('service-documents', { id, document: {
    id, customerId, customerName: 'Report Customer', invoiceNumber: 'INV-WIDTH', documentType: 'invoice',
    stage: 'completed', issueDate: new Date().toISOString().slice(0, 10), subtotal: 1200, total: 1200,
    taxTotal: 0, paidAmount: 1200, timeline: [], lineItems: [{ id: 'labor', type: 'labor',
      description: 'Alignment', quantity: 8, unitPrice: 150, taxRate: 0, lineSubtotal: 1200, taxAmount: 0, lineTotal: 1200 }]
  } });
  const lanes = await (await request.get('/api/lanes', { headers })).json();
  const laneId = lanes.find((lane: { stageKey: string }) => lane.stageKey === 'invoiced').id;
  await post('workitems', { customerId, laneId, title: `Alignment [doc=${id}]` });
  await signIn(page, account.email, account.password);
  await expect(page).toHaveURL(/\/dashboard$/);
  await page.goto('/reports');
  await expect(page.getByRole('heading', { name: 'Sales Performance' })).toBeVisible();
  await page.evaluate(() => document.fonts.ready);

  const pane = page.locator('.reports-content');
  for (const name of ['Overview', 'Collections', 'Lead Sources', 'Forecast', 'Pipeline', 'Profitability', 'Labor']) {
    await page.getByRole('tab', { name, exact: true }).click();
    const panel = page.getByRole('tabpanel', { name, exact: true });
    await expect(panel).toBeVisible();
    const hasHelp = name === 'Overview' || name === 'Forecast';
    if (hasHelp) await expect(panel.locator('.kpi-info').first()).toBeVisible();
    else await expect(panel.locator('tbody td').first()).toBeVisible();

    for (const width of [1587, 1024, 375]) {
      await page.setViewportSize({ width, height: 838 });
      const overflow = await pane.evaluate(root =>
        [root, ...root.querySelectorAll<HTMLElement>('.report-tabs, .trend-wrap, table')]
          .filter(el => el.scrollWidth > el.clientWidth + 1)
          .map(el => [el.className, el.scrollWidth - el.clientWidth]));
      expect(overflow, name + ' at ' + width).toEqual([]);
      if (hasHelp) {
        const info = panel.locator('.kpi-info').nth(3);
        await info.hover();
        expect(await info.evaluate(el => getComputedStyle(el, '::after').visibility)).toBe('visible');
        expect(await pane.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      }
    }
  }
});
