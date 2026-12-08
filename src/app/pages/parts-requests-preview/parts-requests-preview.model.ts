export type PreviewRole = 'tech' | 'foreman' | 'owner';
export type Urgency = 'Now' | 'Today' | 'This week';
export type RequestStatus = 'Waiting' | 'Approved' | 'Ordered' | 'Denied' | 'Arrived';

export interface PreviewJob {
  id: string;
  number?: string;
  vehicle: string;
  vin: string;
  invoiceNumber: string;
  customer?: string;
  invoiceTotal: number;
  paid: number;
}

export type RequestJob = Omit<PreviewJob, 'invoiceTotal' | 'paid'>;

export interface PreviewPart {
  sku: string;
  name: string;
  brand: string;
  stock: number;
  unitCost: number;
}

export interface PreviewLine {
  part: PreviewPart;
  quantity: number;
}

export interface PreviewRequest {
  id: number | string;
  jobId: string;
  job?: RequestJob;
  lines: PreviewLine[];
  manual?: boolean;
  urgency: Urgency;
  note: string;
  photo?: File;
  status: RequestStatus;
  decisionNote?: string;
  decidedBy?: string;
  orderNumber?: string;
  eta?: string;
  invoiceSynced?: boolean;
  syncError?: string;
  purchaseOrderId?: string;
  purchaseOrderError?: string;
  qtyOrdered?: number;
  qtyReceived?: number;
  requester?: string;
  createdAt?: string;
}

export const FOREMAN_LIMIT = 5000;
const DEMO_MARKUP = 0.35;

export const previewJobs: PreviewJob[] = [
  { id: 'J-1042', vehicle: '2023 Ford Bronco Badlands', vin: 'DEMO-BRONCO-1042', invoiceNumber: 'INV-DEMO-1042', invoiceTotal: 87500, paid: 50000 },
  { id: 'J-1041', vehicle: '2021 Jeep Wrangler JL Rubicon', vin: 'DEMO-WRANGLER-1041', invoiceNumber: 'INV-DEMO-1041', invoiceTotal: 64000, paid: 64000 }
];

export const previewParts: PreviewPart[] = [
  { sku: 'DEMO-BP101', name: 'Front brake pad set, ceramic', brand: 'BrakeBest', stock: 6, unitCost: 5899 },
  { sku: 'DEMO-BR220', name: 'Front brake rotor', brand: 'BrakeBest', stock: 4, unitCost: 7449 },
  { sku: 'DEMO-OF330', name: 'Engine oil filter', brand: 'MicroGard', stock: 12, unitCost: 929 },
  { sku: 'DEMO-AF415', name: 'Engine air filter', brand: 'MicroGard', stock: 8, unitCost: 1999 }
];

export function cost(lines: PreviewLine[]): number {
  return lines.reduce((sum, line) => sum + line.quantity * line.part.unitCost, 0);
}

export function routeTo(lines: PreviewLine[], limit = FOREMAN_LIMIT): string {
  return cost(lines) <= limit ? 'Shop foreman' : 'Owner approver';
}

export function canReview(role: PreviewRole, request: PreviewRequest, limit = FOREMAN_LIMIT): boolean {
  return role === 'owner' || (role === 'foreman' && cost(request.lines) <= limit);
}

export function decideRequest(
  request: PreviewRequest, role: PreviewRole, approve: boolean, note: string
): PreviewRequest {
  if (request.status !== 'Waiting' || !canReview(role, request) || (!approve && !note.trim())) return request;
  const decidedBy = role === 'foreman' ? 'Shop foreman' : 'Owner approver';
  return approve
    ? { ...request, status: 'Ordered', decidedBy, decisionNote: note.trim(), orderNumber: `DEMO-OR-${request.id}`, eta: 'Today (sample)' }
    : { ...request, status: 'Denied', decidedBy, decisionNote: note.trim() };
}

export function previewInvoice(job: PreviewJob, requests: PreviewRequest[]) {
  const lines = requests
    .filter(request => request.jobId === job.id && request.orderNumber && ['Ordered', 'Arrived'].includes(request.status))
    .flatMap(request => request.lines.map(line => ({
      ...line, requestId: request.id,
      customerTotal: Math.round(line.part.unitCost * (1 + DEMO_MARKUP)) * line.quantity
    })));
  const total = job.invoiceTotal + lines.reduce((sum, line) => sum + line.customerTotal, 0);
  return { lines, total, paid: job.paid, due: Math.max(0, total - job.paid) };
}
