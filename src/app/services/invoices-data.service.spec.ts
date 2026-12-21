import { TestBed } from '@angular/core/testing';
import { AuthService } from '../auth/auth.service';
import { TenantContextService } from './tenant-context.service';
import { InvoicesDataService, canScheduleInvoiceDocument, invoiceBalanceDue } from './invoices-data.service';

describe('InvoicesDataService', () => {
  let service: InvoicesDataService;

  beforeEach(() => {
    localStorage.clear();

    const authStub = {
      user: () => ({
        id: 'qa-user-1',
        email: 'qa@example.com',
        displayName: 'QA User',
        identityProvider: 'dev-local',
        roles: ['admin']
      }),
      locations: () => [],
      defaultLocationId: () => 'main'
    } as unknown as AuthService;

    const tenantStub = {
      tenantId: () => 'main'
    } as unknown as TenantContextService;

    TestBed.configureTestingModule({
      providers: [
        InvoicesDataService,
        { provide: AuthService, useValue: authStub },
        { provide: TenantContextService, useValue: tenantStub }
      ]
    });

    service = TestBed.inject(InvoicesDataService);
  });

  it('refreshes indexed document lookups and returns independent copies', () => {
    const draft = service.createDraftInvoice({ documentType: 'quote', customerName: 'Original', lineItems: [] });
    const lookup = draft.invoiceNumber.toLowerCase();
    const first = service.getInvoiceById(lookup)!;
    first.customerName = 'Unsaved';
    expect(service.getInvoiceById(draft.id)?.customerName).toBe('Original');
    service.saveInvoice({ ...draft, customerName: 'Updated' });
    expect(service.getInvoiceById(lookup)?.customerName).toBe('Updated');
    expect(service.getInvoiceById('missing')).toBeNull();
  });

  it('resolves duplicate numbers by stage, then recency, while preserving exact ID lookup', () => {
    const draft = service.createDraftInvoice({ documentType: 'quote', customerName: 'Original', lineItems: [] });
    (service as any).state.set([
      draft,
      { ...draft, id: 'older', updatedAt: '2026-01-01', stage: 'sent' },
      { ...draft, id: 'newer', updatedAt: '2026-01-02', stage: 'sent' }
    ]);
    expect(service.getInvoiceById(draft.invoiceNumber)?.id).toBe('newer');
    expect(service.getInvoiceById(draft.id)?.id).toBe(draft.id);
  });

  it('creates a quote draft with calculated totals', () => {
    const quote = service.createDraftInvoice({
      documentType: 'quote',
      customerName: 'QA Customer',
      customerEmail: 'customer@example.com',
      lineItems: [
        {
          type: 'part',
          description: 'Winch kit',
          quantity: 2,
          unitPrice: 100,
          taxRate: 8.25
        }
      ]
    });

    expect(quote.documentType).toBe('quote');
    expect(quote.invoiceNumber.startsWith('QTE-')).toBeTrue();
    expect(quote.subtotal).toBe(200);
    expect(quote.taxTotal).toBe(16.5);
    expect(quote.total).toBe(216.5);
    expect(service.forCustomer({ email: 'customer@example.com' }).length).toBe(1);
  });

  it('converts an accepted quote once and preserves the accepted original', () => {
    const quote = service.createDraftInvoice({
      documentType: 'quote',
      stage: 'accepted',
      vehicleId: 'second-vehicle', vehicleVin: '1J4FA49S14P123456', vehicle: '2021 Jeep Wrangler',
      customerName: 'QA Customer',
      customerEmail: 'customer@example.com',
      lineItems: [
        { id: 'quote-part', type: 'part', description: 'Winch kit', quantity: 2, unitPrice: 100, taxRate: 8.25 },
        {
          type: 'labor',
          description: 'Install labor',
          quantity: 1,
          unitPrice: 250,
          taxRate: 0
        }
      ]
    });

    const createdInvoice = service.createInvoiceFromQuote(quote.id);

    expect(createdInvoice).not.toBeNull();
    expect(createdInvoice?.documentType).toBe('invoice');
    expect(createdInvoice?.stage).toBe('draft');
    expect(createdInvoice?.vehicleId).toBe('second-vehicle');
    expect(createdInvoice?.vehicleVin).toBe('1J4FA49S14P123456');
    expect(createdInvoice?.billingPlan).toBe('parts-then-labor');
    expect(createdInvoice?.lineItems.map(line => line.id)).toEqual(['quote-part']);
    expect(createdInvoice?.total).toBe(216.50);
    expect(createdInvoice?.vehicle).toBe('2021 Jeep Wrangler');

    const refreshedQuote = service.getInvoiceById(quote.id);
    expect(refreshedQuote?.stage).toBe('accepted');
    expect(refreshedQuote?.total).toBe(466.50);
    expect(refreshedQuote?.lineItems.map(line => line.type)).toEqual(['part', 'labor']);
    expect(service.createInvoiceFromQuote(quote.id)?.id).toBe(createdInvoice?.id);
    expect(service.invoiceDetails().filter(row => row.sourceQuoteId === quote.id).length).toBe(1);
    expect(service.forCustomer({ email: 'customer@example.com' }).find(doc => doc.id === createdInvoice?.id)?.sourceQuoteId)
      .toBe(quote.id);
  });

  it('does not match another customer by name or email when a document has a customer ID', () => {
    const contact = { customerName: 'Shared Name', customerEmail: 'shared@example.com' };
    const own = service.createDraftInvoice({ ...contact, customerId: 'customer-a' });
    service.createDraftInvoice({ ...contact, customerId: 'customer-b' });
    const legacy = service.createDraftInvoice(contact);
    expect(service.forCustomer({ id: 'customer-a', name: contact.customerName, email: contact.customerEmail })
      .map(doc => doc.id)).toEqual(jasmine.arrayWithExactContents([own.id, legacy.id]));
  });

  it('lets a labor-only quote be scheduled without creating an upfront balance', () => {
    const quote = service.createDraftInvoice({ documentType: 'quote', stage: 'accepted',
      lineItems: [{ type: 'labor', description: 'Inspection', quantity: 1, unitPrice: 100 }] });
    const invoice = service.createInvoiceFromQuote(quote.id)!;
    expect(invoice.stage).toBe('draft');
    expect(invoice.lineItems).toEqual([]);
    expect(invoiceBalanceDue(invoice)).toBe(0);
    expect(canScheduleInvoiceDocument(invoice)).toBeTrue();
    expect(canScheduleInvoiceDocument({ ...invoice, billingPlan: undefined })).toBeFalse();
  });

  it('records refunds in timeline without changing total', () => {
    const invoice = service.createDraftInvoice({
      documentType: 'invoice',
      customerName: 'Refund Customer',
      lineItems: [
        {
          type: 'part',
          description: 'Part',
          quantity: 1,
          unitPrice: 50,
          taxRate: 0
        }
      ]
    });

    const refunded = service.recordRefund(invoice.id, 15, 'Damaged item');

    expect(refunded).not.toBeNull();
    expect(refunded?.total).toBe(50);
    expect(refunded?.timeline.some(item => item.message.includes('Refund issued: $15.00. Damaged item'))).toBeTrue();
  });

  it('preserves overpayment after invoice total is edited down', () => {
    const invoice = service.createDraftInvoice({
      documentType: 'invoice',
      stage: 'accepted',
      customerName: 'Overpaid Customer',
      lineItems: [
        {
          type: 'labor',
          description: 'Install',
          quantity: 1,
          unitPrice: 500,
          taxRate: 0
        }
      ],
      paidAmount: 500
    });

    const saved = service.saveInvoice({
      ...invoice,
      lineItems: [
        {
          ...invoice.lineItems[0],
          unitPrice: 400
        }
      ]
    });

    expect(saved.total).toBe(400);
    expect(saved.paidAmount).toBe(500);
  });

  it('records processor refund and reduces paid amount', () => {
    const invoice = service.createDraftInvoice({
      documentType: 'invoice',
      stage: 'accepted',
      customerName: 'Processor Refund Customer',
      lineItems: [
        {
          type: 'part',
          description: 'Bumper',
          quantity: 1,
          unitPrice: 500,
          taxRate: 0
        }
      ],
      paidAmount: 500
    });

    const withCharge = service.recordPaymentTransaction(invoice.id, {
      provider: 'authorize-net',
      amount: 500,
      transactionId: '1234567890',
      accountNumber: 'XXXX1111'
    });
    expect(withCharge).not.toBeNull();

    const refunded = service.recordProcessorRefund(invoice.id, {
      provider: 'authorize-net',
      amount: 100,
      transactionId: '2233445566',
      originalTransactionId: '1234567890',
      reason: 'Scope reduced'
    });

    expect(refunded).not.toBeNull();
    expect(refunded?.paidAmount).toBe(400);
    expect((refunded?.refundTransactions || []).length).toBe(1);
    expect(refunded?.timeline.some(item => item.message.includes('Refund issued for $100.00. Scope reduced'))).toBeTrue();
  });
});
