import { CommonModule } from '@angular/common';
import { TrailBlock } from '../../ui/trail-loader';
import { HttpErrorResponse } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, afterRenderEffect, computed, inject, signal, viewChild } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { combineLatest, firstValueFrom } from 'rxjs';
import { CustomerPortalApi, CustomerVisit, PortalVisitStep } from '../../services/customer-portal-api.service';
import { QuoteResponseAction, QuoteResponseApiService } from '../../services/quote-response-api.service';
import { UiIcon } from '../../ui/icons';
import { appointmentCalendarLinks } from '../../utils/appointment-calendar-links';
import { QUOTE_LABOR_NOTICE } from '../../utils/quote-labor';
import { downloadPortalDocument, portalDocument, PortalDocumentKind } from './portal-document';
import { SharedPhotosComponent } from './shared-photos.component';

@Component({
  standalone: true,
  imports: [CommonModule, RouterLink, UiIcon, TrailBlock, SharedPhotosComponent],
  templateUrl: './customer-portal.component.html',
  changeDetection: ChangeDetectionStrategy.Eager,
  styleUrl: './customer-portal.component.scss'
})
export default class CustomerPortalComponent {
  private readonly route = inject(ActivatedRoute);
  private readonly portal = inject(CustomerPortalApi);
  private readonly quotes = inject(QuoteResponseApiService);
  private readonly destroyRef = inject(DestroyRef);
  readonly tenant = signal('');
  readonly token = signal('');
  readonly visit = signal<CustomerVisit | null>(null);
  readonly failedLogoUrl = signal('');
  readonly quoteLaborNotice = QUOTE_LABOR_NOTICE;
  readonly loading = signal(true);
  readonly error = signal('');
  readonly decisionError = signal('');
  readonly pendingDecision = signal<QuoteResponseAction | null>(null);
  readonly message = signal('');
  readonly timeline = computed(() => this.visit()?.timeline || []);
  readonly expandedStep = signal<string | null>(null);
  private readonly timelineTrack = viewChild<ElementRef<HTMLOListElement>>('timelineTrack');
  readonly downloadBusy = signal('');
  readonly downloadError = signal('');
  readonly appointmentWhen = computed(() => {
    const appointment = this.visit()?.appointment;
    if (!appointment) return '';
    const start = new Date(appointment.start);
    const end = new Date(appointment.end);
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: appointment.timeZone, weekday: 'short', month: 'short', day: 'numeric', year: 'numeric',
      hour: 'numeric', minute: '2-digit', timeZoneName: 'short'
    });
    const zone = (date: Date) => formatter.formatToParts(date).find(part => part.type === 'timeZoneName')?.value;
    return zone(start) === zone(end) && formatter.formatRange
      ? formatter.formatRange(start, end)
      : `${formatter.format(start)} - ${formatter.format(end)}`;
  });
  readonly calendarLinks = computed(() => {
    const visit = this.visit();
    if (!visit?.appointment) return null;
    return appointmentCalendarLinks({
      ...visit.appointment,
      title: visit.businessName ? `${visit.businessName} appointment` : 'Service appointment',
      location: visit.businessContact?.address
    });
  });
  private loadGeneration = 0;

  constructor() {
    combineLatest([this.route.paramMap, this.route.fragment]).pipe(takeUntilDestroyed(this.destroyRef)).subscribe(([params, token]) => {
      this.tenant.set(params.get('tenant') || '');
      this.token.set(token || '');
      this.visit.set(null);
      this.failedLogoUrl.set('');
      this.message.set('');
      this.decisionError.set('');
      this.pendingDecision.set(null);
      this.expandedStep.set(null);
      this.downloadError.set('');
      void this.load();
    });
    afterRenderEffect({
      earlyRead: () => {
        const track = this.timelineTrack()?.nativeElement;
        const expanded = this.timeline().some(step => this.isStepExpanded(step));
        if (!track || !expanded || track.scrollWidth <= track.clientWidth) return;
        const step = track.querySelector('[aria-expanded="true"]')?.getBoundingClientRect();
        const strip = track.getBoundingClientRect();
        if (!step || (step.left >= strip.left && step.right <= strip.right)) return;
        return { track, left: track.scrollLeft + step.left - strip.left - (track.clientWidth - step.width) / 2 };
      },
      write: position => {
        const target = position();
        if (target) target.track.scrollLeft = target.left;
      }
    });
  }

  async load(): Promise<void> {
    const generation = ++this.loadGeneration;
    this.loading.set(true);
    this.error.set('');
    try {
      const visit = await this.portal.read(this.tenant(), this.token());
      if (generation === this.loadGeneration) {
        const expanded = this.expandedStep();
        if (expanded && !visit.timeline.some(step => step.id === expanded)) this.expandedStep.set(null);
        this.failedLogoUrl.set('');
        this.visit.set(visit);
      }
    } catch (error) {
      if (generation !== this.loadGeneration) return;
      this.visit.set(null);
      this.error.set(this.errorMessage(error, 'Could not open your visit. Please try again.'));
    } finally {
      if (generation === this.loadGeneration) this.loading.set(false);
    }
  }

  async respond(action: QuoteResponseAction): Promise<void> {
    const quote = this.visit()?.quote;
    if (!quote?.canRespond || this.pendingDecision()) return;
    const tenant = this.tenant();
    const token = this.token();
    this.pendingDecision.set(action);
    this.decisionError.set('');
    try {
      const result = await firstValueFrom(this.quotes.capture({
        quoteId: quote.id, action, publicToken: token, tenantId: tenant
      }));
      if (token !== this.token() || tenant !== this.tenant()) return;
      if (!result.ok) throw new Error('The decision could not be saved.');
      this.visit.update(visit => visit ? {
        ...visit, quote: { ...quote, stage: result.stage, canRespond: false }
      } : null);
      this.message.set(result.stage === 'accepted' ? 'Quote accepted.' : 'Quote declined.');
      await this.load();
    } catch (error) {
      if (token === this.token() && tenant === this.tenant()) {
        this.decisionError.set(this.errorMessage(error, 'Could not save your decision. Refresh the visit and try again.'));
      }
    } finally {
      if (token === this.token() && tenant === this.tenant()) this.pendingDecision.set(null);
    }
  }

  isStepExpanded(step: PortalVisitStep): boolean {
    return this.expandedStep() === null ? step.state === 'current' || step.state === 'closed' : this.expandedStep() === step.id;
  }

  toggleStep(step: PortalVisitStep): void {
    this.expandedStep.set(this.isStepExpanded(step) ? '' : step.id);
  }

  stepStateLabel(step: PortalVisitStep): string {
    if (step.id === 'schedule' && step.state === 'current') return 'Confirmed';
    if (step.id === 'awaiting-schedule') return 'Pending';
    if (step.state === 'upcoming' && this.timeline().some(item => item.state === 'closed')) return 'Not started';
    return { complete: 'Complete', current: 'You are here', upcoming: 'Upcoming', closed: 'Closed', due: 'Balance due' }[step.state];
  }

  async downloadPdf(kind: PortalDocumentKind, index?: number): Promise<void> {
    const visit = this.visit();
    if (!visit || this.downloadBusy()) return;
    const document = portalDocument(visit, kind, index);
    if (!document) return;
    this.downloadBusy.set(kind + (index ?? ''));
    this.downloadError.set('');
    try {
      await downloadPortalDocument(document);
    } catch {
      this.downloadError.set('Could not download this PDF. Please try again.');
    } finally {
      this.downloadBusy.set('');
    }
  }

  downloadCalendar(file: string): void {
    const url = URL.createObjectURL(new Blob([file], { type: 'text/calendar;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'appointment.ics';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  private errorMessage(error: unknown, fallback: string): string {
    return error instanceof HttpErrorResponse ? String(error.error?.error || fallback) : fallback;
  }
}
