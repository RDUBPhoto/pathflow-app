import { signal } from '@angular/core';
import DashboardComponent from './dashboard.component';
import { Lane } from '../../services/lanes-api.service';
import { WorkItem } from '../../services/workitems-api.service';

describe('dashboard lifecycle reconciliation', () => {
  const lanes: Lane[] = [
    { id: 'quotes', name: 'Quotes', stageKey: 'quote' },
    { id: 'completed', name: 'Completed', stageKey: 'completed' }
  ];

  it('does not delete a new quote because an older job for the same customer is Completed', () => {
    const board = Object.create(DashboardComponent.prototype) as any;
    board.workflowCustomerKey = () => 'id:customer-1';
    board.resolvedDocumentRefForLaneCard = (item: WorkItem) => String(item.title.match(/\[doc=([^\]]+)\]/)?.[1] || '');

    const map: Record<string, WorkItem[]> = {
      quotes: [{ id: 'new-quote', laneId: 'quotes', customerId: 'customer-1', title: 'New quote [doc=quote-new]' }],
      completed: [{ id: 'old-job', laneId: 'completed', customerId: 'customer-1', title: 'Old job [doc=quote-old]', completedAt: '2026-07-21T18:01:48Z' }]
    };

    expect(board.pruneLifecycleStageDuplicatesInMap(map, lanes)).toEqual([]);
    expect(map['quotes'].map(item => item.id)).toEqual(['new-quote']);
    expect(map['completed'].map(item => item.id)).toEqual(['old-job']);
  });
});

describe('final billing after job completion', () => {
  const item: WorkItem = { id: 'job-1', invoiceId: 'invoice-1', laneId: 'completed', customerId: 'customer-1',
    title: 'Customer visit', checkedInAt: '2026-12-03T15:00:00Z', completedAt: '2026-12-03T17:00:00Z' };

  function board(invoiceOverrides = {}, quoteLabor = 125, canViewInvoices = true) {
    const component = Object.create(DashboardComponent.prototype) as any;
    const invoice = { id: 'invoice-1', documentType: 'invoice', invoiceNumber: 'INV-1', customerId: 'customer-1',
      customerName: 'Customer', billingPlan: 'parts-then-labor', stage: 'accepted', sourceQuoteId: 'quote-1', total: 100,
      paidAmount: 100, lineItems: [{ type: 'part', lineTotal: 100 }], ...invoiceOverrides };
    component.items = signal({ completed: [item] });
    component.completionBillingPrompt = signal(null);
    component.auth = { hasAreaAccess: () => canViewInvoices };
    component.invoicesData = {
      refreshSharedDocuments: jasmine.createSpy('refreshSharedDocuments').and.resolveTo(), documentSyncError: () => '',
      getInvoiceById: (id: string) => id === invoice.id ? invoice : { documentType: 'quote', customerId: 'customer-1',
        lineItems: [{ type: 'part', lineTotal: 100 }, { type: 'labor', lineTotal: quoteLabor }] }
    };
    return component;
  }

  it('prompts for unbilled estimated labor even when all billed parts have been paid', async () => {
    const component = board();
    await component.promptForCompletionBilling(item);
    expect(component.completionBillingPrompt()).toEqual(jasmine.objectContaining({ invoiceId: 'invoice-1', due: 0, laborEstimate: 125 }));
  });

  it('keeps an existing open invoice balance separate from the quote estimate', async () => {
    const component = board({ stage: 'sent', paidAmount: 75 });
    await component.promptForCompletionBilling(item);
    expect(component.completionBillingPrompt()).toEqual(jasmine.objectContaining({ due: 25, laborEstimate: 125, partsDue: 25 }));
  });

  it('does not prompt for fully paid labor, no unbilled estimate, or missing invoice access', async () => {
    const paidLabor = board({ total: 225, paidAmount: 225, lineItems: [{ type: 'labor', lineTotal: 125 }] });
    for (const component of [paidLabor, board({}, 0), board({}, 125, false)]) {
      await component.promptForCompletionBilling(item);
      expect(component.completionBillingPrompt()).toBeNull();
    }
  });

  it('does not prompt for another customer or a job that was not checked in', async () => {
    const wrongCustomer = board({ customerId: 'customer-2' });
    await wrongCustomer.promptForCompletionBilling(item);
    expect(wrongCustomer.completionBillingPrompt()).toBeNull();
    const notCheckedIn = board();
    await notCheckedIn.promptForCompletionBilling({ ...item, checkedInAt: '' });
    expect(notCheckedIn.invoicesData.refreshSharedDocuments).not.toHaveBeenCalled();
  });
});
