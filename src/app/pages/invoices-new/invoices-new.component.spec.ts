import { signal } from '@angular/core';
import InvoicesNewComponent from './invoices-new.component';

describe('new quote and invoice delivery', () => {
  function editor() {
    return Object.assign(Object.create(InvoicesNewComponent.prototype), {
      sending: signal(false),
      requirementForStep: () => '',
      selectedCustomer: signal({ id: 'new' }),
      tenantContext: { tenantId: () => 'shop' },
      documentType: () => 'quote',
      documentLabel: () => 'Quote',
      clearStatus: jasmine.createSpy(),
      setStatus: jasmine.createSpy(),
      draftId: signal('doc'),
      draftSavedAt: signal(''),
      currentDraft: signal({ id: 'doc', stage: 'draft', updatedAt: '1' }),
      quoteLineItems: () => [],
      publishQuoteSnapshot: jasmine.createSpy()
    });
  }

  it('keeps actions inactive in previews and uses the issued visit for all email links', () => {
    const component = editor();
    component.selectedCustomer.set({ id: 'new', name: 'A & B <shop>' });
    Object.assign(component, {
      customerVehicleSummary: () => '', companyName: () => '', companyPhone: () => '',
      companyEmail: () => '', companyAddress: () => '', quoteNumberDisplay: () => 'QTE-123456',
      quoteDateDisplay: () => '', quoteExpirationDisplay: () => ''
    });
    const tags = '{{quote_link}} {{quote_accept_url}} {{quote_decline_url}} {{invoice_pay_url}}';
    expect(component.resolveMergeTags(tags)).toBe(Array(4).fill('#visit-preview').join(' '));
    const visit = 'https://example.test/visit/shop#sample';
    expect(component.resolveMergeTags(tags, visit)).toBe(Array(4).fill(visit).join(' '));
    expect(component.resolveMergeTags('{{customer_name}}', visit, true)).toBe('A &amp; B &lt;shop&gt;');
    expect(component.resolveMergeTags('{{customer_name}}', visit)).toBe('A & B <shop>');
  });

  it('prevents a second send during draft preparation and releases the lock on a stale draft', async () => {
    const component = editor();
    component.buildDraftPayload = () => ({});
    component.invoicesData = { getInvoiceById: jasmine.createSpy().and.returnValue({ stage: 'draft', updatedAt: '2' }) };
    await Promise.all([component.sendQuote(), component.sendQuote()]);
    expect(component.invoicesData.getInvoiceById).toHaveBeenCalledTimes(1);
    expect(component.publishQuoteSnapshot).not.toHaveBeenCalled();
    expect(component.setStatus).toHaveBeenCalledOnceWith(jasmine.stringContaining('changed in another session'), 'error');
    expect(component.sending()).toBeFalse();
  });

  it('stops before publishing if the selected customer changes while saving', async () => {
    const component = editor();
    component.ensureDraftSaved = async () => ({ id: 'doc', documentType: 'quote' });
    const pending = component.sendQuote();
    component.selectedCustomer.set({ id: 'other' });
    await pending;
    expect(component.publishQuoteSnapshot).not.toHaveBeenCalled();
    expect(component.sending()).toBeFalse();
  });

  it('updates the vehicle and clears old contact details and removed notes when editing a draft', async () => {
    const component = editor();
    component.buildDraftPayload = () => ({
      customerId: 'new', customerName: 'New', vehicleId: 'v2', vehicleVin: 'new-vin', vehicle: 'New vehicle'
    });
    component.invoicesData = {
      getInvoiceById: () => ({
        ...component.currentDraft(), customerId: 'old', customerEmail: 'previous@example.test',
        customerPhone: 'previous', customerAddress: 'previous', staffNote: 'old', customerNote: 'old',
        vehicle: 'Old vehicle', vehicleId: 'v1', vehicleVin: 'previous-vin', invoiceNumber: 'QTE-123456'
      }),
      saveInvoice: (draft: unknown) => draft
    };
    expect(await component.ensureDraftSaved()).toEqual(jasmine.objectContaining({
      id: 'doc', invoiceNumber: 'QTE-123456', customerId: 'new', customerEmail: '', customerAddress: '',
      customerPhone: '', vehicle: 'New vehicle', vehicleId: 'v2', vehicleVin: 'new-vin', staffNote: '', customerNote: ''
    }));
  });
});
