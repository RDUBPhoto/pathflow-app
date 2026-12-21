import { Component, ViewEncapsulation, inject } from '@angular/core';
import { RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { ExodusOrdersService } from '../../services/exodus-orders.service';

@Component({
  selector: 'app-exodus-storefront-shell',
  standalone: true,
  encapsulation: ViewEncapsulation.None,
  imports: [RouterLink, RouterLinkActive, RouterOutlet],
  template: `
    <header class="d-flex flex-wrap align-items-center justify-content-between gap-2 mb-3">
      <h1 class="mb-0">Website &amp; Store</h1>
      <div class="d-flex flex-wrap align-items-center gap-2">
        @if (ownerPreviewUrl(); as previewUrl) {
          <a class="btn btn-outline-secondary" href="https://exodus4x4.com/" target="_blank" rel="noopener">View live site</a>
          <a class="btn btn-outline-primary" [href]="previewUrl" target="_blank" rel="noopener">View preview</a>
        } @else {
          <a class="btn btn-primary" [href]="websiteUrl()" target="_blank" rel="noopener">View website</a>
        }
        @if (!websiteEnabled()) { <span class="badge bg-secondary text-white">Pathflow storefront off</span> }
      </div>
    </header>
    <nav class="nav nav-tabs mb-3" aria-label="Website and store sections">
      <a class="nav-link" routerLink="website" routerLinkActive="active" ariaCurrentWhenActive="page">Overview</a>
      <a class="nav-link" routerLink="orders" routerLinkActive="active" ariaCurrentWhenActive="page"
        [attr.aria-label]="unreadCount() ? 'Orders, ' + unreadCount() + ' new' : 'Orders'">
        Orders
        @if (unreadCount()) { <span class="badge bg-red text-white ms-2" aria-hidden="true">{{ unreadCount() }}</span> }
      </a>
      <a class="nav-link" routerLink="products" routerLinkActive="active" ariaCurrentWhenActive="page">Products</a>
      <a class="nav-link" routerLink="shipping" routerLinkActive="active" ariaCurrentWhenActive="page">Shipping</a>
      <a class="nav-link" [routerLink]="editorPreviewAvailable() ? 'owner-preview-editor' : 'editor'" routerLinkActive="active" ariaCurrentWhenActive="page">Site editor</a>
      <a class="nav-link" routerLink="settings" routerLinkActive="active" ariaCurrentWhenActive="page">Website settings</a>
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
  readonly unreadCount = this.orders.unreadCount;
  readonly websiteUrl = this.orders.websiteUrl;
  readonly websiteEnabled = this.orders.websiteEnabled;
  readonly ownerPreviewUrl = this.orders.ownerPreviewUrl;
  readonly editorPreviewAvailable = this.orders.editorPreviewAvailable;
}
