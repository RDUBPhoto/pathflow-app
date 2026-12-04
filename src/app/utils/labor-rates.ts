import type { InvoiceLineItem } from '../services/invoices-data.service';

export const BUSINESS_LABOR_RATES_SETTING_KEY = 'business.labor.rates';

export type LaborRate = {
  id: string;
  name: string;
  price: number;
  cost: number;
  taxable: boolean;
  linkedPartItemId?: string;
};

export function normalizeLaborRates(rows: LaborRate[] | null | undefined): LaborRate[] {
  return (Array.isArray(rows) ? rows : []).map((rate, index) => ({
    id: String(rate?.id || '').trim() || `labor-${index}`,
    name: String(rate?.name || '').trim(),
    price: normalizeAmount(rate?.price),
    cost: normalizeAmount(rate?.cost),
    taxable: !!rate?.taxable,
    linkedPartItemId: String(rate?.linkedPartItemId || '').trim() || undefined
  })).filter(rate => !!rate.name);
}

export function laborRateLine(rate: LaborRate, businessTaxRate: number, linkedPartLineId?: string): InvoiceLineItem {
  return {
    id: `li-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    type: 'labor',
    linkedPartLineId,
    code: rate.id,
    description: rate.name || 'Labor',
    quantity: 1,
    unitPrice: rate.price,
    taxRate: rate.taxable ? businessTaxRate : 0,
    lineSubtotal: 0,
    taxAmount: 0,
    lineTotal: 0
  };
}

export function linkedLaborRate(rates: LaborRate[], part: InvoiceLineItem): LaborRate | undefined {
  const id = part.relatedInventoryItemId;
  return part.type === 'part' && id ? rates.find(rate => rate.linkedPartItemId === id) : undefined;
}

function normalizeAmount(value: number | undefined): number {
  const amount = Number(value);
  return Number.isFinite(amount) ? Math.round((Math.max(0, amount) + Number.EPSILON) * 100) / 100 : 0;
}
