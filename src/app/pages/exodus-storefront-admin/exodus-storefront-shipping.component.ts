import { CurrencyPipe } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { storefrontOrderError } from '../../services/exodus-orders.service';
import { TrailBlock } from '../../ui/trail-loader';
import type { ShippingRateRule } from '../exodus-website-preview/exodus-storefront.models';

const endpoint = '/api/exodus-storefront/admin';

@Component({
  selector: 'app-exodus-storefront-shipping',
  standalone: true,
  imports: [FormsModule, CurrencyPipe, TrailBlock],
  templateUrl: './exodus-storefront-shipping.component.html',
  styles: [`
    :host { display: block; }
    .shipping-layout { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 23rem), 1fr)); align-items: start; gap: 1rem; }
    .zip-prefixes { overflow-wrap: anywhere; max-width: 28rem; }
  `]
})
export default class ExodusStorefrontShippingComponent {
  private readonly http = inject(HttpClient);
  readonly rates = signal<ShippingRateRule[]>([]);
  readonly loading = signal(true);
  readonly loadError = signal('');
  readonly saving = signal(false);
  readonly error = signal('');
  readonly notice = signal('');
  draft?: ShippingRateRule;
  amount: number | null = null;
  prefixes = '';

  constructor() { void this.load(); }

  async load(): Promise<void> {
    this.loading.set(true);
    this.loadError.set('');
    try {
      const { rates } = await firstValueFrom(this.http.get<{ rates: ShippingRateRule[] }>(endpoint, { params: { section: 'shipping' } }));
      this.rates.set(rates);
    } catch (error) {
      this.loadError.set(storefrontOrderError(error, 'Shipping rates could not be loaded.'));
    } finally {
      this.loading.set(false);
    }
  }

  create(): void {
    this.edit({ id: crypto.randomUUID(), name: '', amount: 0, prefixes: [], enabled: false });
    this.amount = null;
  }

  edit(rate: ShippingRateRule): void {
    this.error.set('');
    this.notice.set('');
    this.draft = { ...rate };
    this.amount = rate.amount / 100;
    this.prefixes = rate.prefixes.join(', ');
  }

  async save(): Promise<void> {
    if (!this.draft || this.amount === null || this.saving()) return;
    this.saving.set(true);
    this.error.set('');
    this.notice.set('');
    try {
      const { rate } = await firstValueFrom(this.http.post<{ rate: ShippingRateRule }>(endpoint, {
        action: 'save-shipping-rate', ...this.draft, amount: Math.round(this.amount * 100),
        prefixes: this.prefixes.split(/[,\s]+/).filter(Boolean)
      }));
      this.rates.update(rates => [...rates.filter(item => item.id !== rate.id), rate]
        .sort((a, b) => a.name.localeCompare(b.name)));
      this.edit(rate);
      this.notice.set('Shipping rate saved.');
    } catch (error) {
      this.error.set(storefrontOrderError(error, 'The shipping rate could not be saved.'));
    } finally {
      this.saving.set(false);
    }
  }
}
