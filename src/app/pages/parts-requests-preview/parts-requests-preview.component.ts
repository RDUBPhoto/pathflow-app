import { CommonModule } from '@angular/common';
import { ChangeDetectionStrategy, Component, DestroyRef, OnInit, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { AuthService } from '../../auth/auth.service';
import { UiIcon } from '../../ui/icons';
import { PartsRequestsApiService, ShopRequestsState } from './parts-requests-api.service';
import {
  canReview, cost, decideRequest, FOREMAN_LIMIT, previewInvoice, previewJobs, previewParts, routeTo,
  PreviewLine, PreviewPart, PreviewRequest, PreviewRole, Urgency
} from './parts-requests-preview.model';

type PreviewView = 'request' | 'history' | 'approvals' | 'orders';

@Component({
  selector: 'app-parts-requests-preview',
  imports: [CommonModule, FormsModule, RouterLink, UiIcon],
  templateUrl: './parts-requests-preview.component.html',
  styleUrl: './parts-requests-preview.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export default class PartsRequestsPreviewComponent implements OnInit {
  private readonly api = inject(PartsRequestsApiService);
  private readonly route = inject(ActivatedRoute);
  private readonly auth = inject(AuthService);
  private readonly destroy = inject(DestroyRef);
  readonly connected = this.route.snapshot.data['connected'] === true;
  readonly lookup = this.route.snapshot.data['lookup'] === true;
  readonly staffOnly = this.route.snapshot.data['staffOnly'] === true;
  readonly staffShop = this.staffOnly ? (this.route.snapshot.queryParamMap.get('shop') || 'primary-location') : undefined;
  readonly staffName = computed(() => this.shop()?.staffName || '');
  readonly canManage = computed(() => this.connected && !this.staffOnly && this.auth.isAdmin());
  readonly loginName = signal('');
  readonly loginPin = signal('');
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
  readonly view = signal<PreviewView>('request');
  readonly jobId = signal(this.connected ? '' : previewJobs[0].id);
  readonly search = signal('');
  readonly draft = signal<PreviewLine[]>([]);
  readonly urgency = signal<Urgency>('Today');
  readonly note = signal('');
  readonly photo = signal<File | undefined>(undefined);
  readonly feedback = signal('');
  readonly reviewing = signal<PreviewRequest | null>(null);
  readonly decisionNote = signal('');
  readonly requests = signal<PreviewRequest[]>([]);
  private nextRequestId = 1001;
  private draftRequestId = '';
  private loadingShop = false;
  private sessionGeneration = 0;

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
    if (this.connected) {
      const query = this.route.snapshot.queryParamMap;
      this.jobId.set(query.get('job') || '');
      const view = query.get('view');
      if (view === 'history' || view === 'orders') this.view.set(view);
      void this.reloadShop();
      if (this.staffOnly) {
        const timer = setInterval(() => {
          if (this.staffName() && !this.saving() && !this.reviewing() && this.view() !== 'request') void this.reloadShop(true);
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
    const generation = this.sessionGeneration;
    this.loadingShop = true;
    if (!background) {
      this.loading.set(true);
      this.error.set('');
    }
    try {
      const state = await firstValueFrom(this.api.get(this.staffShop));
      if (generation !== this.sessionGeneration) return;
      this.shop.set(state);
      this.role.set(state.role);
      if (state.role === 'tech' && this.view() === 'orders') this.view.set('history');
      if (this.staffOnly && state.role === 'foreman' && (this.view() === 'request' || this.view() === 'history')) this.view.set('approvals');
      this.requests.set(state.requests);
      if (!state.jobs.some(job => job.id === this.jobId())) this.jobId.set(state.jobs[0]?.id || '');
    } catch (error) {
      if (generation !== this.sessionGeneration) return;
      if (this.staffOnly && (error as { status?: number }).status === 401) this.clearStaffState();
      else if (!background) this.reportError(error, 'Could not load development jobs and requests.');
    } finally {
      this.loadingShop = false;
      this.loading.set(false);
    }
  }

  async signInStaff(): Promise<void> {
    if (!this.staffShop || this.saving() || !this.loginName().trim() || !/^\d{6,10}$/.test(this.loginPin())) return;
    this.error.set('');
    this.saving.set(true);
    try {
      await firstValueFrom(this.api.signInStaff(this.staffShop, this.loginName(), this.loginPin()));
      await this.reloadShop();
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (status === 401) this.error.set('Name or PIN is incorrect.');
      else if (status === 429) this.error.set('Too many attempts. Try again in 15 minutes.');
      else this.reportError(error, 'Could not sign in to Parts Requests.');
    } finally {
      this.loginPin.set('');
      this.saving.set(false);
    }
  }

  async signOutStaff(): Promise<void> {
    if (!this.staffShop || this.saving()) return;
    this.saving.set(true);
    try {
      await firstValueFrom(this.api.signOutStaff(this.staffShop));
      this.sessionGeneration++;
      this.clearStaffState();
      this.error.set('');
    } catch (error) { this.reportError(error, 'Could not sign out.'); }
    finally { this.saving.set(false); }
  }

  private clearStaffState(): void {
    this.shop.set(null);
    this.requests.set([]);
    this.draft.set([]);
    this.draftRequestId = '';
    this.role.set('tech');
    this.jobId.set('');
    this.note.set('');
    this.search.set('');
    this.switchView('request');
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
