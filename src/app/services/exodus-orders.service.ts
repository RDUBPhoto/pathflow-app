import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Injectable, computed, inject } from '@angular/core';
import { toObservable, toSignal } from '@angular/core/rxjs-interop';
import { EMPTY, Subject, catchError, firstValueFrom, merge, of, startWith, switchMap, timer } from 'rxjs';
import { AuthService } from '../auth/auth.service';
import { TenantContextService } from './tenant-context.service';

const endpoint = '/api/exodus-storefront/admin';
type StorefrontSummary = {
  unreadCount: number;
  websiteUrl?: string;
  websiteEnabled?: boolean;
  ownerPreviewUrl?: string;
  editorPreviewAvailable?: boolean;
};

export type StorefrontOrder = {
  id: string;
  number: string;
  placedAt: string;
  customerName: string;
  totalMinor: number | null;
  currency: string;
  status: string;
  paymentStatus: string;
  fulfillmentStatus: string;
  isNew: boolean;
  isTest: boolean;
};

export type ShipmentDraft = {
  id: string;
  revision?: string;
  carrier: string;
  trackingNumber: string;
  status: string;
  trackingUrl: string;
  estimatedDelivery: string;
};

type StorefrontShipment = Omit<ShipmentDraft, 'id'> & { id?: string; vendorName: string };

export type StorefrontOrderDetail = StorefrontOrder & {
  customer: { email: string; phone: string };
  deliveryMethod: string;
  shippingRateName: string;
  shippingAddress: Record<'recipient' | 'line1' | 'line2' | 'city' | 'region' | 'postalCode' | 'country', string>;
  subtotalMinor: number | null;
  discountMinor: number | null;
  promoCode: string;
  transactionId: string;
  reservationState: string;
  receiptStatus: string;
  taxMinor: number | null;
  shippingMinor: number | null;
  lines: { name: string; sku: string; inventoryItemId: string; vehicle: string; quantity: number | null; totalMinor: number | null }[];
  canEditShipments: boolean;
  shipments: StorefrontShipment[];
  vendorOrders: { vendorName: string; orderNumber: string; status: string; orderUrl: string }[];
};

@Injectable({ providedIn: 'root' })
export class ExodusOrdersService {
  private readonly http = inject(HttpClient);
  private readonly auth = inject(AuthService);
  private readonly tenant = inject(TenantContextService);
  private readonly refresh = new Subject<void>();
  private readonly staffWorkspace = computed(() => {
    const user = this.auth.user();
    return user && (this.auth.isAdmin() || this.auth.isSuperAdmin()) ? [user.id, this.tenant.tenantId()].join('/') : '';
  });

  private readonly summary = toSignal(toObservable(this.staffWorkspace).pipe(
    switchMap(scope => {
      if (!scope) return of(null);
      return merge(timer(0, 30_000), this.refresh).pipe(
        switchMap(() => this.http.get<StorefrontSummary>(endpoint, { params: { section: 'order-count' } }).pipe(
          catchError(error => error.status === 404 || error.status === 403 ? of(null) : EMPTY)
        )),
        startWith(null)
      );
    })
  ), { initialValue: null });
  readonly available = computed(() => this.summary() !== null);
  readonly unreadCount = computed(() => this.summary()?.unreadCount ?? 0);
  readonly websiteUrl = computed(() => this.summary()?.websiteUrl ?? '/exodus');
  readonly websiteEnabled = computed(() => this.summary()?.websiteEnabled !== false);
  readonly ownerPreviewUrl = computed(() => this.summary()?.ownerPreviewUrl ?? '');
  readonly editorPreviewAvailable = computed(() => this.summary()?.editorPreviewAvailable === true);

  refreshSummary(): void { this.refresh.next(); }

  openEditorPreview(): Promise<{ url: string }> {
    return firstValueFrom(this.http.post<{ url: string }>(endpoint, { action: 'open-editor-preview' }));
  }

  list(): Promise<{ orders: StorefrontOrder[] }> {
    return firstValueFrom(this.http.get<{ orders: StorefrontOrder[] }>(endpoint, { params: { section: 'orders' } }));
  }

  detail(id: string): Promise<{ order: StorefrontOrderDetail }> {
    return firstValueFrom(this.http.get<{ order: StorefrontOrderDetail }>(endpoint, { params: { section: 'order', id } }));
  }

  async markRead(id: string): Promise<void> {
    await firstValueFrom(this.http.post(endpoint, { action: 'mark-order-read', id }));
    this.refreshSummary();
  }

  updateTestOrder(id: string, action: 'release-test-stock' | 'record-test-receipt'): Promise<unknown> {
    return firstValueFrom(this.http.post(endpoint, { action, id }));
  }

  saveShipment(id: string, shipment: ShipmentDraft): Promise<{ order: StorefrontOrderDetail }> {
    return firstValueFrom(this.http.post<{ order: StorefrontOrderDetail }>(endpoint, { action: 'save-shipment', id, shipment }));
  }
}

export function storefrontOrderError(error: unknown, fallback: string): string {
  return error instanceof HttpErrorResponse && typeof error.error?.error === 'string' ? error.error.error : fallback;
}

export function storefrontOrderStatus(value: string): string {
  return value ? (value[0].toUpperCase() + value.slice(1)).replace(/[-_]/g, ' ') : '—';
}

export function storefrontOrderMoney(value: number | null, currency: string): string {
  if (value === null || !currency) return '—';
  const formatter = new Intl.NumberFormat(undefined, { style: 'currency', currency });
  return formatter.format(value / 10 ** (formatter.resolvedOptions().maximumFractionDigits ?? 2));
}
