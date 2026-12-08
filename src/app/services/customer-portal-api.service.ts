import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { firstValueFrom, timeout } from 'rxjs';
import { InvoicesDataService } from './invoices-data.service';
import { TenantContextService } from './tenant-context.service';
import { environment } from '../../environments/environment';
import type { BusinessSocialLinks } from './business-profile.service';

type PortalLine = { description: string; quantity: number; total: number; subtotal?: number; unitPrice?: number };
export type PortalPayment = {
  kind: string; date: string; amount: number; reference?: string;
  method?: string; invoiceCredit?: number; retainedFee?: number;
};
export type PortalActivity = { at: string; label: string; stepId?: string; paymentIndex?: number };
export type PortalVisitStep = {
  id: string; label: string; icon: string; description: string; at: string;
  state: 'complete' | 'current' | 'upcoming' | 'closed' | 'due'; events: PortalActivity[];
};
export type PortalDocument = {
  id: string; number: string; total: number; lines: PortalLine[];
  subtotal?: number; tax?: number; note?: string; issuedAt?: string;
};
export type PortalPhoto = { id: string; sharedAt: string };
export type PhotoVisit = { id: string; number: string; vehicle: string };
export type JobPhoto = { id: string; name: string; uploadedAt: string };
export type JobPhotoOptions = {
  upload: { jobId: string; jobNumber: string; relatedWorkItemId: string };
  photos: JobPhoto[];
};
export type CustomerVisit = {
  businessName: string;
  businessLogoUrl?: string;
  businessContact?: { address: string; phone: string; email: string };
  socialLinks?: BusinessSocialLinks;
  customerName: string;
  vehicle: string;
  progress: string;
  status: 'active' | 'read-only';
  expiresAt: string;
  appointment: { start: string; end: string; timeZone: string; calendarFile?: string } | null;
  activity: PortalActivity[];
  timeline: PortalVisitStep[];
  quote: (PortalDocument & { stage: string; canRespond: boolean; hasEstimatedLabor?: boolean }) | null;
  invoice: (PortalDocument & { balance: number; dueDate: string; canPay: boolean; returnCredit?: number }) | null;
  payments: PortalPayment[];
  photos?: PortalPhoto[];
};

type PortalAccess = {
  status: 'active' | 'read-only' | 'expired' | 'revoked';
  expiresAt: string;
  path?: string;
};

@Injectable({ providedIn: 'root' })
export class CustomerPortalApi {
  private readonly http = inject(HttpClient);
  private readonly documents = inject(InvoicesDataService);
  private readonly tenant = inject(TenantContextService);

  read(tenantId: string, token: string) {
    return firstValueFrom(this.http.get<CustomerVisit>('/api/customer-portal', {
      headers: { 'x-tenant-id': tenantId, 'x-visit-token': token, 'x-skip-action-toast': '1' }
    }).pipe(timeout(15_000)));
  }

  readPhoto(tenantId: string, token: string, photoId: string) {
    return this.http.get('/api/customer-portal', {
      params: { photoId }, responseType: 'blob',
      headers: { 'x-tenant-id': tenantId, 'x-visit-token': token, 'x-skip-action-toast': '1' }
    });
  }

  photoVisits(expectedCustomerId: string) {
    return this.photoAction<{ visits: PhotoVisit[] }>({ action: 'photo-options', expectedCustomerId });
  }

  photoOptions(expectedCustomerId: string, documentId: string) {
    return this.photoAction<JobPhotoOptions>({ action: 'photo-options', expectedCustomerId, documentId });
  }

  sharePhotos(expectedCustomerId: string, documentId: string, photoIds: string[]) {
    return this.photoAction<{ path: string }>({ action: 'share-photos', expectedCustomerId, documentId, photoIds });
  }

  private photoAction<T>(payload: Record<string, unknown>) {
    return firstValueFrom(this.http.post<T>('/api/customer-portal', payload, {
      headers: { 'x-tenant-id': this.tenant.tenantId(), 'x-skip-action-toast': '1' }
    }));
  }

  async manage(documentId: string, action: 'issue' | 'rotate' | 'revoke', expectedCustomerId?: string): Promise<PortalAccess> {
    const tenantId = this.tenant.tenantId();
    if (action !== 'revoke') await this.documents.waitForSharedDocument(documentId);
    return firstValueFrom(this.http.post<PortalAccess>('/api/customer-portal', { documentId, action, expectedCustomerId }, {
      headers: { 'x-tenant-id': tenantId, 'x-skip-action-toast': '1' }
    }));
  }

  shareUrl(path: string): string {
    return new URL(path, environment.publicAppUrl || window.location.origin).href;
  }

  async issueLink(documentId: string): Promise<string> {
    const access = await this.manage(documentId, 'issue');
    if (!access.path) throw new Error('Create a new customer portal link from the document before sharing this visit.');
    return access.path;
  }

  async appointmentUrl(workItemId: string | undefined): Promise<string> {
    if (!workItemId) return '';
    try {
      const access = await firstValueFrom(this.http.post<PortalAccess>('/api/customer-portal', {
        workItemId, action: 'issue'
      }, { headers: { 'x-skip-action-toast': '1' } }));
      return access.path ? new URL(access.path, window.location.origin).href : '';
    } catch {
      return '';
    }
  }
}
