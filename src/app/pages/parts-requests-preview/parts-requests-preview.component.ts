import { CommonModule } from '@angular/common';
import { ChangeDetectionStrategy, Component, DestroyRef, OnInit, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { environment } from '../../../environments/environment';
import { AuthService } from '../../auth/auth.service';
import { UiIcon } from '../../ui/icons';
import { JobAppointment, PartsRequestsApiService, PortalWorkOrder, ShopRequestsState } from './parts-requests-api.service';
import { AttachmentsApiService } from '../../services/attachments-api.service';
import { TenantContextService } from '../../services/tenant-context.service';
import { canResizeJobPhoto, compactJobPhoto } from '../../utils/job-photo';
import {
  canReview, cost, decideRequest, FOREMAN_LIMIT, previewInvoice, previewJobs, previewParts, routeTo,
  PreviewLine, PreviewPart, PreviewRequest, PreviewRole, Urgency
} from './parts-requests-preview.model';

type PreviewView = 'jobs' | 'request' | 'history' | 'approvals' | 'orders' | 'photos';

@Component({
  selector: 'app-parts-requests-preview',
  imports: [CommonModule, FormsModule, RouterLink, UiIcon],
  templateUrl: './parts-requests-preview.component.html',
  styleUrl: './parts-requests-preview.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export default class PartsRequestsPreviewComponent implements OnInit {
  private readonly api = inject(PartsRequestsApiService);
  private readonly attachments = inject(AttachmentsApiService);
  private readonly route = inject(ActivatedRoute);
  private readonly auth = inject(AuthService);
  private readonly tenant = inject(TenantContextService);
  private readonly destroy = inject(DestroyRef);
  readonly connected = this.route.snapshot.data['connected'] === true;
  readonly lookup = this.route.snapshot.data['lookup'] === true;
  readonly staffOnly = this.route.snapshot.data['staffOnly'] === true;
  readonly jobsOnly = this.staffOnly && !environment.features.demoTools;
  readonly staffShop = this.staffOnly ? this.route.snapshot.queryParamMap.get('shop')?.trim() || this.tenant.tenantId() : undefined;
  readonly staffName = computed(() => this.shop()?.staffName || '');
  readonly portalReady = computed(() => !this.connected || !!this.shop());
  readonly canManage = computed(() => this.connected && !this.staffOnly && this.auth.isAdmin());
  private readonly shop = signal<ShopRequestsState | null>(null);
  private readonly lookupCatalog = signal<PreviewPart[]>([]);
  readonly jobs = computed(() => this.connected ? this.shop()?.jobs ?? [] : previewJobs);
  readonly loading = signal(this.connected || this.lookup);
  readonly saving = signal(false);
  readonly error = signal('');
  readonly roles: { id: PreviewRole; label: string }[] = [
    { id: 'tech', label: 'Technician' }, { id: 'foreman', label: 'Foreman' }, { id: 'owner', label: 'Owner' }
  ];
  readonly urgencyOptions: Urgency[] = ['Now', 'Today', 'This week'];
  readonly cost = cost;
  readonly foremanLimit = computed(() => this.shop()?.foremanLimit ?? FOREMAN_LIMIT);
  readonly routeTo = (lines: PreviewLine[]) => routeTo(lines, this.foremanLimit());
  readonly role = signal<PreviewRole>('tech');
  readonly view = signal<PreviewView>(this.staffOnly ? 'jobs' : 'request');
  readonly jobId = signal(this.connected ? '' : previewJobs[0].id);
  readonly openJobId = signal('');
  readonly jobSearch = signal('');
  readonly liftEdit = signal<JobAppointment | null>(null);
  readonly nextLift = signal('');
  readonly openJob = computed(() => this.shop()?.workOrders?.find(job => job.id === this.openJobId()));
  readonly visibleJobs = computed(() => {
    const query = this.jobSearch().trim().toLowerCase();
    const jobs = this.shop()?.workOrders || [];
    return query ? jobs.filter(job => [job.number, job.vehicle, job.customer, job.invoiceNumber, job.next?.lift]
      .some(value => value?.toLowerCase().includes(query))) : jobs;
  });
  readonly search = signal('');
  readonly draft = signal<PreviewLine[]>([]);
  readonly urgency = signal<Urgency>('Today');
  readonly note = signal('');
  readonly photo = signal<File | undefined>(undefined);
  readonly jobPhoto = signal<File | null>(null);
  readonly photoPreview = signal('');
  readonly savedPhoto = signal('');
  readonly photoShared = signal(false);
  readonly feedback = signal('');
  readonly reviewing = signal<PreviewRequest | null>(null);
  readonly decisionNote = signal('');
  readonly requests = signal<PreviewRequest[]>([]);
  private nextRequestId = 1001;
  private draftRequestId = '';
  private loadingShop = false;

  readonly selectedJob = computed(() => this.jobs().find(job => job.id === this.jobId()));
  readonly catalog = computed(() => {
    const query = this.search().trim().toLowerCase();
    const parts = this.lookup ? this.lookupCatalog() : this.connected ? this.shop()?.catalog ?? [] : previewParts;
    return parts.filter(part => !query
      || this.selectedJob()?.vin.toLowerCase() === query
      || [part.name, part.sku, part.brand].some(value => value.toLowerCase().includes(query)));
  });
  readonly history = computed(() => this.connected
    ? this.requests().filter(request => this.shop()?.mine.includes(String(request.id)))
    : this.requests().slice().reverse());
  readonly approvals = computed(() => this.requests()
    .filter(request => request.status === 'Waiting' && canReview(this.role(), request, this.foremanLimit()))
    .sort((a, b) => this.urgencyOptions.indexOf(a.urgency) - this.urgencyOptions.indexOf(b.urgency)
      || String(a.createdAt || a.id).localeCompare(String(b.createdAt || b.id))));
  readonly orders = computed(() => this.requests()
    .filter(request => !!request.orderNumber && canReview(this.role(), request, this.foremanLimit())));
  readonly invoices = computed(() => this.connected ? this.shop()?.invoices ?? [] : previewJobs
    .map(job => ({ job, invoice: previewInvoice(job, this.orders()) }))
    .filter(({ invoice }) => invoice.lines.length));

  ngOnInit(): void {
    this.destroy.onDestroy(() => this.resetJobPhoto());
    if (this.connected) {
      const query = this.route.snapshot.queryParamMap;
      this.jobId.set(query.get('job') || '');
      const view = query.get('view');
      if (view === 'photos' || view === 'jobs' ||
          (!this.jobsOnly && (view === 'history' || view === 'orders' || view === 'request'))) this.view.set(view);
      if (this.view() === 'jobs') this.openJobId.set(this.jobId());
      void this.reloadShop();
      if (this.staffOnly) {
        const timer = setInterval(() => {
          if (this.portalReady() && !this.saving() && !this.reviewing() && !this.liftEdit()) void this.reloadShop(true);
        }, 15000);
        this.destroy.onDestroy(() => clearInterval(timer));
      }
    }
    if (this.lookup) {
      this.search.set(this.route.snapshot.queryParamMap.get('q') || '');
      void this.loadCatalog();
    }
  }

  private async loadCatalog(): Promise<void> {
    try {
      this.lookupCatalog.set((await firstValueFrom(this.api.getCatalog())).catalog);
    } catch (error) {
      this.reportError(error, 'Could not load supplier lookup.');
    } finally {
      this.loading.set(false);
    }
  }

  async reloadShop(background = false): Promise<void> {
    if (this.loadingShop) return;
    this.loadingShop = true;
    if (!background) {
      this.loading.set(true);
      this.error.set('');
    }
    try {
      const state = await firstValueFrom(this.api.get(this.staffShop, this.jobsOnly));
      if (this.destroy.destroyed) return;
      this.shop.set(state);
      this.role.set(state.role);
      if (state.role === 'tech' && this.view() === 'orders') this.view.set('history');
      if (state.role === 'foreman' && ['jobs', 'request', 'history', 'photos'].includes(this.view())) this.view.set(this.staffOnly ? 'approvals' : 'orders');
      this.requests.set(state.requests);
      if (!state.jobs.some(job => job.id === this.jobId())) this.jobId.set(state.jobs[0]?.id || '');
    } catch (error) {
      if (this.destroy.destroyed) return;
      if ([401, 403].includes((error as { status: number }).status)) {
        this.shop.set(null);
        this.requests.set([]);
        this.resetJobPhoto();
        this.liftEdit.set(null);
        this.closeReview();
        this.reportError(error, 'Job Portal access is unavailable.');
      } else if (!background) this.reportError(error, 'Could not load the Job Portal.');
    } finally {
      this.loadingShop = false;
      this.loading.set(false);
    }
  }

  signOutStaff(): void {
    if (!this.saving()) this.auth.signOut('/login');
  }

  switchRole(role: PreviewRole): void {
    if (this.connected || this.role() === role) return;
    this.role.set(role);
    this.switchView(role === 'tech' ? 'request' : 'approvals');
  }

  switchView(view: PreviewView): void {
    this.view.set(view);
    this.feedback.set('');
    this.closeReview();
    this.closeLift();
  }

  selectWorkOrder(id: string): void {
    this.openJobId.set(id);
    this.closeLift();
    this.error.set('');
    this.feedback.set('');
  }

  openJobTool(job: PortalWorkOrder, view: 'request' | 'photos'): void {
    this.pickPhotoJob(job.id);
    this.switchView(view);
  }

  formatAppointment(appointment: JobAppointment, timeZone: string): string {
    const format = new Intl.DateTimeFormat('en-US', {
      timeZone, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short'
    });
    return format.formatRange(new Date(appointment.start), new Date(appointment.end));
  }

  editLift(appointment: JobAppointment): void {
    if (this.saving() || !appointment.editable) return;
    this.liftEdit.set(appointment);
    this.nextLift.set('');
    this.error.set('');
    this.feedback.set('');
  }

  closeLift(): void {
    this.liftEdit.set(null);
    this.nextLift.set('');
  }

  async saveLift(): Promise<void> {
    const job = this.openJob();
    const current = this.liftEdit();
    const next = this.nextLift();
    if (!job || !current || next === current.resource || this.saving() ||
        !current.lifts.some(lift => lift.id === next && lift.available)) return;
    this.saving.set(true);
    this.error.set('');
    try {
      const result = await firstValueFrom(this.api.moveLift(job.id, current, next, this.staffShop, this.jobsOnly));
      this.closeLift();
      this.feedback.set(result.warning || 'Lift updated.');
      await this.reloadShop();
    } catch (error) {
      if ((error as { status?: number }).status === 409) {
        this.closeLift();
        await this.reloadShop();
      }
      this.reportError(error, 'Could not change the lift.');
    } finally {
      this.saving.set(false);
    }
  }

  pickPhotoJob(id: string): void {
    this.jobId.set(id);
    this.resetJobPhoto();
    this.feedback.set('');
    this.error.set('');
  }

  chooseJobPhoto(input: HTMLInputElement): void {
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    this.error.set('');
    if (!canResizeJobPhoto(file)) {
      this.error.set('Choose a JPEG, PNG, WebP, or HEIC photo under 25 MB.');
      return;
    }
    this.resetJobPhoto();
    this.jobPhoto.set(file);
    this.photoPreview.set(URL.createObjectURL(file));
    this.feedback.set('');
  }

  async saveCapturedPhoto(share: boolean): Promise<void> {
    const job = this.selectedJob();
    const file = this.jobPhoto();
    if (!job || !file || this.saving()) return;
    this.saving.set(true);
    this.error.set('');
    this.feedback.set('');
    try {
      if (!this.savedPhoto()) {
        const compressed = await compactJobPhoto(file);
        const dataUrl = await this.attachments.fileToDataUrl(compressed);
        const saved = await firstValueFrom(this.api.saveJobPhoto(job.id, dataUrl, this.staffShop, this.jobsOnly));
        this.savedPhoto.set(saved.id);
      }
      if (share) {
        const result = await firstValueFrom(this.api.shareJobPhoto(job.id, this.savedPhoto(), this.staffShop, this.jobsOnly));
        this.feedback.set(result.simulated ? 'Photo shared. Mock SMS logged.' : 'Photo shared. Portal link sent.');
      } else {
        this.feedback.set('Photo saved privately to the job.');
      }
      this.resetJobPhoto();
    } catch (error) {
      const detail = error as { error?: { shared?: boolean; error?: string }; message?: string };
      if (detail.error?.shared) this.photoShared.set(true);
      const message = detail.error?.error || detail.message || 'Could not save the photo.';
      this.error.set(this.photoShared() ? `The photo is in the portal, but the text wasn’t confirmed. ${message}`
        : this.savedPhoto() ? `The photo is saved to the job. ${message}` : message);
    } finally {
      this.saving.set(false);
    }
  }

  resetJobPhoto(): void {
    if (this.photoPreview()) URL.revokeObjectURL(this.photoPreview());
    this.photoPreview.set('');
    this.jobPhoto.set(null);
    this.savedPhoto.set('');
    this.photoShared.set(false);
  }

  jobFor(id: string) {
    return this.jobs().find(job => job.id === id);
  }

  requestNumber(request: PreviewRequest): string {
    return typeof request.id === 'number' ? String(request.id) : request.id.slice(0, 8).toUpperCase();
  }

  quantityFor(part: PreviewPart): number {
    return this.draft().find(line => line.part.sku === part.sku)?.quantity ?? 0;
  }

  setQuantity(part: PreviewPart, value: number): void {
    if (!Number.isFinite(value)) return;
    const quantity = Math.max(0, Math.min(part.stock, Math.floor(value)));
    this.draft.update(lines => {
      if (!quantity) return lines.filter(line => line.part.sku !== part.sku);
      if (!lines.some(line => line.part.sku === part.sku)) return [...lines, { part, quantity }];
      return lines.map(line => line.part.sku === part.sku ? { ...line, quantity } : line);
    });
  }

  selectPhoto(input: HTMLInputElement): void {
    this.photo.set(input.files?.[0]);
  }

  async submitRequest(): Promise<void> {
    const lines = this.draft();
    const job = this.selectedJob();
    if ((!this.connected && this.role() !== 'tech') || !lines.length || !job || this.saving()) return;
    if (this.connected) {
      this.saving.set(true);
      this.error.set('');
      this.draftRequestId ||= crypto.randomUUID();
      try {
        const request = await firstValueFrom(this.api.create({
          id: this.draftRequestId, jobId: job.id, urgency: this.urgency(), note: this.note(),
          lines: lines.map(line => ({ sku: line.part.sku, quantity: line.quantity }))
        }, this.staffShop));
        this.draftRequestId = '';
        this.finishRequest(request);
        await this.reloadShop();
      } catch (error) {
        this.reportError(error, 'Could not save this request.');
      } finally {
        this.saving.set(false);
      }
      return;
    }
    const id = this.nextRequestId++;
    const request: PreviewRequest = {
      id, jobId: this.jobId(), lines, urgency: this.urgency(), note: this.note().trim(),
      photo: this.photo(), status: 'Waiting'
    };
    this.requests.update(requests => [...requests, request]);
    this.finishRequest(request);
  }

  private finishRequest(request: PreviewRequest): void {
    this.draft.set([]);
    this.note.set('');
    this.photo.set(undefined);
    this.urgency.set('Today');
    this.switchView('history');
    const number = this.requestNumber(request);
    this.feedback.set(this.connected
      ? `Request #${number} sent to an approver.`
      : `Sample request #${number} saved in preview only.`);
  }

  openReview(request: PreviewRequest): void {
    if ((this.connected && !this.staffOnly) || request.status !== 'Waiting' || !canReview(this.role(), request, this.foremanLimit())) return;
    this.feedback.set('');
    this.decisionNote.set('');
    this.reviewing.set(request);
  }

  closeReview(): void {
    this.reviewing.set(null);
    this.decisionNote.set('');
  }

  async review(approve: boolean): Promise<void> {
    const request = this.requests().find(item => item.id === this.reviewing()?.id);
    if (!request || this.saving() || (!approve && !this.decisionNote().trim())) return;
    if (this.connected) {
      if (!this.staffShop) return;
      this.saving.set(true);
      this.error.set('');
      try {
        const decided = await firstValueFrom(this.api.review(String(request.id), approve, this.decisionNote(), this.staffShop));
        this.requests.update(requests => requests.map(item => item.id === decided.id ? decided : item));
        this.closeReview();
        this.feedback.set(approve ? this.orderFeedback(decided) : 'Request denied. Your reason is visible to the technician.');
        await this.reloadShop();
      } catch (error) { this.reportError(error, 'Could not review the request.'); }
      finally { this.saving.set(false); }
      return;
    }
    const decided = decideRequest(request, this.role(), approve, this.decisionNote());
    if (decided === request) return;
    this.requests.update(requests => requests.map(item => item.id === decided.id ? decided : item));
    this.closeReview();
    this.feedback.set(approve
      ? `Simulated order ${decided.orderNumber} confirmed. The existing sample invoice was updated.`
      : `Request #${decided.id} denied. Your note is visible to the technician.`);
  }

  markArrived(request: PreviewRequest): void {
    if (this.connected || !canReview(this.role(), request)) return;
    this.requests.update(requests => requests.map(item =>
      item.id === request.id && item.status === 'Ordered' ? { ...item, status: 'Arrived' } : item
    ));
  }

  async retryInvoice(request: PreviewRequest): Promise<void> {
    if (!this.connected || request.invoiceSynced || this.saving()) return;
    this.saving.set(true);
    this.error.set('');
    try {
      const result = await firstValueFrom(this.api.syncInvoice(String(request.id)));
      this.feedback.set(this.orderFeedback({ ...request, ...result }));
      await this.reloadShop();
    } catch (error) {
      this.reportError(error, 'Could not retry the invoice update.');
    } finally {
      this.saving.set(false);
    }
  }

  async retryPurchaseOrder(request: PreviewRequest): Promise<void> {
    if (!this.connected || request.purchaseOrderId || this.saving()) return;
    this.saving.set(true);
    this.error.set('');
    try {
      const result = await firstValueFrom(this.api.syncPurchaseOrder(String(request.id)));
      this.feedback.set(this.orderFeedback(result));
      await this.reloadShop();
    } catch (error) {
      this.reportError(error, 'Could not set up the purchase order.');
    } finally {
      this.saving.set(false);
    }
  }

  private orderFeedback(request: PreviewRequest): string {
    const invoice = request.invoiceSynced ? 'Added to the existing invoice.' : request.syncError || 'Invoice update pending.';
    const po = request.purchaseOrderId ? 'Ready to receive in Purchase Orders.' : request.purchaseOrderError || 'Purchase order setup pending.';
    return `Simulated order ${request.orderNumber} confirmed. ${po} ${invoice}`;
  }

  private reportError(error: unknown, fallback: string): void {
    const body = (error as { error?: { error?: string } })?.error;
    this.error.set(body?.error || fallback);
  }
}
