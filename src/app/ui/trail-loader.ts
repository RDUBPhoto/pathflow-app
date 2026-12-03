import { ChangeDetectionStrategy, Component, Directive, ElementRef, Injectable, afterRenderEffect, computed, effect, inject, input, signal, untracked, viewChild } from '@angular/core';

type TrailCopy = { label: string; detail?: string };
type PendingTrail = () => TrailCopy;
export const TRAIL_VEHICLES = ['pickup', 'jeep', 'gladiator', 'bronco', 'super-duty'] as const;
type TrailVehicle = typeof TRAIL_VEHICLES[number];

@Injectable({ providedIn: 'root' })
export class TrailLoadingService {
  private readonly pending = signal<PendingTrail[]>([]);
  private readonly vehicle = signal<TrailVehicle | null>(null);
  private readonly visible = signal(false);
  private order: TrailVehicle[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  readonly current = computed(() => {
    const request = this.pending().at(-1);
    const vehicle = this.vehicle();
    return this.visible() && request && vehicle ? { ...request(), vehicle } : null;
  });

  begin(copy: TrailCopy | PendingTrail): () => void {
    const request: PendingTrail = () => typeof copy === 'function' ? copy() : copy;
    this.pending.update(pending => [...pending, request]);
    if (this.timer === undefined && !this.visible()) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.vehicle.set(this.pickVehicle());
        this.visible.set(true);
      }, 220);
    }
    return () => {
      this.pending.update(pending => pending.filter(item => item !== request));
      if (this.pending().length) return;
      clearTimeout(this.timer);
      this.timer = undefined;
      this.visible.set(false);
    };
  }

  private pickVehicle(): TrailVehicle {
    if (!this.order.length) {
      this.order = [...TRAIL_VEHICLES];
      const last = this.order.length - 1;
      for (let i = last; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [this.order[i], this.order[j]] = [this.order[j], this.order[i]];
      }
      // Avoid a repeat across the boundary between two shuffles.
      if (this.order[last] === this.vehicle()) {
        const j = Math.floor(Math.random() * last);
        [this.order[last], this.order[j]] = [this.order[j], this.order[last]];
      }
    }
    return this.order.pop()!;
  }
}

@Directive({ selector: '[trailBlock]' })
export class TrailBlock {
  readonly active = input.required<boolean>({ alias: 'trailBlock' });
  readonly label = input('Loading...', { alias: 'trailLabel' });
  readonly detail = input('', { alias: 'trailDetail' });
  private readonly loader = inject(TrailLoadingService);

  constructor() {
    effect(onCleanup => {
      if (!this.active()) return;
      onCleanup(untracked(() => this.loader.begin(() => ({ label: this.label(), detail: this.detail() }))));
    });
  }
}

@Component({
  selector: 'app-trail-overlay',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <dialog #overlay class="trail-overlay" aria-labelledby="trail-overlay-name"
      [attr.aria-describedby]="loading.current()?.detail ? 'trail-overlay-detail' : null" (cancel)="$event.preventDefault()">
      @if (loading.current(); as view) {
        <div class="trail-overlay-content" tabindex="-1" autofocus>
          <div class="trail-stage" aria-hidden="true">
            <span class="trail-rig" [style.background-image]="'url(/trail-loader/' + view.vehicle + '.svg)'"></span>
          </div>
          <div role="status" aria-live="polite" aria-atomic="true">
            <div class="trail-overlay-name" id="trail-overlay-name">{{ view.label }}</div>
            @if (view.detail) { <div class="trail-overlay-detail" id="trail-overlay-detail">{{ view.detail }}</div> }
          </div>
        </div>
      }
    </dialog>
  `
})
export class TrailOverlay {
  readonly loading = inject(TrailLoadingService);
  private readonly dialog = viewChild.required<ElementRef<HTMLDialogElement>>('overlay');

  constructor() {
    afterRenderEffect({ write: () => {
      const dialog = this.dialog().nativeElement;
      if (this.loading.current()) {
        if (!dialog.open) dialog.showModal();
      } else if (dialog.open) dialog.close();
    } });
  }
}
