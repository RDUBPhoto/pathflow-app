import { canReview, cost, decideRequest, previewInvoice, previewJobs, previewParts, PreviewRequest, routeTo } from './parts-requests-preview.model';

describe('Parts Requests preview', () => {
  const request: PreviewRequest = {
    id: 1001, jobId: previewJobs[0].id, urgency: 'Now', note: '',
    status: 'Waiting', lines: [{ part: { ...previewParts[0], unitCost: 2500 }, quantity: 2 }]
  };

  it('routes exactly $50 to the foreman and higher totals to the owners', () => {
    const over = { ...request, lines: [{ ...request.lines[0], quantity: 3 }] };
    expect(cost(request.lines)).toBe(5000);
    expect(routeTo(request.lines)).toBe('Shop foreman');
    expect(routeTo(over.lines)).toBe('Owner approver');
    expect(canReview('foreman', request)).toBeTrue();
    expect(canReview('foreman', over)).toBeFalse();
    expect(canReview('owner', over)).toBeTrue();
    expect(canReview('tech', request)).toBeFalse();
    expect(decideRequest(over, 'foreman', true, '')).toBe(over);
  });

  it('requires a denial note and does not add denied or pending parts to the invoice', () => {
    expect(decideRequest(request, 'foreman', false, '  ')).toBe(request);
    const denied = decideRequest(request, 'foreman', false, ' Use the shop stock ');
    expect(denied.status).toBe('Denied');
    expect(denied.decisionNote).toBe('Use the shop stock');
    expect(previewInvoice(previewJobs[0], [request, denied]).lines).toEqual([]);
  });

  it('adds a confirmed order to the existing invoice once and preserves payments', () => {
    const ordered = decideRequest(request, 'owner', true, '');
    expect(ordered.orderNumber).toBe('DEMO-OR-1001');
    expect(decideRequest(ordered, 'owner', true, '')).toBe(ordered);
    const { lines, total, paid, due } = previewInvoice(previewJobs[0], [ordered]);
    expect(lines.length).toBe(1);
    expect(total).toBe(94250);
    expect(paid).toBe(50000);
    expect(due).toBe(44250);
    expect(previewInvoice(previewJobs[1], [ordered]).lines.length).toBe(0);
  });
});
