import { HttpClient } from '@angular/common/http';
import { Component, DestroyRef, OnInit, computed, inject, input, output, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { AttachmentsApiService } from '../../services/attachments-api.service';
import { CustomerPortalApi, JobPhoto, JobPhotoOptions, PhotoVisit } from '../../services/customer-portal-api.service';
import { CustomersApi } from '../../services/customers-api.service';
import { SmsApiService } from '../../services/sms-api.service';
import { TenantContextService } from '../../services/tenant-context.service';
import { UiModal } from '../../ui/overlays';
import { normalizePhoneToE164 } from '../../utils/phone-format';
import { canResizeJobPhoto, compactJobPhoto } from '../../utils/job-photo';

const MAX_FILES = 8;

@Component({
  selector: 'app-share-photos',
  imports: [UiModal],
  templateUrl: './share-photos.component.html',
  styleUrl: './share-photos.component.scss'
})
export class SharePhotosComponent implements OnInit {
  readonly customerId = input.required<string>();
  readonly customerName = input.required<string>();
  readonly closed = output<void>();
  readonly sent = output<boolean>();

  private readonly tenant = inject(TenantContextService);
  private readonly tenantId = this.tenant.tenantId();
  private readonly portal = inject(CustomerPortalApi);
  private readonly customers = inject(CustomersApi);
  private readonly attachments = inject(AttachmentsApiService);
  private readonly http = inject(HttpClient);
  private readonly sms = inject(SmsApiService);
  private readonly destroy = inject(DestroyRef);

  readonly visits = signal<PhotoVisit[]>([]);
  readonly visitId = signal('');
  readonly options = signal<JobPhotoOptions | null>(null);
  readonly selected = signal<string[]>([]);
  readonly files = signal<File[]>([]);
  readonly preview = signal<{ id: string; url: string } | null>(null);
  readonly previewing = signal('');
  readonly loading = signal(true);
  readonly busy = signal(false);
  readonly error = signal('');
  readonly sharedPath = signal('');
  readonly count = computed(() => this.selected().length + this.files().length);
  private request = 0;
  private previewRequest = 0;

  constructor() {
    this.destroy.onDestroy(() => {
      ++this.request;
      this.clearPreview();
    });
  }

  async ngOnInit() {
    try {
      this.assertTenant();
      const { visits } = await this.portal.photoVisits(this.customerId());
      this.visits.set(visits);
      if (visits.length === 1) await this.pickVisit(visits[0].id);
    } catch (e) {
      this.report(e, 'Could not load this customer’s jobs.');
    } finally {
      this.loading.set(false);
    }
  }

  async pickVisit(id: string) {
    if (this.busy()) return;
    const request = ++this.request;
    this.visitId.set(id);
    this.options.set(null);
    this.selected.set([]);
    this.files.set([]);
    this.clearPreview();
    this.error.set('');
    this.loading.set(!!id);
    if (!id) return;
    try {
      this.assertTenant();
      const options = await this.portal.photoOptions(this.customerId(), id);
      if (request === this.request) this.options.set(options);
    } catch (e) {
      if (request === this.request) this.report(e, 'Could not load job photos.');
    } finally {
      if (request === this.request) this.loading.set(false);
    }
  }

  toggle(id: string, checked: boolean) {
    this.error.set('');
    if (checked && this.count() >= MAX_FILES) return;
    this.selected.update(ids => checked ? [...ids, id] : ids.filter(item => item !== id));
  }

  addFiles(input: HTMLInputElement) {
    const files = Array.from(input.files || []);
    input.value = '';
    this.error.set('');
    if (!files.length) return;
    if (files.some(file => !canResizeJobPhoto(file))) {
      this.error.set('Choose JPEG, PNG, WebP, or HEIC photos under 25 MB each.');
      return;
    }
    if (this.count() + files.length > MAX_FILES) {
      this.error.set('Choose up to eight photos at a time.');
      return;
    }
    this.files.update(current => [...current, ...files]);
  }

  removeFile(index: number) {
    this.files.update(files => files.filter((_, i) => i !== index));
  }

  async viewPhoto(photo: JobPhoto) {
    this.clearPreview();
    const request = this.previewRequest;
    this.previewing.set(photo.id);
    this.error.set('');
    try {
      this.assertTenant();
      const bytes = await firstValueFrom(this.http.get('/api/attachments', {
        params: { id: photo.id, download: '1' }, responseType: 'blob',
        headers: { 'x-tenant-id': this.tenantId, 'x-skip-action-toast': '1' }
      }));
      if (request === this.previewRequest) this.preview.set({ id: photo.id, url: URL.createObjectURL(bytes) });
    } catch (e) {
      if (request === this.previewRequest) this.report(e, 'Could not preview this photo.');
    } finally {
      if (request === this.previewRequest) this.previewing.set('');
    }
  }

  async share() {
    if (this.busy() || (!this.sharedPath() && (!this.options() || !this.count()))) return;
    this.busy.set(true);
    this.error.set('');
    try {
      this.assertTenant();
      const customer = await firstValueFrom(this.customers.getById(this.customerId()));
      const phone = normalizePhoneToE164(customer?.phone);
      if (!phone) throw new Error('Add a valid phone number to this customer’s profile first.');
      if (!this.sharedPath()) {
        const options = this.options()!;
        while (this.files().length) {
          const file = await compactJobPhoto(this.files()[0]);
          const fileDataUrl = await this.attachments.fileToDataUrl(file);
          this.assertTenant();
          const { attachment } = await firstValueFrom(this.attachments.upload({
            ...options.upload, fileName: file.name, contentType: file.type, category: 'photo', fileDataUrl
          }));
          this.options.update(current => current && ({ ...current, photos: [{
            id: attachment.id, name: attachment.originalFileName || file.name, uploadedAt: attachment.uploadedAt || ''
          }, ...current.photos] }));
          this.selected.update(ids => [...ids, attachment.id]);
          this.removeFile(0);
        }
        this.assertTenant();
        const { path } = await this.portal.sharePhotos(this.customerId(), this.visitId(), this.selected());
        this.sharedPath.set(path);
      }
      this.assertTenant();
      const url = this.portal.shareUrl(this.sharedPath());
      const result = await firstValueFrom(this.sms.sendToCustomer({
        customerId: this.customerId(), to: phone, requireOptIn: true,
        message: `We shared new photos of your vehicle. View them in your portal: ${url}`
      }));
      this.sent.emit(result.simulated);
    } catch (e) {
      this.report(e, 'Could not share these photos.');
    } finally {
      this.busy.set(false);
    }
  }

  private clearPreview() {
    ++this.previewRequest;
    const current = this.preview();
    if (current) URL.revokeObjectURL(current.url);
    this.preview.set(null);
    this.previewing.set('');
  }

  private assertTenant() {
    if (this.destroy.destroyed || this.tenantId !== this.tenant.tenantId()) {
      throw new Error('The active location changed. Reopen Share Photos to continue.');
    }
  }

  private report(error: unknown, fallback: string) {
    const detail = error as { error?: { error?: string }; message?: string };
    const text = detail?.error?.error || detail?.message || fallback;
    this.error.set(this.sharedPath() ? `Photos were shared, but the text wasn’t sent. ${text}` : text);
  }
}
