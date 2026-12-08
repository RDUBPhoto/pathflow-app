import { CurrencyPipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { EMPTY, Observable, Subject, catchError, filter, merge, switchMap, timeout, timer } from 'rxjs';
import { AuthService } from '../../auth/auth.service';
import { PartsRequestAlerts, PartsRequestsApiService } from '../../pages/parts-requests-preview/parts-requests-api.service';
import { PreviewRequest, cost } from '../../pages/parts-requests-preview/parts-requests-preview.model';
import { TenantContextService } from '../../services/tenant-context.service';
import { UiIcon } from '../../ui/icons';
import { UiModal } from '../../ui/overlays';

type AlertKind = keyof PartsRequestAlerts;

@Component({
  selector: 'app-parts-request-alerts',
  imports: [CurrencyPipe, FormsModule, RouterLink, UiIcon, UiModal],
  templateUrl: './parts-request-alerts.component.html',
  styleUrl: './parts-request-alerts.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class PartsRequestAlertsComponent {
  private readonly api = inject(PartsRequestsApiService);
  private readonly auth = inject(AuthService);
  private readonly tenant = inject(TenantContextService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly refresh = new Subject<void>();
  private readonly scope = computed(() => {
    const user = this.auth.user();
    return user ? JSON.stringify([this.tenant.tenantId(), user.id, user.email]) : '';
  });

  readonly alerts = signal<PartsRequestAlerts>({ approvals: [], denials: [] });
  readonly review = signal<{ kind: AlertKind; id: PreviewRequest['id'] } | null>(null);
  readonly note = signal('');
  readonly saving = signal(false);
  readonly error = signal('');
  readonly announcement = signal('');
  readonly followUp = signal('');
  readonly cost = cost;
  readonly queue = computed(() => {
    const review = this.review();
    return review ? this.alerts()[review.kind] : [];
  });
  readonly selected = computed(() => this.queue().find(request => request.id === this.review()?.id));
  readonly isApproval = computed(() => this.review()?.kind === 'approvals');

  constructor() {
    effect(onCleanup => {
      const scope = this.scope();
      this.alerts.set({ approvals: [], denials: [] });
      this.review.set(null);
      this.note.set('');
      this.error.set('');
      this.announcement.set('');
      this.followUp.set('');
      this.saving.set(false);
      if (!scope) return;
      const subscription = merge(timer(0, 15000), this.refresh).pipe(
        filter(() => !this.saving()),
        switchMap(() => this.api.getAlerts().pipe(timeout(12000), catchError(() => EMPTY)))
      ).subscribe(alerts => this.alerts.set({
        approvals: Array.isArray(alerts?.approvals) ? alerts.approvals : [],
        denials: Array.isArray(alerts?.denials) ? alerts.denials : []
      }));
      onCleanup(() => subscription.unsubscribe());
    });
  }

  open(kind: AlertKind, entry = this.alerts()[kind][0]): void {
    if (!entry || this.saving()) return;
    this.note.set('');
    this.error.set('');
    this.review.set({ kind, id: entry.id });
  }

  close(): void {
    if (this.saving()) return;
    this.review.set(null);
    this.note.set('');
    this.error.set('');
  }

  selectRequest(id: PreviewRequest['id']): void {
    const entry = this.queue().find(request => request.id === id);
    const kind = this.review()?.kind;
    if (entry && kind) this.open(kind, entry);
  }

  submit(action: 'approve' | 'deny' | 'acknowledge'): void {
    const entry = this.selected();
    const review = this.review();
    if (!entry || !review || this.saving() || (action === 'acknowledge') !== (review.kind === 'denials')) return;
    const note = this.note().trim();
    if (action === 'deny' && !note) return;
    const scope = this.scope();
    this.saving.set(true);
    this.error.set('');
    const response: Observable<{ ok: boolean } | PreviewRequest> = action === 'acknowledge'
      ? this.api.acknowledgeDenial(String(entry.id), entry.manual)
      : this.api.review(String(entry.id), action === 'approve', note, undefined, entry.manual);
    response.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: result => {
        if (scope !== this.scope()) return;
        this.alerts.update(alerts => ({
          ...alerts, [review.kind]: alerts[review.kind].filter(request => request.id !== entry.id)
        }));
        this.announcement.set(action === 'approve' ? (entry.manual ? 'Parts request approved for ordering.' : 'Parts request approved.')
          : action === 'deny' ? 'Parts request denied. The reason was sent to the requester.' : 'Denial marked read.');
        if (action === 'approve' && 'invoiceSynced' in result && (!result.invoiceSynced || !result.purchaseOrderId)) {
          this.followUp.set('Request approved. The order needs follow-up.');
        }
        this.saving.set(false);
        this.close();
        this.refresh.next();
      },
      error: err => {
        if (scope !== this.scope()) return;
        this.error.set(err?.error?.error || 'Could not update this parts request. Try again.');
        this.saving.set(false);
        if (err?.status === 409 || err?.status === 404) this.refresh.next();
      }
    });
  }
}
