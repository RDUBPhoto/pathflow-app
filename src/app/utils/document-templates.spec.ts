import { documentTemplateLines, normalizeDocumentTemplates, restoreDocumentTemplateLines } from './document-templates';

describe('document template lines', () => {
  it('stores editable fields without copying fulfillment data or totals', () => {
    const lines = documentTemplateLines([
      { id: 'part', type: 'part', description: ' Bracket ', code: 'BRK-1',
        relatedInventoryItemId: 'catalog-part', jobPartId: 'old-job-part',
        trackingNumber: 'old-shipment', partStatus: 'received', quantity: 3, unitPrice: 45.25,
        taxRate: 8.25, lineTotal: 1000 },
      { id: 'labor', type: 'labor', description: 'Install', linkedPartLineId: 'part',
        quantity: 1.5, unitPrice: 175.5, taxRate: 0 },
      { id: 'manual', type: 'labor', description: 'Custom prep', quantity: 0, unitPrice: 25, taxRate: 0 }
    ]);
    expect(lines[0]).toEqual({
      id: 'part', type: 'part', description: 'Bracket', code: 'BRK-1',
      relatedInventoryItemId: 'catalog-part', linkedPartLineId: undefined,
      quantity: 3, unitPrice: 45.25, taxRate: 8.25
    });
    expect(lines[1].linkedPartLineId).toBe('part');
    expect(lines[2].quantity).toBe(0);
  });

  it('restores fresh line IDs, links labor to the new part line, and retains retired parts as custom lines', () => {
    const [template] = normalizeDocumentTemplates([{ id: 'template', name: 'Saved Quote', lineItems: [
      { id: 'p', type: 'part', relatedInventoryItemId: 'active', description: 'Bracket', quantity: 2, unitPrice: 45 },
      { id: 'l', type: 'labor', linkedPartLineId: 'p', description: 'Install', quantity: 1.5, unitPrice: 120 },
      { id: 'r', type: 'part', relatedInventoryItemId: 'removed', description: 'Retired part', quantity: 1, unitPrice: 9 }
    ] }]);
    const [part, labor, retired] = restoreDocumentTemplateLines(template, new Set(['active']));
    expect(part.id).not.toBe('p');
    expect(part.partStatus).toBe('out-of-stock');
    expect(part.relatedInventoryItemId).toBe('active');
    expect(labor.linkedPartLineId).toBe(part.id);
    expect(labor.unitPrice).toBe(120);
    expect(retired.relatedInventoryItemId).toBeUndefined();
    expect(retired.description).toBe('Retired part');
  });

  it('keeps legacy catalog references usable when an admin saves settings', () => {
    const [template] = normalizeDocumentTemplates([{
      name: 'Catalog defaults', partItemIds: ['part-a', 'part-a'], laborRateIds: ['labor-a']
    }]);
    expect(template.partItemIds).toEqual(['part-a']);
    expect(template.laborRateIds).toEqual(['labor-a']);
    expect(template.lineItems).toEqual([]);
  });
});
