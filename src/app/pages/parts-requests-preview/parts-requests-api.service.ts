import { HttpClient } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import { PreviewPart, PreviewRequest, PreviewRole, RequestJob, Urgency, previewInvoice } from './parts-requests-preview.model';

export type InvoiceSummary = { job: RequestJob; invoice: ReturnType<typeof previewInvoice> };
export type PartsRequestAlerts = { approvals: PreviewRequest[]; denials: PreviewRequest[] };
export type PartsRequestRules = { foremanLimit: number; markupPercent: number };
export type PartsStaff = { id?: string; name: string; role: 'tech' | 'foreman'; active: boolean; jobs: string[] };
export type PartsSetup = { rules: PartsRequestRules; jobs: RequestJob[]; staff: PartsStaff[] };
export type ShopRequestsState = {
  role: PreviewRole;
  foremanLimit: number;
  staffName?: string;
  jobs: RequestJob[];
  catalog: PreviewPart[];
  requests: PreviewRequest[];
  mine: string[];
  invoices: InvoiceSummary[];
};

@Injectable({ providedIn: 'root' })
export class PartsRequestsApiService {
  private readonly http = inject(HttpClient);
  private readonly endpoint = '/api/parts-requests';

  get(shop?: string) {
    return this.http.get<ShopRequestsState>(this.endpoint, { headers: this.headers(shop) });
  }

  getSetup() { return this.http.get<PartsSetup>(this.endpoint, { params: { scope: 'setup' } }); }

  saveRules(rules: PartsRequestRules) {
    return this.http.post<PartsRequestRules>(this.endpoint, { op: 'save-rules', ...rules }, { headers: this.headers() });
  }

  saveStaff(staff: PartsStaff, pin: string) {
    return this.http.post<PartsStaff>(this.endpoint, { op: 'save-staff', ...staff, pin }, { headers: this.headers() });
  }

  signInStaff(shop: string, name: string, pin: string) {
    return this.http.post<{ ok: boolean }>(this.endpoint, { op: 'staff-login', name, pin }, { headers: this.headers(shop) });
  }

  signOutStaff(shop: string) {
    return this.http.post<{ ok: boolean }>(this.endpoint, { op: 'staff-logout' }, { headers: this.headers(shop) });
  }

  getCatalog() {
    return this.http.get<{ catalog: PreviewPart[]; source: 'simulated' }>(this.endpoint, {
      params: { scope: 'catalog' }
    });
  }

  getAlerts() {
    return this.http.get<PartsRequestAlerts>(this.endpoint, { params: { scope: 'alerts' } });
  }

  acknowledgeDenial(id: string) {
    return this.http.post<{ ok: boolean }>(this.endpoint, { op: 'acknowledge-denial', id }, {
      headers: { 'x-skip-action-toast': '1' }
    });
  }

  create(data: { id: string; jobId: string; lines: { sku: string; quantity: number }[]; urgency: Urgency; note: string }, shop?: string) {
    return this.post({ ...data, op: 'create' }, shop);
  }

  review(id: string, approve: boolean, note: string, shop?: string) {
    return this.post({ op: 'review', id, decision: approve ? 'approve' : 'deny', note }, shop);
  }

  syncInvoice(id: string) {
    return this.post({ op: 'sync-invoice', id });
  }

  syncPurchaseOrder(id: string) {
    return this.post({ op: 'sync-purchase-order', id });
  }

  private post(data: object, shop?: string) {
    return this.http.post<PreviewRequest>(this.endpoint, data, { headers: this.headers(shop) });
  }

  private headers(shop?: string): Record<string, string> {
    return shop ? { 'x-skip-action-toast': '1', 'x-parts-staff': '1', 'x-tenant-id': shop }
      : { 'x-skip-action-toast': '1' };
  }
}
