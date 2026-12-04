import type { InvoiceLineItem } from '../services/invoices-data.service';

export const BUSINESS_DOCUMENT_TEMPLATES_SETTING_KEY = 'business.document.templates';

export type DocumentTemplateLine = Pick<InvoiceLineItem,
  'id' | 'type' | 'relatedInventoryItemId' | 'linkedPartLineId' | 'code' | 'description' | 'quantity' | 'unitPrice' | 'taxRate'>;

export type DocumentTemplate = {
  id: string;
  name: string;
  documentType: 'quote' | 'invoice' | 'both';
  subject: string;
  body: string;
  partItemIds: string[];
  laborRateIds: string[];
  lineItems: DocumentTemplateLine[];
};

export function documentTemplateLines(value: unknown): DocumentTemplateLine[] {
  const lines: DocumentTemplateLine[] = [];
  for (const entry of Array.isArray(value) ? value : []) {
    const row = entry as Partial<DocumentTemplateLine> | null;
    if (row?.type !== 'part' && row?.type !== 'labor') continue;
    lines.push({
      id: cleanText(row.id) || `template-line-${lines.length}`,
      type: row.type,
      relatedInventoryItemId: row.type === 'part' ? cleanText(row.relatedInventoryItemId) || undefined : undefined,
      linkedPartLineId: row.type === 'labor' ? cleanText(row.linkedPartLineId) || undefined : undefined,
      code: cleanText(row.code),
      description: cleanText(row.description),
      quantity: nonnegativeNumber(row.quantity, 1),
      unitPrice: nonnegativeNumber(row.unitPrice, 0),
      taxRate: nonnegativeNumber(row.taxRate, 0)
    });
  }
  return lines;
}

export function normalizeDocumentTemplates(value: unknown): DocumentTemplate[] {
  const templates: DocumentTemplate[] = [];
  for (const entry of Array.isArray(value) ? value : []) {
    const row = entry as Partial<DocumentTemplate> | null;
    const name = cleanText(row?.name);
    if (!row || !name) continue;
    const type = cleanText(row.documentType).toLowerCase();
    const documentType = type === 'both' || type === 'invoice' ? type : 'quote';
    const label = documentType === 'invoice' ? 'invoice' : 'quote';
    templates.push({
      id: cleanText(row.id) || `tmpl-${Date.now()}-${templates.length}`,
      name,
      documentType,
      subject: cleanText(row.subject) || `${documentType === 'invoice' ? 'Invoice' : 'Quote'} for {{customer_name}}`,
      body: cleanText(row.body) || `Hi {{customer_name}}, here is your ${label} for {{vehicle_summary}}.`,
      partItemIds: cleanIds(row.partItemIds),
      laborRateIds: cleanIds(row.laborRateIds),
      lineItems: documentTemplateLines(row.lineItems)
    });
  }
  return templates;
}

export function restoreDocumentTemplateLines(
  template: DocumentTemplate,
  catalogIds: ReadonlySet<string>
): InvoiceLineItem[] {
  const prefix = `li-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const partIds = new Map(template.lineItems.flatMap((line, index) =>
    line.type === 'part' ? [[line.id, `${prefix}-${index}`] as const] : []
  ));
  return template.lineItems.map((line, index) => ({
    ...line,
    id: `${prefix}-${index}`,
    relatedInventoryItemId: line.relatedInventoryItemId && catalogIds.has(line.relatedInventoryItemId)
      ? line.relatedInventoryItemId
      : undefined,
    linkedPartLineId: line.linkedPartLineId ? partIds.get(line.linkedPartLineId) : undefined,
    partStatus: line.type === 'part' ? 'out-of-stock' : undefined,
    lineSubtotal: 0,
    taxAmount: 0,
    lineTotal: 0
  }));
}

function cleanText(value: unknown): string {
  return String(value ?? '').trim();
}

function cleanIds(value: unknown): string[] {
  return Array.isArray(value) ? [...new Set(value.map(cleanText).filter(Boolean))] : [];
}

function nonnegativeNumber(value: unknown, fallback: number): number {
  const parsed = Number(value ?? fallback);
  return Number.isFinite(parsed) ? Math.max(0, parsed) : fallback;
}
