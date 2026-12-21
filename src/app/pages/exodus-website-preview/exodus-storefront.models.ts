export type Vehicle = { year: string; make: string; model: string };

export type FitmentApplication = { from: number; through: number; make: string; model: string };

export type StorefrontForm = { buttonLabel: string; confirmation: string; includeBudget: boolean };
export type WebsiteSettings = {
  enabled: boolean;
  domain: string;
  activeDomain: string;
  temporaryUrl: string;
  websiteUrl: string;
  hostingTarget: string;
  ownershipRecord: { name: string; value: string } | null;
  checks: { ownership: boolean; routing: boolean; https: boolean; checkedAt: string };
};
export type StorefrontSale = { price: number; startsOn: string; endsOn: string };
export const productFilterAttributes = [
  { key: 'liftHeight', label: 'Lift height', example: '2.5 in' },
  { key: 'lugPattern', label: 'Lug pattern', example: '6 × 139.7' },
  { key: 'size', label: 'Size', example: '17 × 8.5 in' },
  { key: 'offset', label: 'Offset', example: '+25 mm' },
] as const;
export type ProductFilterAttributes = Partial<Record<(typeof productFilterAttributes)[number]['key'], string>>;
export type ShippingRate = { id: string; name: string; amount: number };
export type ShippingRateRule = ShippingRate & { enabled: boolean; prefixes: string[]; revision?: string };

export type StorefrontProduct = {
  id: string;
  name: string;
  brand: string;
  sku: string;
  category: string;
  price: number | null;
  regularPrice?: number;
  shippingEligible?: boolean;
  availability?: 'In stock' | 'Out of stock';
  filterAttributes?: ProductFilterAttributes;
  unit: string;
  photo: string;
  spec: string;
  universal: boolean;
  description: string;
  applications: FitmentApplication[];
};

export type StorefrontListing = Omit<StorefrontProduct, 'regularPrice'> & { published: boolean; sale?: StorefrontSale };
