import { DatePipe } from '@angular/common';
import { Component, effect, inject, signal, untracked } from '@angular/core';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { ExodusOrdersService, StorefrontOrder, storefrontOrderError, storefrontOrderMoney, storefrontOrderStatus } from '../../services/exodus-orders.service';
import { TrailBlock } from '../../ui/trail-loader';

@Component({
  selector: 'app-exodus-storefront-orders',
  standalone: true,
  imports: [DatePipe, RouterLink, TrailBlock],
  template: `
    <ng-container [trailBlock]="loading()" trailLabel="Loading orders…"></ng-container>

    <section class="card" aria-labelledby="orders-heading">
      <header class="card-header justify-content-between">
        <h2 class="card-title" id="orders-heading">Orders</h2>
        <button type="button" class="btn btn-outline-secondary btn-sm" [disabled]="loading()" (click)="load()">Refresh</button>
      </header>
      @if (!loading() && error()) {
        <div class="card-body">
          <p class="alert alert-warning" role="alert">{{ error() }}</p>
          <button type="button" class="btn btn-outline-primary" (click)="load()">Try again</button>
        </div>
      } @else if (!loading() && orders().length === 0) {
        <div class="card-body">
          <h3 class="mb-1">No website orders yet</h3>
          <p class="text-secondary mb-0">Purchases made on the website will appear here.</p>
        </div>
      } @else if (!loading()) {
        <div class="table-responsive">
          <table class="table table-vcenter card-table">
            <thead>
              <tr>
                <th scope="col">Order</th>
                <th scope="col">Placed</th>
                <th scope="col">Customer</th>
                <th scope="col" class="text-end">Total</th>
                <th scope="col">Status</th>
                <th scope="col">Payment</th>
                <th scope="col">Fulfillment</th>
              </tr>
            </thead>
            <tbody>
              @for (order of orders(); track order.id) {
                <tr class="order-row" (click)="openOrder(order.id)">
                  <th scope="row">
                    <a [routerLink]="[order.id]" (click)="$event.stopPropagation()">{{ order.number }}</a>
                    @if (order.isTest) { <span class="badge bg-yellow-lt ms-2">Test</span> }
                    @if (order.isNew) { <span class="badge bg-red text-white ms-2">New</span> }
                  </th>
                  <td>{{ order.placedAt | date:'mediumDate' }}</td>
                  <td>{{ order.customerName || '—' }}</td>
                  <td class="text-end">{{ formatMoney(order.totalMinor, order.currency) }}</td>
                  <td>{{ formatStatus(order.status) }}</td>
                  <td>{{ formatStatus(order.paymentStatus) }}</td>
                  <td>{{ formatStatus(order.fulfillmentStatus) }}</td>
                </tr>
              }
            </tbody>
          </table>
        </div>
      }
    </section>
  `,
  styles: [`
    .order-row { cursor: pointer; }
    .order-row:hover, .order-row:focus-within { background: var(--tblr-bg-surface-secondary, #f6f8fb); }
  `]
})
export default class ExodusStorefrontOrdersComponent {
  private readonly api = inject(ExodusOrdersService);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private loadVersion = 0;
  readonly formatMoney = storefrontOrderMoney;
  readonly formatStatus = storefrontOrderStatus;
  readonly orders = signal<StorefrontOrder[]>([]);
  readonly loading = signal(true);
  readonly error = signal('');

  constructor() {
    effect(() => {
      this.api.unreadCount();
      untracked(() => void this.load());
    });
  }

  async load(): Promise<void> {
    const version = ++this.loadVersion;
    this.loading.set(true);
    this.error.set('');
    try {
      const data = await this.api.list();
      if (version === this.loadVersion) this.orders.set(data.orders);
    } catch (error) {
      if (version === this.loadVersion) this.error.set(storefrontOrderError(error, 'Website orders could not be loaded.'));
    } finally {
      if (version === this.loadVersion) this.loading.set(false);
    }
  }

  openOrder(orderId: string): void {
    void this.router.navigate([orderId], { relativeTo: this.route });
  }
}
