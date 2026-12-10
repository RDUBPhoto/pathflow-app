import { CurrencyPipe } from '@angular/common';
import { Component, ElementRef, OnDestroy, ViewChild, computed, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { firstValueFrom, from, timeout } from 'rxjs';
import { TrailBlock } from '../../ui/trail-loader';
import { loadPaylynxTokenization, paylynxFieldStyles, type PaylynxCardForm } from '../invoice-payment/paylynx-tokenization';
import { checkoutCart, checkoutReference, saveCheckoutCart, saveCheckoutReference } from './exodus-checkout-cart';
import { recordStorefrontView } from './exodus-traffic';
import type { ShippingRate } from './exodus-storefront.models';

type CheckoutResult = {
  state?: 'paid' | 'declined' | 'pending' | 'not-submitted' | 'stock-unavailable' | 'price-changed' | 'shipping-unavailable';
  number?: string;
  totalMinor?: number;
  subtotalMinor?: number;
  discountMinor?: number;
  promoCode?: string;
  itemPrices?: { id: string; price: number }[];
  deliveryMethod?: string;
  shippingRateName?: string;
  shippingEligible?: boolean;
  shippingRates?: ShippingRate[];
  shippingRateId?: string;
  currency?: string;
  receiptRecorded?: boolean;
  error?: string;
};

const endpoint = '/api/exodus-storefront/checkout';

@Component({
  selector: 'app-exodus-checkout',
  standalone: true,
  imports: [CurrencyPipe, FormsModule, RouterLink, TrailBlock],
  templateUrl: './exodus-checkout.component.html',
  styleUrl: './exodus-checkout.component.scss'
})
export default class ExodusCheckoutComponent implements OnDestroy {
  readonly cart = signal(checkoutCart());
  readonly subtotal = computed(() => this.cart().reduce((sum, item) => sum + item.price * item.quantity, 0));
  readonly discount = signal(0);
  readonly delivery = signal<'pickup' | 'ship'>('pickup');
  readonly shippingEligible = signal(false);
  readonly shippingRates = signal<ShippingRate[]>([]);
  readonly shippingRateId = signal('');
  readonly shippingRatesLoaded = signal(false);
  readonly checkingRates = signal(false);
  readonly shippingError = signal('');
  readonly selectedShippingRate = computed(() => this.shippingRates().find(rate => rate.id === this.shippingRateId()));
  readonly deliveryReady = computed(() => this.delivery() === 'pickup' || !!this.selectedShippingRate());
  readonly shippingMinor = computed(() => this.delivery() === 'ship' ? this.selectedShippingRate()?.amount ?? 0 : 0);
  readonly total = computed(() => this.subtotal() - this.discount() + this.shippingMinor());
  shippingZip = '';
  readonly shippingAddress = { line1: '', line2: '', city: '', region: '' };
  readonly priceNotice = signal('');
  readonly applyingPromo = signal(false);
  readonly appliedPromo = signal('');
  readonly promoError = signal('');
  promoInput = '';
  readonly loading = signal(true);
  readonly available = signal(false);
  readonly cardReady = signal(false);
  readonly saving = signal(false);
  readonly pending = signal(false);
  readonly order = signal<CheckoutResult | null>(null);
  readonly error = signal('');
  readonly cardError = signal('');
  readonly showCard = computed(() =>
    this.available() && !!this.cart().length && this.deliveryReady() && this.total() > 0 && !this.order() && !this.pending()
  );
  private requestId = checkoutReference();
  private tokenizationKey = '';
  private target?: HTMLElement;
  private hostedForm?: PaylynxCardForm;
  private readyTimer?: ReturnType<typeof setTimeout>;

  @ViewChild('cardFields')
  set cardFields(element: ElementRef<HTMLElement> | undefined) {
    this.destroyCard();
    this.target = element?.nativeElement;
    if (this.target) void this.mountCard(this.target);
  }

  constructor() {
    recordStorefrontView('checkout');
    void this.load();
  }

  ngOnDestroy(): void { this.destroyCard(); }

  private async load(): Promise<void> {
    try {
      if (this.requestId) await this.checkStatus();
      if (this.order()) return;
      const response = await fetch(endpoint, { credentials: 'omit', signal: AbortSignal.timeout(15_000) });
      if (response.ok) {
        const config = await response.json() as { enabled: boolean; tokenizationKey?: string };
        this.tokenizationKey = config.tokenizationKey || '';
        if (!config.enabled || !this.tokenizationKey) return;
        if (this.cart().length && !this.pending()) {
          const pricing = await this.submit({ action: 'price', cart: this.cartRequest });
          if (pricing.error) {
            this.error.set(pricing.error);
            return;
          }
          this.updatePrices(pricing);
        }
        this.available.set(true);
      }
    } catch {
      this.error.set('Test checkout could not be loaded. Refresh to try again.');
    } finally {
      this.loading.set(false);
    }
  }

  private destroyCard(): void {
    this.target = undefined;
    clearTimeout(this.readyTimer);
    this.hostedForm?.destroy();
    this.hostedForm = undefined;
    this.cardReady.set(false);
  }

  private async mountCard(target: HTMLElement): Promise<void> {
    this.cardError.set('');
    try {
      const sdk = await loadPaylynxTokenization('test');
      if (target !== this.target) return;
      const compact = target.clientWidth < 450;
      target.style.height = compact ? '274px' : '183px';
      this.hostedForm = new sdk(this.tokenizationKey, {
        target, showZip: true, showFieldErrors: true, styles: paylynxFieldStyles(false, compact, '#fff')
      });
      this.readyTimer = setTimeout(() => this.cardError.set('The secure card fields could not load. Refresh to try again.'), 15_000);
      this.hostedForm.on('ready', () => {
        if (target !== this.target) return;
        clearTimeout(this.readyTimer);
        this.cardReady.set(true);
        this.cardError.set('');
      });
    } catch {
      if (target === this.target) this.cardError.set('The secure card fields could not load. Refresh to try again.');
    }
  }

  get hasUnappliedCode(): boolean { return this.promoInput.trim().toUpperCase() !== this.appliedPromo(); }

  private get cartRequest() {
    return this.cart().map(({ id, quantity, vehicle, price }) => ({ id, quantity, vehicle, expectedUnitPriceMinor: price }));
  }

  chooseDelivery(method: 'pickup' | 'ship'): void {
    this.delivery.set(method);
    this.setShippingZip(this.shippingZip);
  }

  setShippingZip(zip: string): void {
    this.shippingZip = zip;
    this.shippingRatesLoaded.set(false);
    this.shippingRates.set([]);
    this.shippingRateId.set('');
    this.shippingError.set('');
  }

  private get deliveryRequest() {
    return this.delivery() === 'ship' && this.shippingRatesLoaded()
      ? { postalCode: this.shippingZip, shippingRateId: this.shippingRateId() }
      : {};
  }

  async lookupShippingRates(): Promise<void> {
    if (this.checkingRates() || this.saving() || this.applyingPromo() || !/^\d{5}$/.test(this.shippingZip)) return;
    this.checkingRates.set(true);
    this.shippingError.set('');
    try {
      const result = await this.submit({
        action: 'price', cart: this.cartRequest, postalCode: this.shippingZip, promoCode: this.appliedPromo()
      });
      if (result.error) throw new Error(result.error);
      const promoInput = this.promoInput;
      this.updatePrices(result);
      this.promoInput = promoInput;
      this.shippingRatesLoaded.set(true);
    } catch (error) {
      this.shippingError.set(error instanceof Error && error.name === 'Error' ? error.message : 'Shipping rates could not be loaded. Try again.');
    } finally {
      this.checkingRates.set(false);
    }
  }

  private updatePrices(result: CheckoutResult): void {
    if (result.discountMinor == null || !result.itemPrices) {
      throw new Error('Current prices could not be verified. Try again.');
    }
    const prices = new Map(result.itemPrices.map(({ id, price }) => [id, price]));
    const cart = this.cart();
    const priced = cart.map(item => {
      const price = prices.get(item.id);
      if (price == null) throw new Error('Current prices could not be verified. Try again.');
      return { ...item, price };
    });
    if (cart.some((item, index) => item.price !== priced[index].price)) {
      this.cart.set(priced);
      saveCheckoutCart(priced);
      this.priceNotice.set('Prices updated. Review the order summary before paying.');
    }
    this.discount.set(result.discountMinor);
    this.appliedPromo.set(result.promoCode || '');
    this.promoInput = this.appliedPromo();
    this.shippingEligible.set(result.shippingEligible === true);
    this.shippingRates.set(result.shippingRates ?? []);
    this.shippingRateId.set(result.shippingRateId ?? '');
  }

  async applyPromo(code = this.promoInput.trim()): Promise<void> {
    if (this.saving() || this.applyingPromo() || this.checkingRates()) return;
    this.applyingPromo.set(true);
    this.promoError.set('');
    this.error.set('');
    try {
      const result = await this.submit({ action: 'price', cart: this.cartRequest, promoCode: code, ...this.deliveryRequest });
      if (result.state === 'shipping-unavailable') {
        this.updatePrices(result);
        this.shippingError.set(result.error || 'Choose another shipping option.');
        return;
      }
      if (result.error) throw new Error(result.error);
      this.updatePrices(result);
    } catch (error) {
      if (!code) {
        this.appliedPromo.set('');
        this.promoInput = '';
        this.discount.set(0);
      }
      this.promoError.set(error instanceof Error && error.name === 'Error' ? error.message : 'The code could not be checked. Try again.');
    } finally {
      this.applyingPromo.set(false);
    }
  }

  async pay(name: string, email: string): Promise<void> {
    if (this.saving() || this.pending() || this.applyingPromo() || this.checkingRates() || !this.deliveryReady() || this.hasUnappliedCode ||
        this.total() > 0 && (!this.cardReady() || !this.hostedForm)) return;
    this.saving.set(true);
    this.error.set('');
    let sent = false;
    try {
      const card = this.total() > 0 && this.hostedForm
        ? await firstValueFrom(from(this.hostedForm.getNonceToken()).pipe(timeout(15_000))) : null;
      if (this.total() > 0 && !card?.nonce) throw new Error('Missing nonce');
      this.requestId ||= crypto.randomUUID();
      saveCheckoutReference(this.requestId);
      sent = true;
      const result = await this.submit({
        action: 'pay', name, email, expectedTotalMinor: this.total(), promoCode: this.appliedPromo(),
        cart: this.cartRequest, expectedShippingMinor: this.shippingMinor(), ...this.deliveryRequest,
        ...(this.delivery() === 'ship' ? { shippingAddress: this.shippingAddress } : {}),
        ...(card ? {
          source: 'nonce-' + card.nonce, expiryMonth: Number(card.expiryMonth),
          expiryYear: Number(card.expiryYear), billingZip: card.avsZip
        } : {})
      });
      this.applyResult(result);
    } catch {
      if (sent) {
        this.pending.set(true);
        this.error.set('Payment could not be confirmed. Check status before trying again.');
      } else {
        this.error.set('Check the test card details and try again.');
      }
    } finally {
      this.saving.set(false);
    }
  }

  async checkStatus(): Promise<void> {
    if (!this.requestId || this.saving()) return;
    this.saving.set(true);
    this.error.set('');
    try {
      const result = await this.submit({ action: 'status' });
      if (!result.state) throw new Error('Missing payment status');
      this.applyResult(result);
    } catch {
      this.pending.set(true);
      this.error.set('Payment status is temporarily unavailable. Check again in a moment.');
    } finally {
      this.saving.set(false);
    }
  }

  private async submit(body: object): Promise<CheckoutResult> {
    const response = await fetch(endpoint, {
      method: 'POST',
      credentials: 'omit',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...body, requestId: this.requestId }),
      signal: AbortSignal.timeout(25_000)
    });
    return await response.json() as CheckoutResult;
  }

  private applyResult(result: CheckoutResult): void {
    this.pending.set(result.state === 'pending');
    if (result.state === 'paid') {
      saveCheckoutCart([]);
      this.order.set(result);
      return;
    }
    if (result.state === 'price-changed') {
      this.clearReference();
      this.updatePrices(result);
      this.priceNotice.set(result.error || 'Prices updated. Review the order summary before paying.');
      return;
    }
    if (result.state === 'shipping-unavailable') {
      this.clearReference();
      this.updatePrices(result);
      this.shippingError.set(result.error || 'Choose another shipping option.');
      return;
    }
    if (result.state === 'declined' || result.state === 'stock-unavailable') {
      this.clearReference();
    }
    if (result.state !== 'not-submitted') this.error.set(result.error || 'Checkout could not be completed. Try again.');
  }

  clearReference(): void {
    this.requestId = '';
    saveCheckoutReference('');
  }
}
