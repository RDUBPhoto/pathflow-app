import { CommonModule, DOCUMENT, Location } from '@angular/common';
import { A11yModule } from '@angular/cdk/a11y';
import { ChangeDetectorRef, Component, DestroyRef, HostListener, TemplateRef, computed, inject, signal, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { TrailBlock } from '../../ui/trail-loader';
import { checkoutCart, saveCheckoutCart } from './exodus-checkout-cart';
import { productFilterAttributes, type FitmentApplication, type StorefrontForm, type StorefrontProduct, type Vehicle } from './exodus-storefront.models';
import { recordStorefrontView } from './exodus-traffic';
import { storefrontPhotoSrc } from './exodus-product-photo';
import { ExodusProductCardOverflow } from './exodus-product-card-overflow.directive';
import { ExodusVideosComponent } from './exodus-videos.component';
import { ExodusSocialComponent } from './exodus-social.component';
import { ExodusDesignedPage, type PublishedSite } from './exodus-site-design';

type Screen = 'home' | 'shop' | 'product' | 'services' | 'builds' | 'operations';
type Product = {
  id: string; name: string; brand: string; sku: string; category: string;
  price: number | null; regularPrice?: number; unit: string; photo: string; models: string[]; spec: string; applications?: FitmentApplication[];
  filterAttributes?: StorefrontProduct['filterAttributes']; availability?: StorefrontProduct['availability'];
  universal?: boolean; review?: boolean; description: string; options: string[];
};
const catalogFacets = [
  { key: 'availability', label: 'Availability' }, { key: 'price', label: 'Price' }, { key: 'brand', label: 'Brand' },
  { key: 'make', label: 'Make' }, { key: 'model', label: 'Model' }, ...productFilterAttributes
] as const;
type FacetKey = Exclude<(typeof catalogFacets)[number]['key'], 'price'>;
type CatalogFacet = (typeof catalogFacets)[number] & { options: string[] };
type CartLine = { key: string; product: Product; option: string; price: number; qty: number; delivery: string; vehicle?: Vehicle | null };

const storefrontReadTimeoutMs = 15_000;

@Component({
  selector: 'app-exodus-website-preview',
  standalone: true,
  imports: [CommonModule, FormsModule, A11yModule, RouterLink, TrailBlock, ExodusProductCardOverflow, ExodusVideosComponent, ExodusSocialComponent, ExodusDesignedPage],
  templateUrl: './exodus-website-preview.component.html',
  styleUrls: [
    './exodus-website-preview.component.scss',
    './exodus-website-preview.commerce.scss',
    './exodus-website-preview.in-house.scss',
    './exodus-website-preview.theme-dialog.scss',
    './exodus-website-preview.operations.scss'
  ]
})
export default class ExodusWebsitePreviewComponent {
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly location = inject(Location);
  private readonly document = inject(DOCUMENT);
  private readonly destroyRef = inject(DestroyRef);
  private readonly changeDetector = inject(ChangeDetectorRef);
  private readonly reducedMotion = this.document.defaultView?.matchMedia('(prefers-reduced-motion: reduce)');
  readonly heroMotionAllowed = signal(this.reducedMotion?.matches !== true);
  readonly heroVideoPlaying = signal(false);
  readonly connected = this.route.snapshot.data['connectedWebsite'] === true;
  readonly websiteDisabled = signal(false);
  readonly sharedPreview = this.route.snapshot.data['sharedPreview'] === true;
  readonly siteDesign = signal<PublishedSite | null>(null);
  readonly designLoading = signal(false);
  private readonly studioHero = viewChild<TemplateRef<unknown>>('studioHero');
  private readonly studioVehicle = viewChild<TemplateRef<unknown>>('studioVehicle');
  private readonly studioVideos = viewChild<TemplateRef<unknown>>('studioVideos');
  private readonly studioSocial = viewChild<TemplateRef<unknown>>('studioSocial');
  private readonly studioShop = viewChild<TemplateRef<unknown>>('studioShop');
  private readonly studioProduct = viewChild<TemplateRef<unknown>>('studioProduct');
  readonly studioBlocks = computed(() => ({
    'hero-media': this.studioHero(), vehicle: this.studioVehicle(), videos: this.studioVideos(), social: this.studioSocial(),
    shop: this.studioShop(), product: this.studioProduct()
  }));
  customPage = '';
  private designRequest?: AbortController;
  screen: Screen = 'home';
  menuOpen = false;
  cartOpen = false;
  checkoutEnabled = false;
  cartError = '';
  quoteOpen = false;
  quoteComplete = false;
  quoteContext = '';
  quoteError = '';
  quoteSaving = false;
  quoteProductId = '';
  private quoteRequestId = '';
  catalogLoading = this.connected;
  catalogError = '';
  private readonly catalogProducts = signal<Product[]>([]);
  toast = '';
  readonly category = signal('All parts');
  readonly query = signal('');
  readonly sort = signal('featured');
  readonly minPrice = signal<number | null>(null);
  readonly maxPrice = signal<number | null>(null);
  readonly priceInvalid = computed(() => (this.minPrice() ?? 0) > (this.maxPrice() ?? Infinity));
  readonly selectedFacets = signal<Partial<Record<FacetKey, string[]>>>({});
  private readonly activeVehicle = signal<Vehicle | null>(null);
  get vehicle(): Vehicle | null { return this.activeVehicle(); }
  set vehicle(value: Vehicle | null) { this.activeVehicle.set(value); }
  draftVehicle: Vehicle = { year: '', make: '', model: '' };
  vehicleError = '';
  vehicleOpen = false;
  selectedProductId = 'trail-suspension';
  option = '';
  qty = 1;
  delivery = 'ship';
  cart: CartLine[] = [];
  operationsTab = 'Overview';
  leadButtonLabel = 'Send my build request';
  leadSuccessCopy = 'Thanks for reaching out. The Exodus team will be in touch.';
  includeBudget = true;
  readonly previewYears = ['2026', '2025', '2024', '2023', '2022', '2021', '2020', '2019', '2018'];
  readonly previewMakes = ['Jeep', 'Ford', 'Toyota'];
  readonly previewCategories = ['All parts', 'Suspension', 'Wheels & tires', 'Armor', 'Recovery', 'Drivetrain'];
  private readonly previewProducts: Product[] = [
    {
      id: 'trail-suspension', name: '2.5" Coil Spring Lift Kit', brand: 'TeraFlex', sku: '1354200',
      category: 'Suspension', price: 57999, unit: 'kit', photo: 'shop-lift.webp',
      models: ['Wrangler'], spec: 'Wrangler JL 4-door · shocks sold separately',
      options: ['Base kit', 'Ask about shocks'],
      description: 'Coil springs, sway bar links, bump stop extensions and hardware for a 2.5-inch lift. Ask the shop about shocks, caster correction and tire clearance for your Jeep.'
    },
    {
      id: 'summit-wheel', name: '305 NV Bronze Wheel', brand: 'Method Race Wheels', sku: 'MR30578550900',
      category: 'Wheels & tires', price: 32900, unit: 'wheel', photo: 'shop-wheel.webp',
      models: ['Wrangler', 'Gladiator'], spec: '17 × 8.5 in · 5 × 127 mm',
      options: ['17 × 8.5 in'],
      description: 'Bronze finish with a matte black lip. Confirm the bolt pattern, offset and brake clearance for the specific vehicle and wheel size.'
    },
    {
      id: 'trail-tire', name: 'Ridge Grappler', brand: 'Nitto', sku: 'DEMO-RIDGE',
      category: 'Wheels & tires', price: 38900, unit: 'tire', photo: 'shop-tire.webp',
      models: ['Wrangler', 'Gladiator', 'Bronco', 'Tacoma', '4Runner'], review: true,
      spec: 'Hybrid terrain · 35 × 12.50 R17 shown', options: ['35 × 12.50 R17', '37 × 12.50 R17'],
      description: 'Tell us your wheel size and suspension setup so we can check tire clearance and load requirements.'
    },
    {
      id: 'stubby-bumper', name: 'Crusher HD Front Bumper', brand: 'Motobilt', sku: 'MB1200-B',
      category: 'Armor', price: 94900, unit: 'each', photo: 'shop-bumper.webp',
      models: ['Wrangler', 'Gladiator'], spec: 'Jeep JL / JT · raw steel', options: ['Tube bull bar'],
      description: 'Front bumper with a tube bull bar. Ask about coating, compatible lights and winch clearance before installation.'
    },
    {
      id: 'recovery-winch', name: 'VR EVO 10-S Winch', brand: 'WARN', sku: '103253',
      category: 'Recovery', price: 94999, unit: 'each', photo: 'shop-winch.webp',
      models: [], universal: true, spec: '10,000 lb · synthetic rope', options: ['Synthetic rope'],
      description: 'A vehicle-mounted recovery winch with synthetic rope. Confirm your winch carrier and mounting clearance before ordering.'
    },
    {
      id: 'regear-kit', name: 'Dana 44 Regear & Install Kit', brand: 'Yukon Gear & Axle', sku: 'YGK068',
      category: 'Drivetrain', price: 109900, unit: 'kit', photo: 'shop-gears.webp',
      models: ['Wrangler', 'Gladiator'], review: true, spec: 'Jeep JL / JT Rubicon · axle check required',
      options: ['Confirm axle and ratio'],
      description: 'Front and rear gear sets with installation components. We can help identify the axles and choose a ratio for your tire size and use.'
    }
  ];
  readonly services = [
    { title: 'Suspension', text: 'Lift kits, shocks and suspension setup.', image: 'suspension.webp' },
    { title: 'Wheels & tires', text: 'Wheel and tire fitment, mounting and balancing.', image: 'shop-tires-installed.webp' },
    { title: 'HEMI swaps', text: 'V8 conversions for Jeep Wrangler and Gladiator.', image: 'hemi.webp' },
    { title: 'Regears & axles', text: 'Gear ratios, lockers and axle upgrades.', image: 'shop-axle-installed.webp' },
    { title: 'Armor & fabrication', text: 'Bumpers, sliders, skids and custom work.', image: 'shop-fabrication.webp' },
    { title: 'Alignment', text: 'Alignment for modified trucks and Jeeps.', image: 'workshop.webp' }
  ];
  readonly builds = [
    { title: 'The shop Gladiator', type: 'Gladiator JT', image: 'build-green.webp' },
    { title: 'Black Wrangler', type: 'Wrangler JK', image: 'build-black.webp' },
    { title: 'Red Gladiator', type: 'Gladiator JT', image: 'build-red.webp' }
  ];
  readonly googleReviewSummary = {
    score: 4.8,
    count: 136,
    url: 'https://www.google.com/maps/search/?api=1&query=Exodus+4x4+5635+N+I-35+New+Braunfels+TX'
  };
  readonly featuredReview = {
    author: 'Logan L.', source: 'Google',
    quote: "Exodus installed the perfect lift and tires. Blown away by how it turned out. Great communication, very helpful throughout the whole process. Will be a customer for life. They really do build badass 4x4's."
  };
  readonly reviewHighlights = [
    {
      author: 'Samuel H.', source: 'Google',
      quote: 'Exodus 4x4 did a 6.4 Hemi engine swap for my 2017 Jeep Wrangler Rubicon... I was located in CA at the time and had my Jeep delivered halfway across the country for them to do the work. I gotta say it was worth every penny. Zero issues, and I mean zero.'
    },
    {
      author: 'Johnny', source: 'Google',
      quote: "Had a great experience getting some work done to the suspension on my Ford Raptor. Very hospitable staff, and friendly owner who's willing to hang out and answer any questions."
    },
    {
      author: 'S. Berg', source: 'Google',
      quote: 'Drove my Jeep from Arizona to have Exodus do a Hemi swap, axles, suspension and tires. They did an amazing job. They were knowledgeable and accommodating.'
    }
  ];
  readonly additionalReviews = [
    {
      author: 'Sammy M.', source: 'Google',
      quote: "Big thanks to Exodus 4x4 for their work on my JL Rubicon Diesel! Excellent work by a professional shop. I couldn't be happier with the results."
    },
    {
      author: 'John B.', source: 'Google',
      quote: 'Bubba and his team are an awesome and professional team to work with. They kept me in the loop on any issues that came up. At the end I got quality service and no surprises. I will definitely be using this off-road shop again.'
    },
    {
      author: 'Doug B.', source: 'Google',
      quote: "2025 Jeep Gladiator Mojave re-gear to 4:88. Easy to work with and reasonably priced for a top notch shop. I'll be using them for all my future upgrades!"
    },
    {
      author: 'Joseph R.', source: 'Facebook',
      quote: 'The amazing customer service and work they put into my Jeep was outstanding. Fixed my death wobble and now it feels as if I have a new Jeep. They are now my forever go-to 4x4 shop.'
    },
    {
      author: 'Corey M.', source: 'Facebook',
      quote: "Had a regear done at Exodus, dropped it off and had it back the same day. No issues. Definitely recommend if you're looking for a quality 4x4 shop."
    },
    {
      author: 'Larry B.', source: 'Google',
      quote: 'Awesome place. They take care of you in and out. Bubba and his team are knowledgeable and do honest, good work. The only one to trust with my Jeep.'
    }
  ];

  constructor() {
    const watchMotion = (event: MediaQueryListEvent) => this.heroMotionAllowed.set(!event.matches);
    this.reducedMotion?.addEventListener('change', watchMotion);
    this.destroyRef.onDestroy(() => this.reducedMotion?.removeEventListener('change', watchMotion));
    const robots = this.document.createElement('meta');
    robots.name = 'robots'; robots.content = 'noindex, nofollow';
    this.document.head.appendChild(robots);
    this.destroyRef.onDestroy(() => robots.remove());
    this.destroyRef.onDestroy(() => this.designRequest?.abort());
    let lastView = '';
    this.route.queryParamMap.pipe(takeUntilDestroyed()).subscribe(params => {
      const screens: Screen[] = ['home', 'shop', 'product', 'services', 'builds', 'operations'];
      const next = params.get('screen') as Screen;
      this.screen = screens.includes(next) && !((this.sharedPreview || this.connected) && next === 'operations') ? next : 'home';
      const custom = params.get('page') ?? '';
      this.customPage = this.connected && /^[a-z][a-z0-9-]{0,47}$/.test(custom) && !['header', 'footer', 'checkout', 'operations'].includes(custom)
        ? custom : '';
      const id = params.get('product');
      if (this.connected || (id && this.products.some(p => p.id === id))) this.selectedProductId = id || '';
      const options = this.product?.options ?? [];
      if (!options.includes(this.option)) this.option = options[0] || '';
      if (this.connected && !params.has('studio-source') && this.screen !== 'operations') {
        void this.loadSiteDesign(this.customPage || this.screen);
        const view = this.screen === 'product' ? `product/${id || ''}` : this.screen;
        if (view !== lastView) recordStorefrontView(this.screen);
        lastView = view;
      }
      this.changeDetector.markForCheck();
    });
    if (this.connected) {
      void this.loadCatalog();
      void this.loadCheckout();
    }
  }

  private async loadSiteDesign(page: string): Promise<void> {
    this.designRequest?.abort();
    const request = new AbortController();
    this.designRequest = request;
    this.siteDesign.update(current => current ? { ...current, page: null } : null);
    this.designLoading.set(true);
    try {
      const response = await fetch('/api/exodus-storefront?section=design&page=' + encodeURIComponent(page), {
        credentials: 'omit', signal: AbortSignal.any([request.signal, AbortSignal.timeout(5000)])
      });
      if (!response.ok) return;
      const design = await response.json() as PublishedSite;
      if (!request.signal.aborted) this.siteDesign.set(design);
    } catch {
      // The built-in storefront is available while the design service is offline.
    } finally {
      if (!request.signal.aborted) this.designLoading.set(false);
    }
  }

  runDesignAction(event: { action: string; context: string; control: HTMLElement }): void {
    switch (event.action) {
      case 'contact': this.openQuote(event.context.slice(0, 180)); break;
      case 'shop': this.shop(); break;
      case 'services': this.show('services'); break;
      case 'builds': this.show('builds'); break;
      case 'cart': if (this.checkoutEnabled) this.cartOpen = true; break;
      case 'menu': {
        const navigation = event.control.closest('header')?.querySelector('.primary-nav');
        if (navigation) event.control.setAttribute('aria-expanded', String(navigation.classList.toggle('is-open')));
        break;
      }
      case 'hero-video': {
        const video = event.control.closest('.home-hero')?.querySelector('video');
        if (video) this.toggleHeroVideo(video);
        break;
      }
    }
  }

  toggleHeroVideo(video: HTMLVideoElement): void {
    if (video.paused) void video.play().catch(() => this.heroVideoPlaying.set(false));
    else video.pause();
  }

  async loadCatalog(): Promise<void> {
    this.catalogLoading = true;
    this.catalogError = '';
    try {
      const response = await fetch('/api/exodus-storefront', {
        credentials: 'omit', signal: AbortSignal.timeout(storefrontReadTimeoutMs)
      });
      if (!response.ok) {
        const result = await response.json().catch(() => null);
        if (result?.code === 'website-disabled') {
          this.websiteDisabled.set(true);
          return;
        }
        throw new Error();
      }
      const data = await response.json() as { form: StorefrontForm; products: StorefrontProduct[] };
      this.catalogProducts.set(data.products.map(product => ({ ...product, models: [], options: [] })));
      this.cart = checkoutCart().flatMap(item => {
        const product = this.catalogProducts().find(product => product.id === item.id);
        return product && product.price !== null ? [{
          key: product.id, product, price: product.price, option: '', qty: item.quantity,
          delivery: 'pickup', vehicle: item.vehicle
        }] : [];
      });
      this.saveCart();
      this.leadButtonLabel = data.form.buttonLabel;
      this.leadSuccessCopy = data.form.confirmation;
      this.includeBudget = data.form.includeBudget;
    } catch {
      this.catalogError = 'The parts catalog is temporarily unavailable.';
    } finally {
      this.catalogLoading = false;
      this.changeDetector.markForCheck();
    }
  }

  private async loadCheckout(): Promise<void> {
    try {
      const response = await fetch('/api/exodus-storefront/checkout', {
        credentials: 'omit', signal: AbortSignal.timeout(storefrontReadTimeoutMs)
      });
      this.checkoutEnabled = response.ok && (await response.json()).enabled === true;
    } catch {
      this.checkoutEnabled = false;
    } finally {
      this.changeDetector.markForCheck();
    }
  }

  get products(): Product[] { return this.connected ? this.catalogProducts() : this.previewProducts; }
  get categories(): string[] {
    return this.connected ? ['All parts', ...this.unique(this.products.map(product => product.category).filter(value => value !== 'All parts'))] : this.previewCategories;
  }
  private get applications(): FitmentApplication[] {
    return this.catalogProducts().flatMap(product => product.applications ?? []);
  }
  private get yearApplications(): FitmentApplication[] {
    const year = Number(this.draftVehicle.year);
    return this.applications.filter(application => application.from <= year && year <= application.through);
  }
  private unique(values: string[]): string[] {
    return [...new Map(values.map(value => [value.toLowerCase(), value])).values()].sort();
  }
  get years(): string[] {
    if (!this.connected) return this.previewYears;
    const years = new Set<number>();
    for (const application of this.applications) {
      for (let year = application.from; year <= application.through; year++) years.add(year);
    }
    return [...years].sort((a, b) => b - a).map(String);
  }
  get makes(): string[] {
    return this.connected ? this.unique(this.yearApplications.map(application => application.make)) : this.previewMakes;
  }
  get models(): string[] {
    if (this.connected) {
      return this.unique(this.yearApplications
        .filter(application => application.make.toLowerCase() === this.draftVehicle.make.toLowerCase())
        .map(application => application.model));
    }
    return ({ Jeep: ['Wrangler', 'Gladiator'], Ford: ['Bronco', 'F-150'], Toyota: ['4Runner', 'Tacoma'] } as Record<string, string[]>)[this.draftVehicle.make] || [];
  }
  get vehicleLabel(): string { return this.vehicle ? `${this.vehicle.year} ${this.vehicle.make} ${this.vehicle.model}` : 'Select your vehicle'; }
  get product(): Product | undefined {
    return this.products.find(p => p.id === this.selectedProductId) ?? (this.connected ? undefined : this.products[0]);
  }
  get price(): number | null { return this.option === 'Ask about shocks' ? null : this.product?.price ?? null; }
  imageUrl(photo: string): string {
    return storefrontPhotoSrc(photo);
  }
  get cartCount(): number { return this.cart.reduce((n, l) => n + l.qty, 0); }
  get subtotal(): number { return this.cart.reduce((n, l) => n + l.qty * l.price, 0); }
  private readonly matchingCatalog = computed(() => {
    const query = this.query().trim().toLowerCase();
    const category = this.category();
    const vehicle = this.vehicle;
    return this.products.filter(product =>
      (category === 'All parts' || product.category === category) &&
      (!query || `${product.name} ${product.brand} ${product.sku}`.toLowerCase().includes(query)) &&
      (!vehicle || product.universal || this.matchesVehicle(product, vehicle))
    );
  });
  readonly facets = computed(() => catalogFacets.flatMap<CatalogFacet>(facet => {
    if (facet.key === 'price') return [{ ...facet, options: [] }];
    const key = facet.key;
    const options = this.unique([
      ...this.matchingCatalog().flatMap(product => this.facetValues(product, key)),
      ...(this.selectedFacets()[key] ?? [])
    ]);
    return options.length ? [{ ...facet, options }] : [];
  }));
  readonly selectedChips = computed(() => catalogFacets.flatMap(facet => {
    const key = facet.key;
    return key === 'price' ? [] : (this.selectedFacets()[key] ?? []).map(value => ({ key, value }));
  }));
  readonly usePriceFilter = computed(() => this.minPrice() !== null || this.maxPrice() !== null);
  readonly filteredProducts = computed(() => {
    const selected = this.selectedFacets();
    const oneOf = (value: string, choices: string[] = []) =>
      !choices.length || choices.some(choice => choice.toLowerCase() === value.toLowerCase());
    const choices = this.selectedChips().map(chip => chip.key);
    const keys = [...new Set(choices)].filter(key => key !== 'make' && key !== 'model');
    const usePrice = this.usePriceFilter() && !this.priceInvalid();
    const min = this.minPrice() ?? 0;
    const max = this.maxPrice() ?? Infinity;
    const rows = this.matchingCatalog().filter(product =>
      (!usePrice || (product.price !== null && product.price >= Math.round(min * 100) && product.price <= Math.round(max * 100))) &&
      keys.every(key => this.facetValues(product, key).some(value => oneOf(value, selected[key]))) &&
      (!(selected.make?.length || selected.model?.length) || this.productFitments(product).some(application =>
        oneOf(application.make, selected.make) && oneOf(application.model, selected.model)))
    );
    switch (this.sort()) {
      case 'price-low': rows.sort((a, b) => (a.price ?? Infinity) - (b.price ?? Infinity)); break;
      case 'price-high': rows.sort((a, b) => (b.price ?? -Infinity) - (a.price ?? -Infinity)); break;
      case 'name-asc': rows.sort((a, b) => a.name.localeCompare(b.name)); break;
      case 'name-desc': rows.sort((a, b) => b.name.localeCompare(a.name)); break;
    }
    return rows;
  });

  private productFitments(product: Product): { make: string; model: string }[] {
    if (!this.connected) return product.models.map(model => ({
      make: ({ Wrangler: 'Jeep', Gladiator: 'Jeep', Bronco: 'Ford', Tacoma: 'Toyota', '4Runner': 'Toyota' } as Record<string, string>)[model] ?? '',
      model
    }));
    const vehicle = this.vehicle;
    const applications = product.applications ?? [];
    return vehicle ? applications.filter(({ from, through, make, model }) =>
      from <= Number(vehicle.year) && through >= Number(vehicle.year) &&
      make.toLowerCase() === vehicle.make.toLowerCase() && model.toLowerCase() === vehicle.model.toLowerCase()
    ) : applications;
  }

  private facetValues(product: Product, key: FacetKey): string[] {
    if (key === 'make' || key === 'model') return this.productFitments(product).map(row => row[key]).filter(Boolean);
    const value = (key === 'brand' || key === 'availability') ? product[key] : product.filterAttributes?.[key];
    return value ? [value] : [];
  }
  private matchesVehicle(product: Product, vehicle: Vehicle): boolean {
    if (!this.connected) return product.models.includes(vehicle.model);
    const year = Number(vehicle.year);
    return (product.applications ?? []).some(application =>
      application.from <= year && year <= application.through &&
      application.make.toLowerCase() === vehicle.make.toLowerCase() &&
      application.model.toLowerCase() === vehicle.model.toLowerCase());
  }
  fitment(p: Product, configurationNeedsReview = false): string {
    if (p.universal) return 'Universal · check mounting';
    if (!this.vehicle) return 'Select a vehicle to check fit';
    if (!this.matchesVehicle(p, this.vehicle)) return this.connected ? 'No listed fitment for this vehicle' : 'Does not match sample vehicle';
    if (this.connected) return 'Listed for your vehicle · confirm with shop';
    return p.review || configurationNeedsReview ? 'Fitment review needed' : 'Sample fitment match';
  }
  canAdd(): boolean {
    const product = this.product;
    return !!product && (product.universal === true || (
      this.vehicle !== null && this.matchesVehicle(product, this.vehicle) && !product.review && this.price !== null
    ));
  }
  get homeUrl(): string {
    return this.router.serializeUrl(this.router.createUrlTree([], {
      relativeTo: this.route,
      queryParams: { screen: 'home' }
    }));
  }

  followHomeLink(event: MouseEvent): void {
    if (event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    this.show('home');
  }

  show(screen: Screen): void {
    this.menuOpen = false;
    this.cartOpen = this.quoteOpen = this.vehicleOpen = false;
    void this.router.navigate([], { relativeTo: this.route, queryParams: { screen, product: screen === 'product' ? this.selectedProductId : null } });
    window.scrollTo({ top: 0, behavior: 'auto' });
  }
  productDetailsHref(id: string): string {
    const url = this.router.createUrlTree([], {
      relativeTo: this.route, queryParams: { screen: 'product', product: id },
    });
    return this.location.prepareExternalUrl(this.router.serializeUrl(url));
  }
  openProduct(p: Product, event?: MouseEvent): void {
    if (event) {
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
    }
    this.selectedProductId = p.id; this.option = p.options[0] || ''; this.qty = 1; this.cartError = ''; this.delivery = 'ship'; this.show('product');
  }
  shop(category = 'All parts'): void { this.category.set(category); this.show('shop'); }
  changeYear(): void { this.draftVehicle.make = ''; this.draftVehicle.model = ''; }
  changeMake(): void { this.draftVehicle.model = ''; }
  applyVehicle(): void {
    if (!this.draftVehicle.year || !this.draftVehicle.make || !this.draftVehicle.model) { this.vehicleError = 'Choose a year, make and model.'; return; }
    this.vehicle = { ...this.draftVehicle }; this.vehicleError = ''; this.vehicleOpen = false;
    if (this.screen === 'home') this.show('shop');
  }
  clearVehicle(): void { this.vehicle = null; this.draftVehicle = { year: '', make: '', model: '' }; }
  isFacetSelected(key: FacetKey, value: string): boolean {
    return this.selectedFacets()[key]?.some(choice => choice.toLowerCase() === value.toLowerCase()) ?? false;
  }
  facetIsActive(key: FacetKey | 'price'): boolean {
    return key === 'price' ? this.usePriceFilter() : !!this.selectedFacets()[key]?.length;
  }
  toggleFacet(key: FacetKey, value: string): void {
    const choices = this.selectedFacets()[key] ?? [];
    const next = this.isFacetSelected(key, value)
      ? choices.filter(choice => choice.toLowerCase() !== value.toLowerCase()) : [...choices, value];
    this.selectedFacets.update(selected => ({ ...selected, [key]: next }));
  }
  clearFacet(key: FacetKey | 'price'): void {
    if (key === 'price') { this.minPrice.set(null); this.maxPrice.set(null); }
    else this.selectedFacets.update(selected => ({ ...selected, [key]: [] }));
  }
  setPrice(bound: 'min' | 'max', value: number | null): void {
    (bound === 'min' ? this.minPrice : this.maxPrice).set(value !== null && Number.isFinite(value) && value >= 0 ? value : null);
  }
  clearFilters(): void {
    this.category.set('All parts');
    this.query.set('');
    this.selectedFacets.set({});
    this.clearFacet('price');
  }

  closeOtherFacets(event: Event): void {
    const facet = event.target as HTMLDetailsElement;
    if (facet.open) this.closeDesktopFacets(facet);
  }

  closeFilterBackdrop(event: MouseEvent, dialog: HTMLDialogElement): void {
    if (event.target === dialog) dialog.close();
  }

  @HostListener('document:click', ['$event'])
  onOutsideFacetClick(event: MouseEvent): void {
    if (!(event.target as Element | null)?.closest('.desktop-facets')) this.closeDesktopFacets();
  }

  private closeDesktopFacets(except?: HTMLDetailsElement): void {
    const panels = [...this.document.querySelectorAll<HTMLDetailsElement>('.desktop-facets details[open]')].filter(panel => panel !== except);
    panels.forEach(panel => { panel.open = false; });
  }
  addToCart(): void {
    const price = this.price;
    const product = this.product;
    if (!product || !this.canAdd() || price === null || !Number.isInteger(this.qty) || this.qty < 1 || this.qty > 10) return;
    if (this.connected) {
      if (!this.checkoutEnabled) return;
      this.cartError = '';
      const existing = this.cart.find(line => line.key === product.id);
      if (existing) {
        if (!product.universal && JSON.stringify(existing.vehicle) !== JSON.stringify(this.vehicle)) {
          this.cartError = 'This part is already in your cart for a different vehicle. Remove it before changing vehicles.';
          return;
        }
        existing.qty = Math.min(10, existing.qty + this.qty);
      } else {
        if (this.cart.length >= 10) {
          this.cartError = 'Your cart can hold up to ten different parts.';
          return;
        }
        this.cart.push({ key: product.id, product, price, option: '', qty: this.qty, delivery: 'pickup', vehicle: this.vehicle });
      }
      this.saveCart();
      this.cartOpen = true;
      return;
    }
    if (this.delivery === 'install') { this.openQuote(`Installation: ${product.name} · ${this.option}`); return; }
    const key = `${product.id}:${this.option}:${this.delivery}`;
    const line = this.cart.find(l => l.key === key);
    if (line) line.qty = Math.min(10, line.qty + this.qty);
    else this.cart.push({ key, product, option: this.option, qty: this.qty, price, delivery: this.delivery });
    this.cartOpen = true;
  }
  changeQuantity(line: CartLine, amount: number): void {
    line.qty = Math.min(10, Math.max(1, line.qty + amount));
    this.saveCart();
  }
  removeLine(key: string): void {
    this.cart = this.cart.filter(line => line.key !== key);
    this.saveCart();
  }
  private saveCart(): void {
    if (!this.connected) return;
    saveCheckoutCart(this.cart.map(line => ({
      id: line.product.id, name: line.product.name, sku: line.product.sku,
      price: line.price, quantity: line.qty, vehicle: line.vehicle ?? null
    })));
  }
  openQuote(context = '', productId = ''): void {
    if (this.quoteSaving) return;
    this.cartOpen = this.menuOpen = false;
    this.quoteContext = context; this.quoteComplete = false; this.quoteOpen = true;
    this.quoteError = ''; this.quoteProductId = productId;
    if (this.connected) this.quoteRequestId = crypto.randomUUID();
  }
  closeQuote(): void {
    if (!this.quoteSaving) this.quoteOpen = false;
  }
  async submitQuote(values: { name: string; email: string; phone: string; vin: string; budget?: string; message: string; website?: string }): Promise<void> {
    if (!this.connected) { this.quoteComplete = true; return; }
    if (this.quoteSaving) return;
    this.quoteSaving = true;
    this.quoteError = '';
    try {
      const response = await fetch('/api/exodus-storefront', {
        method: 'POST',
        credentials: 'omit',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: values.name, email: values.email, phone: values.phone,
          vin: values.vin,
          budget: values.budget, message: values.message, website: values.website,
          productId: this.quoteProductId, topic: this.quoteContext, requestId: this.quoteRequestId
        })
      });
      const result = await response.json() as { ok?: boolean; error?: string };
      if (!response.ok || !result.ok) throw new Error(result.error || 'Your message could not be sent. Please try again.');
      this.quoteComplete = true;
    } catch (error) {
      this.quoteError = error instanceof Error && error.message && !['SyntaxError', 'TypeError'].includes(error.name)
        ? error.message : 'Your message could not be sent. Please try again.';
    } finally {
      this.quoteSaving = false;
      this.changeDetector.markForCheck();
    }
  }
  previewNotice(message: string): void { this.toast = message; }
  @HostListener('document:keydown.escape') closeOverlays(): void {
    this.closeQuote();
    this.document.activeElement?.closest('.desktop-facets details[open]')?.querySelector('summary')?.focus();
    this.closeDesktopFacets();
    this.cartOpen = this.vehicleOpen = this.menuOpen = false;
  }
}
