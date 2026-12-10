import { CurrencyPipe, DecimalPipe } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { storefrontOrderError } from '../../services/exodus-orders.service';
import { TrailBlock } from '../../ui/trail-loader';

type Promotion = {
  code: string;
  type: 'percentage' | 'fixed';
  amount: number;
  startsOn: string;
  endsOn: string;
  enabled: boolean;
};

const endpoint = '/api/exodus-storefront/admin';

@Component({
  selector: 'app-exodus-storefront-promotions',
  standalone: true,
  imports: [FormsModule, CurrencyPipe, DecimalPipe, TrailBlock],
  templateUrl: './exodus-storefront-promotions.component.html',
  styles: [`
    :host { display: block; }
    .promo-layout { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 22rem), 1fr)); align-items: start; gap: 1rem; }
    .promo-fields { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: .75rem; }
  `]
})
export default class ExodusStorefrontPromotionsComponent {
  private readonly http = inject(HttpClient);
  readonly promotions = signal<Promotion[]>([]);
  readonly loading = signal(true);
  readonly saving = signal(false);
  readonly error = signal('');
  readonly notice = signal('');
  draft?: Promotion;
  editing = false;
  amount: number | null = null;

  constructor() { void this.load(); }

  async load(): Promise<void> {
    this.loading.set(true);
    this.error.set('');
    try {
      const result = await firstValueFrom(this.http.get<{ promotions: Promotion[] }>(endpoint, { params: { section: 'promotions' } }));
      this.promotions.set(result.promotions);
    } catch (error) {
      this.error.set(storefrontOrderError(error, 'Promotions could not be loaded.'));
    } finally {
      this.loading.set(false);
    }
  }

  create(): void {
    this.error.set('');
    this.notice.set('');
    this.draft = { code: '', type: 'percentage', amount: 0, startsOn: '', endsOn: '', enabled: true };
    this.amount = null;
    this.editing = false;
  }

  edit(promotion: Promotion): void {
    this.error.set('');
    this.notice.set('');
    this.draft = { ...promotion };
    this.amount = promotion.amount / 100;
    this.editing = true;
  }

  async save(): Promise<void> {
    if (!this.draft || this.amount === null || this.saving()) return;
    this.saving.set(true);
    this.error.set('');
    this.notice.set('');
    try {
      const body = { action: 'save-promotion', ...this.draft, amount: Math.round(this.amount * 100), editing: this.editing };
      const { promotion } = await firstValueFrom(this.http.post<{ promotion: Promotion }>(endpoint, body));
      this.promotions.update(promotions => [...promotions.filter(item => item.code !== promotion.code), promotion]
        .sort((first, second) => first.code.localeCompare(second.code)));
      this.edit(promotion);
      this.notice.set('Promo code saved.');
    } catch (error) {
      this.error.set(storefrontOrderError(error, 'The promo code could not be saved.'));
    } finally {
      this.saving.set(false);
    }
  }
}
