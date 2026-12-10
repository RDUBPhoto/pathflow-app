import { DatePipe } from '@angular/common';
import { Component, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { ExodusOrdersService, ShipmentDraft, StorefrontOrderDetail, storefrontOrderError, storefrontOrderMoney, storefrontOrderStatus } from '../../services/exodus-orders.service';
import { TrailBlock } from '../../ui/trail-loader';

@Component({
  selector: 'app-exodus-storefront-order-detail',
  standalone: true,
  imports: [DatePipe, FormsModule, RouterLink, TrailBlock],
  templateUrl: './exodus-storefront-order-detail.component.html',
  styles: [`
    :host { display: block; }
    .details-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 21rem), 1fr)); gap: 1rem; }
    .states, .totals { display: grid; grid-template-columns: auto 1fr; column-gap: 1rem; }
    .totals dd { text-align: end; }
  `]
})
export default class ExodusStorefrontOrderDetailComponent {
  private readonly route = inject(ActivatedRoute);
  private readonly api = inject(ExodusOrdersService);
  private loadVersion = 0;
  readonly order = signal<StorefrontOrderDetail | null>(null);
  readonly loading = signal(true);
  readonly error = signal('');
  readonly readError = signal('');
  readonly testActionPending = signal(false);
  readonly testActionError = signal('');
  readonly shipmentSaving = signal(false);
  readonly shipmentError = signal('');
  readonly shipmentNotice = signal('');
  shipmentDraft?: ShipmentDraft;
  readonly formatMoney = storefrontOrderMoney;
  readonly formatStatus = storefrontOrderStatus;

  constructor() {
    this.route.paramMap.pipe(takeUntilDestroyed()).subscribe(() => void this.load());
  }

  async load(): Promise<void> {
    const version = ++this.loadVersion;
    const id = this.route.snapshot.paramMap.get('orderId') ?? '';
    this.loading.set(true);
    this.error.set('');
    this.readError.set('');
    this.testActionError.set('');
    this.shipmentDraft = undefined;
    this.shipmentError.set('');
    this.shipmentNotice.set('');
    try {
      const { order } = await this.api.detail(id);
      if (version !== this.loadVersion) return;
      this.order.set(order);
      if (order.isNew) void this.markRead(order);
    } catch (error) {
      if (version === this.loadVersion) this.error.set(storefrontOrderError(error, 'The order could not be loaded.'));
    } finally {
      if (version === this.loadVersion) this.loading.set(false);
    }
  }

  async markRead(order: StorefrontOrderDetail): Promise<void> {
    this.readError.set('');
    try {
      await this.api.markRead(order.id);
    } catch {
      if (this.order()?.id === order.id) this.readError.set('The order is open, but its new-order badge could not be cleared.');
    }
  }

  async updateTestOrder(order: StorefrontOrderDetail, action: 'release-test-stock' | 'record-test-receipt'): Promise<void> {
    if (this.testActionPending()) return;
    this.testActionPending.set(true);
    this.testActionError.set('');
    try {
      await this.api.updateTestOrder(order.id, action);
      if (this.order()?.id === order.id) await this.load();
    } catch (error) {
      if (this.order()?.id === order.id) this.testActionError.set(storefrontOrderError(error, 'The test order could not be updated.'));
    } finally {
      this.testActionPending.set(false);
    }
  }

  editShipment(shipment?: StorefrontOrderDetail['shipments'][number]): void {
    this.shipmentError.set('');
    this.shipmentNotice.set('');
    this.shipmentDraft = shipment?.id ? {
      ...shipment, id: shipment.id, estimatedDelivery: shipment.estimatedDelivery.slice(0, 10)
    } : {
      id: crypto.randomUUID(), carrier: '', trackingNumber: '', trackingUrl: '', status: 'label-created', estimatedDelivery: ''
    };
  }

  async saveShipment(order: StorefrontOrderDetail): Promise<void> {
    if (!this.shipmentDraft || this.shipmentSaving()) return;
    this.shipmentSaving.set(true);
    this.shipmentError.set('');
    this.shipmentNotice.set('');
    const version = this.loadVersion;
    try {
      const saved = await this.api.saveShipment(order.id, this.shipmentDraft);
      if (version !== this.loadVersion) return;
      this.order.set(saved.order);
      this.shipmentDraft = undefined;
      this.shipmentNotice.set('Tracking saved.');
    } catch (error) {
      if (version === this.loadVersion) this.shipmentError.set(storefrontOrderError(error, 'Tracking could not be saved.'));
    } finally {
      this.shipmentSaving.set(false);
    }
  }
}
