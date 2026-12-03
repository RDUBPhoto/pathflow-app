import { HttpClient } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import { map } from 'rxjs';
import { PreviewPart, PreviewRequest, PreviewRole, RequestJob, Urgency, previewInvoice } from './parts-requests-preview.model';

export type InvoiceSummary = { job: RequestJob; invoice: ReturnType<typeof previewInvoice> };
export type PartsRequestAlerts = { approvals: PreviewRequest[]; denials: PreviewRequest[] };
export type PartsRequestRules = { foremanLimit: number; markupPercent: number };
export type PartsStaff = { email: string; name: string; role: 'tech' | 'foreman'; active: boolean };
export type PartsSetup = { rules: PartsRequestRules; staff: PartsStaff[] };
export type JobAppointment = {
  id: string; resource: string; lift: string; start: string; end: string; savedStart: string; savedEnd: string;
  editable: boolean; lifts: { id: string; name: string; available: boolean }[];
};
export type PortalWorkOrder = RequestJob & {
  stage: string; closed: boolean; next?: JobAppointment; appointments: JobAppointment[]; timeZone: string;
};
export type ShopRequestsState = {
  role: PreviewRole;
  foremanLimit: number;
  staffName?: string;
  jobs: RequestJob[];
  workOrders: PortalWorkOrder[];
  catalog: PreviewPart[];
  requests: PreviewRequest[];
  mine: string[];
  invoices: InvoiceSummary[];
};

@Injectable({ providedIn: 'root' })
export class PartsRequestsApiService {
  private readonly http = inject(HttpClient);
  private readonly endpoint = '/api/parts-requests';
  private readonly jobPortalEndpoint = '/api/job-portal';

  get(shop?: string, jobsOnly = false) {
    if (jobsOnly) {
      return this.http.get<Pick<ShopRequestsState, 'role' | 'staffName' | 'jobs' | 'workOrders'>>(this.jobPortalEndpoint, {
        headers: this.headers(shop)
      }).pipe(map((state): ShopRequestsState => ({
        ...state, foremanLimit: 0, catalog: [], requests: [], mine: [], invoices: []
      })));
    }
    return this.http.get<ShopRequestsState>(this.endpoint, { headers: this.headers(shop) });
  }

  getSetup() { return this.http.get<PartsSetup>(this.endpoint, { params: { scope: 'setup' } }); }

  saveRules(rules: PartsRequestRules) {
    return this.http.post<PartsRequestRules>(this.endpoint, { op: 'save-rules', ...rules }, { headers: this.headers() });
  }

  saveStaff({ email, role, active }: PartsStaff) {
    return this.http.post<PartsStaff>(this.endpoint, { op: 'save-staff', email, role, active }, { headers: this.headers() });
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

  saveJobPhoto(jobId: string, dataUrl: string, shop?: string, jobsOnly = false) {
    return this.http.post<{ id: string }>(jobsOnly ? this.jobPortalEndpoint : this.endpoint,
      { op: 'save-job-photo', jobId, dataUrl }, { headers: this.headers(shop) });
  }

  shareJobPhoto(jobId: string, photoId: string, shop?: string, jobsOnly = false) {
    return this.http.post<{ simulated: boolean }>(jobsOnly ? this.jobPortalEndpoint : this.endpoint,
      { op: 'share-job-photo', jobId, photoId }, { headers: this.headers(shop) });
  }

  moveLift(jobId: string, appointment: JobAppointment, resource: string, shop?: string, jobsOnly = false) {
    return this.http.post<{ ok: boolean; warning?: string }>(jobsOnly ? this.jobPortalEndpoint : this.endpoint, {
      op: 'move-lift', jobId, appointmentId: appointment.id, resource, expectedResource: appointment.resource,
      expectedStart: appointment.savedStart, expectedEnd: appointment.savedEnd
    }, { headers: this.headers(shop) });
  }

  private post(data: object, shop?: string) {
    return this.http.post<PreviewRequest>(this.endpoint, data, { headers: this.headers(shop) });
  }

  private headers(shop?: string): Record<string, string> {
    return shop ? { 'x-skip-action-toast': '1', 'x-tenant-id': shop }
      : { 'x-skip-action-toast': '1' };
  }
}
