import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { storefrontOrderError } from '../../services/exodus-orders.service';
import type { StorefrontForm } from '../exodus-website-preview/exodus-storefront.models';

const endpoint = '/api/exodus-storefront/admin';

@Component({
  selector: 'app-website-quote-form-settings',
  imports: [FormsModule, RouterLink],
  template: `
    @if (form(); as currentForm) {
      <section class="card ui-card app-surface mb-3" aria-labelledby="website-quote-form-title">
        <header class="card-header ui-card-header">
          <h2 class="card-title ui-card-title" id="website-quote-form-title">Website contact form</h2>
        </header>
        <form class="card-body ui-card-content d-grid gap-3" #quoteSettings="ngForm" (ngSubmit)="quoteSettings.valid && save()">
          <p class="text-secondary mb-0">New requests appear in the Leads lane on the <a routerLink="/dashboard">Dashboard</a>.</p>
          <label>Submit button text for specific inquiries<input name="label" class="form-control" [(ngModel)]="currentForm.buttonLabel" maxlength="60" required></label>
          <label>Confirmation message<textarea name="confirmation" class="form-control" [(ngModel)]="currentForm.confirmation" maxlength="240" rows="3" required></textarea></label>
          <label class="form-check mb-0">
            <input name="includeBudget" type="checkbox" class="form-check-input" [(ngModel)]="currentForm.includeBudget">
            <span class="form-check-label">Ask for an optional build budget on specific inquiries</span>
          </label>
          @if (saveError()) { <p class="alert alert-danger mb-0" role="alert">{{ saveError() }}</p> }
          @if (notice()) { <p class="text-success mb-0" role="status">{{ notice() }}</p> }
          <div><button type="submit" class="btn btn-primary" [disabled]="saving() || quoteSettings.invalid">Publish contact form settings</button></div>
        </form>
      </section>
    } @else if (loadError()) {
      <div class="alert alert-warning" role="alert">{{ loadError() }}</div>
      <button type="button" class="btn btn-outline-primary mb-3" (click)="load()">Retry contact form settings</button>
    }
  `
})
export class WebsiteQuoteFormSettingsComponent {
  private readonly http = inject(HttpClient);
  readonly form = signal<StorefrontForm | null>(null);
  readonly saving = signal(false);
  readonly loadError = signal('');
  readonly saveError = signal('');
  readonly notice = signal('');

  constructor() { void this.load(); }

  async load(): Promise<void> {
    this.loadError.set('');
    try {
      const response = await firstValueFrom(this.http.get<{ form: StorefrontForm }>(endpoint, { params: { section: 'website' } }));
      this.form.set(response.form);
    } catch (error) {
      if (!(error instanceof HttpErrorResponse && error.status === 404)) {
        this.loadError.set(storefrontOrderError(error, 'The website contact form could not be loaded.'));
      }
    }
  }

  async save(): Promise<void> {
    const form = this.form();
    if (!form || this.saving()) return;
    this.saving.set(true);
    this.saveError.set('');
    this.notice.set('');
    try {
      const response = await firstValueFrom(this.http.post<{ form: StorefrontForm }>(endpoint, { action: 'save-form', ...form }));
      this.form.set(response.form);
      this.notice.set('Contact form settings published.');
    } catch (error) {
      this.saveError.set(storefrontOrderError(error, 'The contact form could not be saved.'));
    } finally {
      this.saving.set(false);
    }
  }
}
