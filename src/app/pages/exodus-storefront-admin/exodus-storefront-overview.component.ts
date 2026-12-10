import { CurrencyPipe, DatePipe, DecimalPipe } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { Component, computed, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { firstValueFrom, timeout } from 'rxjs';
import { storefrontOrderError, storefrontOrderMoney, storefrontOrderStatus } from '../../services/exodus-orders.service';
import type { StorefrontOrder } from '../../services/exodus-orders.service';
import { TrailBlock } from '../../ui/trail-loader';

type WebsiteOverview = {
  visitors: number;
  pageViews: number;
  paidSalesMinor: number;
  orderCount: number;
  testOrderCount: number;
  quoteRequests: number;
  dailyViews: { day: string; views: number }[];
  topPages: { page: string; label: string; views: number }[];
  recentOrders: StorefrontOrder[];
};

@Component({
  selector: 'app-exodus-storefront-overview',
  imports: [CurrencyPipe, DatePipe, DecimalPipe, RouterLink, TrailBlock],
  templateUrl: './exodus-storefront-overview.component.html',
  styleUrl: './exodus-storefront-overview.component.scss'
})
export default class ExodusStorefrontOverviewComponent {
  private readonly http = inject(HttpClient);
  readonly days = signal(30);
  readonly loading = signal(true);
  readonly error = signal('');
  readonly data = signal<WebsiteOverview | null>(null);
  readonly peakDailyViews = computed(() => Math.max(1, ...(this.data()?.dailyViews.map(day => day.views) ?? [])));
  readonly formatMoney = storefrontOrderMoney;
  readonly formatStatus = storefrontOrderStatus;
  private readonly orderDate = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'America/Chicago' });

  constructor() { void this.load(); }

  formatDate(value: string): string { return this.orderDate.format(new Date(value)); }

  setRange(value: string): void {
    this.days.set(Number(value));
    void this.load();
  }

  async load(): Promise<void> {
    this.loading.set(true);
    this.error.set('');
    try {
      const data = await firstValueFrom(this.http.get<WebsiteOverview>('/api/exodus-storefront/admin', {
        params: { section: 'overview', days: this.days() }
      }).pipe(timeout(15_000)));
      this.data.set(data);
    } catch (error) {
      this.data.set(null);
      this.error.set(storefrontOrderError(error, 'Website activity could not be loaded.'));
    } finally {
      this.loading.set(false);
    }
  }
}
