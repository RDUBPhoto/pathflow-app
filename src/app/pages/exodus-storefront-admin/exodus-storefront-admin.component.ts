import { CurrencyPipe } from '@angular/common';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { ChangeDetectorRef, Component, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { AttachmentsApiService } from '../../services/attachments-api.service';
import { InventoryApiService } from '../../services/inventory-api.service';
import type { InventoryItem } from '../../services/inventory-api.service';
import { TrailBlock } from '../../ui/trail-loader';
import { compactPhoto } from '../../utils/job-photo';
import { storefrontPhotoSrc, uploadedPhotoVersion } from '../exodus-website-preview/exodus-product-photo';
import { productFilterAttributes, type ProductFilterAttributes, type StorefrontListing } from '../exodus-website-preview/exodus-storefront.models';

const endpoint = '/api/exodus-storefront/admin';

@Component({
  selector: 'app-exodus-storefront-admin',
  standalone: true,
  imports: [CurrencyPipe, FormsModule, RouterLink, TrailBlock],
  templateUrl: './exodus-storefront-admin.component.html',
  styles: [`
    :host { display: block; }
    .products-grid { display: grid; gap: 1rem; align-items: start; }
    .products-grid.has-editor { grid-template-columns: repeat(auto-fit, minmax(min(100%, 22rem), 1fr)); }
    .stack { display: grid; gap: .9rem; }
    .fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: .75rem; }
    .actions { display: flex; flex-wrap: wrap; gap: .5rem; }
    .listing { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: .75rem; padding-block: .65rem; border-top: 1px solid var(--tblr-border-color, #d6dce5); }
    .fitment-row { padding: .75rem; border: 1px solid var(--tblr-border-color, #d6dce5); border-radius: .35rem; }
    .fitment-row button { justify-self: start; }
    .fitment-row label { display: grid; gap: .2rem; }
    .product-photo-preview { display: block; max-width: 100%; width: 11rem; height: 8.25rem; object-fit: contain; border: 1px solid var(--app-border-subtle); border-radius: .35rem; }
    .photo-url label { display: grid; gap: .25rem; margin-top: .5rem; }
  `]
})
export default class ExodusStorefrontAdminComponent {
  private readonly changeDetector = inject(ChangeDetectorRef);
  private readonly http = inject(HttpClient);
  private readonly inventory = inject(InventoryApiService);
  private readonly attachments = inject(AttachmentsApiService);
  listings: StorefrontListing[] = [];
  parts: InventoryItem[] = [];
  readonly maxYear = new Date().getFullYear() + 2;
  readonly filterFields = productFilterAttributes;

  draft?: StorefrontListing & { filterAttributes: ProductFilterAttributes };
  draftIsNew = false;
  startingStock = 0;
  priceDollars: number | null = null;
  salePriceDollars: number | null = null;
  saleStartsOn = '';
  saleEndsOn = '';
  selectedPart = '';
  loading = true;
  saving = false;
  loadError = '';
  catalogError = '';
  catalogNotice = '';
  photoPreparing = false;
  photoError = '';
  private selectedPhoto = '';
  private savedPhotoPreview = '';

  constructor() { void this.load(); }

  get availableParts(): InventoryItem[] {
    const listed = new Set(this.listings.map(listing => listing.id));
    return this.parts.filter(part => !listed.has(part.id));
  }

  get photoPreview(): string {
    const photo = this.draft?.photo || '';
    if (this.selectedPhoto) return this.selectedPhoto;
    if (uploadedPhotoVersion(photo)) return this.savedPhotoPreview;
    return photo ? storefrontPhotoSrc(photo) : '';
  }

  get externalPhotoUrl(): string {
    const photo = this.draft?.photo || '';
    return photo.startsWith('https://') ? photo : '';
  }

  async load(): Promise<void> {
    this.loading = true;
    this.loadError = '';
    try {
      const setup = await firstValueFrom(this.http.get<{ listings: StorefrontListing[] }>(endpoint, { params: { section: 'products' } }));
      const inventory = await firstValueFrom(this.inventory.listItems());
      this.listings = setup.listings;
      this.parts = inventory.items.sort((first, second) => first.name.localeCompare(second.name));
    } catch (error) {
      this.loadError = this.message(error, 'Store products could not be loaded.');
    } finally {
      this.loading = false;
      this.changeDetector.markForCheck();
    }
  }

  startListing(): void {
    const part = this.availableParts.find(item => item.id === this.selectedPart);
    if (!part) return;
    this.edit({
      id: part.id, name: part.name, brand: '', sku: part.sku, category: part.category,
      unit: part.unit || '', photo: '', price: null, description: '', spec: '',
      published: false, universal: false, applications: []
    });
    this.selectedPart = '';
  }

  createProduct(): void {
    this.edit({
      id: crypto.randomUUID(), name: '', brand: '', sku: '', category: '', unit: '', photo: '',
      price: null, description: '', spec: '', published: false, universal: false, applications: []
    });
    this.draftIsNew = true;
    this.startingStock = 0;
  }

  edit(listing: StorefrontListing): void {
    this.draftIsNew = false;
    this.catalogError = this.catalogNotice = '';
    this.draft = {
      ...listing, filterAttributes: { ...listing.filterAttributes },
      applications: listing.applications.map(application => ({ ...application }))
    };
    this.priceDollars = listing.price === null ? null : listing.price / 100;
    this.salePriceDollars = listing.sale ? listing.sale.price / 100 : null;
    this.saleStartsOn = listing.sale?.startsOn ?? '';
    this.saleEndsOn = listing.sale?.endsOn ?? '';
    this.photoPreparing = false;
    this.photoError = this.selectedPhoto = this.savedPhotoPreview = '';
    const version = uploadedPhotoVersion(listing.photo);
    if (version) void this.loadPhotoPreview(this.draft, version);
  }

  async selectPhoto(input: HTMLInputElement): Promise<void> {
    const file = input.files?.[0];
    const draft = this.draft;
    input.value = '';
    if (!file || !draft || this.saving || this.photoPreparing) return;
    this.photoPreparing = true;
    this.photoError = '';
    try {
      const photo = await compactPhoto(file, 'image/jpeg');
      const dataUrl = await this.attachments.fileToDataUrl(photo);
      if (this.draft !== draft) return;
      draft.photo = '';
      this.savedPhotoPreview = '';
      this.selectedPhoto = dataUrl;
    } catch (error) {
      if (this.draft === draft) this.photoError = error instanceof Error ? error.message : 'The photo could not be prepared.';
    } finally {
      if (this.draft === draft) this.photoPreparing = false;
      this.changeDetector.markForCheck();
    }
  }

  setPhotoUrl(value: string): void {
    if (!this.draft) return;
    this.draft.photo = value.trim();
    this.photoError = this.selectedPhoto = this.savedPhotoPreview = '';
  }

  private async loadPhotoPreview(draft: StorefrontListing, version: string): Promise<void> {
    const path = draft.photo;
    try {
      const blob = await firstValueFrom(this.http.get(endpoint, {
        params: { section: 'photo', id: draft.id, v: version }, responseType: 'blob'
      }));
      const preview = await this.attachments.fileToDataUrl(blob);
      if (this.draft === draft && draft.photo === path) this.savedPhotoPreview = preview;
    } catch {
      if (this.draft === draft && draft.photo === path) this.photoError = 'The saved photo preview could not be loaded.';
    } finally {
      this.changeDetector.markForCheck();
    }
  }

  addApplication(): void {
    if (!this.draft || this.draft.applications.length >= 30) return;
    const year = new Date().getFullYear();
    this.draft.applications.push({ from: year, through: year, make: '', model: '' });
  }

  async saveListing(published: boolean): Promise<void> {
    if (!this.draft || this.saving || this.photoPreparing) return;
    this.saving = true;
    this.catalogError = this.catalogNotice = '';
    try {
      const request = {
        action: 'save-listing', ...this.draft, published,
        ...(this.draftIsNew ? { newInventory: true, onHand: this.startingStock } : {}),
        ...(this.selectedPhoto ? { photoDataUrl: this.selectedPhoto } : {}),
        price: this.priceDollars === null ? null : Math.round(this.priceDollars * 100),
        sale: this.salePriceDollars === null ? null : {
          price: Math.round(this.salePriceDollars * 100), startsOn: this.saleStartsOn || '', endsOn: this.saleEndsOn || ''
        }
      };
      const result = await firstValueFrom(this.http.post<{ listing: StorefrontListing }>(endpoint, request));
      this.setListing(result.listing);
      this.edit(result.listing);
      this.catalogNotice = published ? 'Product published to the store.' : 'Draft saved.';
    } catch (error) {
      this.catalogError = this.message(error, 'The listing could not be saved.');
    } finally {
      this.saving = false;
      this.changeDetector.markForCheck();
    }
  }

  async unpublish(listing: StorefrontListing): Promise<void> {
    if (this.saving) return;
    this.saving = true;
    this.catalogError = this.catalogNotice = '';
    try {
      await firstValueFrom(this.http.post(endpoint, { action: 'unpublish', id: listing.id }));
      this.setListing({ ...listing, published: false });
      if (this.draft?.id === listing.id) this.draft.published = false;
      this.catalogNotice = 'Product removed from the store.';
    } catch (error) {
      this.catalogError = this.message(error, 'The listing could not be unpublished.');
    } finally {
      this.saving = false;
      this.changeDetector.markForCheck();
    }
  }

  private setListing(listing: StorefrontListing): void {
    this.listings = [...this.listings.filter(row => row.id !== listing.id), listing]
      .sort((first, second) => first.name.localeCompare(second.name));
  }

  private message(error: unknown, fallback: string): string {
    return error instanceof HttpErrorResponse && typeof error.error?.error === 'string' ? error.error.error : fallback;
  }
}
