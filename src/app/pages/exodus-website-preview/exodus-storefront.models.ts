export type Vehicle = { year: string; make: string; model: string };

export type FitmentApplication = { from: number; through: number; make: string; model: string };

export type StorefrontForm = { buttonLabel: string; confirmation: string; includeBudget: boolean };
export type StorefrontSale = { price: number; startsOn: string; endsOn: string };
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
  unit: string;
  photo: string;
  spec: string;
  universal: boolean;
  description: string;
  applications: FitmentApplication[];
};

export type StorefrontListing = Omit<StorefrontProduct, 'regularPrice'> & { published: boolean; sale?: StorefrontSale };
