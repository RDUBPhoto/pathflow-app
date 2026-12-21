import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { UiIcon } from './icons';

const marks = new Map([
  ['YouTube',       { icon: 'brand-youtube', color: '#e21b22' }],
  ['Facebook',      { icon: 'brand-facebook', color: '#1877f2' }],
  ['Instagram',     { icon: 'brand-instagram', color: '#ce2462' }],
  ['Google Search', { icon: 'brand-google', color: '#2563db' }],
  ['Friend',        { icon: 'users', color: '#7049b9' }],
  ['Drove By',      { icon: 'car', color: '#915413' }],
  ['Other',         { icon: 'message-dots', color: '#44566c' }]
]);

@Component({
  selector: 'app-lead-source',
  standalone: true,
  imports: [UiIcon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (mark(); as brand) {
      <span class="mark"><ui-icon [name]="brand.icon" [style.color]="brand.color" /></span>
      {{ source() }}
    } @else {
      <span class="missing">Not provided</span>
    }
  `,
  styles: [`
    :host { display: inline-flex; align-items: center; gap: 7px; font-weight: 600; color: var(--app-text); }
    .mark { display: grid; place-items: center; background: #fff; border-radius: 5px; width: 23px; height: 23px; }
    ui-icon { width: 18px; height: 18px; }
    .missing { color: var(--app-text-muted); font-weight: 400; }
  `]
})
export class LeadSourceComponent {
  readonly source = input.required<string>();
  readonly mark = computed(() => marks.get(this.source()));
}
