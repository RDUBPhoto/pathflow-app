import { DOCUMENT } from '@angular/common';
import { Component, ViewEncapsulation, inject, signal } from '@angular/core';
import { RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { ExodusOrdersService, storefrontOrderError } from '../../services/exodus-orders.service';

@Component({
  selector: 'app-exodus-storefront-shell',
  standalone: true,
  encapsulation: ViewEncapsulation.None,
  imports: [RouterLink, RouterLinkActive, RouterOutlet],
  template: `
    <header class="d-flex flex-wrap align-items-center justify-content-between gap-2 mb-3">
      <h1 class="mb-0">Website &amp; Store</h1>
      <div class="d-flex flex-wrap align-items-center gap-2">
        @if (editorPreviewAvailable()) {
          <button type="button" class="btn btn-primary" [disabled]="openingEditor()" (click)="openEditor()">Edit owner preview</button>
        }
        <a class="btn btn-outline-primary" [href]="ownerPreviewUrl() || '/exodus'" target="_blank" rel="noopener">
          {{ ownerPreviewUrl() ? 'View owner preview' : 'View website' }}
        </a>
      </div>
    </header>
    @if (previewError()) { <p class="alert alert-warning" role="alert">{{ previewError() }}</p> }
    <nav class="nav nav-tabs mb-3" aria-label="Website and store sections">
      <a class="nav-link" routerLink="website" routerLinkActive="active" ariaCurrentWhenActive="page">Overview</a>
      <a class="nav-link" routerLink="orders" routerLinkActive="active" ariaCurrentWhenActive="page"
        [attr.aria-label]="unreadCount() ? 'Orders, ' + unreadCount() + ' new' : 'Orders'">
        Orders
        @if (unreadCount()) { <span class="badge bg-red text-white ms-2" aria-hidden="true">{{ unreadCount() }}</span> }
      </a>
      <a class="nav-link" routerLink="products" routerLinkActive="active" ariaCurrentWhenActive="page">Products</a>
      <a class="nav-link" routerLink="shipping" routerLinkActive="active" ariaCurrentWhenActive="page">Shipping</a>
      <a class="nav-link" routerLink="promotions" routerLinkActive="active" ariaCurrentWhenActive="page">Promotions</a>
    </nav>
    <router-outlet></router-outlet>
  `,
  styles: [`
    app-exodus-storefront-shell { display: block; padding: 1.25rem; }
    app-exodus-storefront-shell :is(h1, h2, h3.card-title) {
      font: 400 clamp(1.5rem, 2.6vw, 2rem)/1 "Bebas Neue", Impact, "Arial Narrow", sans-serif;
      text-transform: uppercase;
    }
    app-exodus-storefront-shell > header h1 { font-size: clamp(2.25rem, 5vw, 3.5rem); }
    app-exodus-storefront-shell h3.card-title { font-size: clamp(1.25rem, 2.2vw, 1.5rem); }
  `]
})
export default class ExodusStorefrontShellComponent {
  private readonly orders = inject(ExodusOrdersService);
  private readonly document = inject(DOCUMENT);
  readonly unreadCount = this.orders.unreadCount;
  readonly ownerPreviewUrl = this.orders.ownerPreviewUrl;
  readonly editorPreviewAvailable = this.orders.editorPreviewAvailable;
  readonly openingEditor = signal(false);
  readonly previewError = signal('');

  async openEditor(): Promise<void> {
    if (this.openingEditor()) return;
    this.openingEditor.set(true);
    this.previewError.set('');
    try {
      const { url } = await this.orders.openEditorPreview();
      this.document.location.assign(url);
    } catch (error) {
      this.previewError.set(storefrontOrderError(error, 'The owner preview editor could not be opened.'));
      this.openingEditor.set(false);
    }
  }
}
