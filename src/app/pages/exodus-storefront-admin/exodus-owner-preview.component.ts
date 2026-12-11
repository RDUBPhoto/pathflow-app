import { Component, OnInit, inject, signal } from '@angular/core';
import { DomSanitizer, SafeResourceUrl } from '@angular/platform-browser';
import { ExodusOrdersService, storefrontOrderError } from '../../services/exodus-orders.service';
import { TrailBlock } from '../../ui/trail-loader';

@Component({
  selector: 'app-exodus-owner-preview',
  standalone: true,
  imports: [TrailBlock],
  template: `
    <ng-container [trailBlock]="loading()" trailLabel="Opening the site editor…"></ng-container>
    @if (error()) {
      <div class="alert alert-warning d-flex flex-wrap align-items-center justify-content-between gap-2" role="alert">
        <span>{{ error() }}</span>
        <button type="button" class="btn btn-outline-secondary" (click)="open()">Try again</button>
      </div>
    }
    @if (url(); as editorUrl) {
      <iframe [src]="editorUrl" title="Exodus 4x4 preview site editor" referrerpolicy="no-referrer" allowfullscreen></iframe>
    }
  `,
  styles: [`
    :host { display: block; }
    iframe {
      display: block;
      width: 100%;
      height: max(640px, calc(100dvh - 215px));
      border: 1px solid var(--bs-border-color);
      border-radius: .375rem;
    }
  `]
})
export default class ExodusOwnerPreviewComponent implements OnInit {
  private readonly orders = inject(ExodusOrdersService);
  private readonly sanitizer = inject(DomSanitizer);
  readonly loading = signal(false);
  readonly error = signal('');
  readonly url = signal<SafeResourceUrl | null>(null);

  ngOnInit(): void {
    void this.open();
  }

  async open(): Promise<void> {
    if (this.loading()) return;
    this.loading.set(true);
    this.error.set('');
    try {
      const { url } = await this.orders.openEditorPreview();
      const target = new URL(url);
      if (target.protocol !== 'https:' || target.username || target.password || target.search ||
          target.pathname !== '/exodus-editor-preview' || !/^#[a-f0-9]{64}\.\d{13}\.[a-f0-9]{64}$/.test(target.hash)) {
        throw new Error('Invalid editor launch URL.');
      }
      this.url.set(this.sanitizer.bypassSecurityTrustResourceUrl(target.href));
    } catch (error) {
      this.error.set(storefrontOrderError(error, 'The owner preview editor could not be opened.'));
    } finally {
      this.loading.set(false);
    }
  }
}
