import type { Vehicle } from './exodus-storefront.models';

const cartKey = 'exodus.checkout.cart.v1';
const referenceKey = 'exodus.checkout.reference.v1';

export type CheckoutCartLine = {
  id: string;
  name: string;
  sku: string;
  price: number;
  quantity: number;
  vehicle: Vehicle | null;
};

export function checkoutCart(): CheckoutCartLine[] {
  try {
    const stored: unknown = JSON.parse(sessionStorage.getItem(cartKey) || '[]');
    return Array.isArray(stored) ? stored.filter(item =>
      item && typeof item.id === 'string' && Number.isSafeInteger(item.price) && Number.isInteger(item.quantity)) : [];
  } catch {
    return [];
  }
}

export function saveCheckoutCart(cart: CheckoutCartLine[]): void {
  try { sessionStorage.setItem(cartKey, JSON.stringify(cart)); } catch {}
}

export function checkoutReference(): string {
  try { return sessionStorage.getItem(referenceKey) || ''; } catch { return ''; }
}

export function saveCheckoutReference(reference: string): void {
  try {
    if (reference) sessionStorage.setItem(referenceKey, reference);
    else sessionStorage.removeItem(referenceKey);
  } catch {}
}
