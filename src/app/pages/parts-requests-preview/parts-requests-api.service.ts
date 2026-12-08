import { HttpClient } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import { catchError, forkJoin, map, of } from 'rxjs';
import { environment } from '../../../environments/environment';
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
  completedAt?: string; pickedUpAt?: string;
};
type JobLine = { description: string; sku: string; quantity: number };
export type JobWorkfile = {
  parts: JobLine[]; labor: JobLine[]; estimates: JobLine[];
  photos: { id: string; name: string; uploadedAt: string }[];
  requests: PreviewRequest[]; canRequest: boolean;
};
export type RequestedJobPart = { description: string; sku: string; quantity: number | null };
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
    const manual = this.http.get<PartsRequestAlerts>(this.jobPortalEndpoint, { params: { scope: 'part-request-alerts' }, headers: this.headers() });
    if (!environment.features.demoTools) return manual;
    return forkJoin([manual, this.http.get<PartsRequestAlerts>(this.endpoint, { params: { scope: 'alerts' } })]
      .map(source => source.pipe(catchError(() => of({ approvals: [], denials: [] })))))
      .pipe(map(([real, demo]) => ({ approvals: [...real.approvals, ...demo.approvals], denials: [...real.denials, ...demo.denials] })));
  }

  acknowledgeDenial(id: string, manual = false) {
    return this.http.post<{ ok: boolean }>(manual ? this.jobPortalEndpoint : this.endpoint, {
      op: manual ? 'ack-part-request-denial' : 'acknowledge-denial', id
    }, {
      headers: { 'x-skip-action-toast': '1' }
    });
  }

  create(data: { id: string; jobId: string; lines: { sku: string; quantity: number }[]; urgency: Urgency; note: string }, shop?: string) {
    return this.post({ ...data, op: 'create' }, shop);
  }

  review(id: string, approve: boolean, note: string, shop?: string, manual = false) {
    const decision = approve ? 'approve' : 'deny';
    return manual
      ? this.http.post<PreviewRequest>(this.jobPortalEndpoint, { op: 'review-part-request', id, decision, note }, { headers: this.headers(shop) })
      : this.post({ op: 'review', id, decision, note }, shop);
  }

  getWorkfile(jobId: string, shop?: string) {
    return this.http.get<JobWorkfile>(this.jobPortalEndpoint, { params: { jobId }, headers: this.headers(shop) });
  }

  myJobPartRequests(shop?: string) {
    return this.http.get<PreviewRequest[]>(this.jobPortalEndpoint, { params: { scope: 'my-part-requests' }, headers: this.headers(shop) });
  }

  requestJobParts(data: { id: string; jobId: string; lines: RequestedJobPart[]; urgency: Urgency; note: string }, shop?: string) {
    return this.http.post<PreviewRequest>(this.jobPortalEndpoint, { ...data, op: 'request-parts' }, { headers: this.headers(shop) });
  }

  jobPhotoUrl(jobId: string, photoId: string, shop: string): string {
    return this.jobPortalEndpoint + '?' + new URLSearchParams({ jobId, photoId, tenantId: shop });
  }

  getJobPhoto(jobId: string, photoId: string, shop: string) {
    return this.http.get(this.jobPhotoUrl(jobId, photoId, shop), { responseType: 'blob', headers: this.headers(shop) });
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
