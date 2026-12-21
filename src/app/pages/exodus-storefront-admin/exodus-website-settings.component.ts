import { DatePipe } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { ExodusOrdersService, storefrontOrderError } from '../../services/exodus-orders.service';
import { TrailBlock } from '../../ui/trail-loader';
import EmailSenderSettingsComponent from '../admin-settings/email-sender-settings.component';
import type { WebsiteSettings } from '../exodus-website-preview/exodus-storefront.models';

const endpoint = '/api/exodus-storefront/admin';
type WebsiteChange =
  | { action: 'save-website-status'; enabled: boolean }
  | { action: 'save-website-domain'; domain: string }
  | { action: 'check-website-domain' | 'activate-website-domain'; domain: string }
  | { action: 'use-temporary-website-url' };

@Component({
  selector: 'app-exodus-website-settings',
  standalone: true,
  imports: [FormsModule, DatePipe, TrailBlock, EmailSenderSettingsComponent],
  templateUrl: './exodus-website-settings.component.html',
  styles: [`
    :host { display: block; }
    .website-settings-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 26rem), 1fr)); gap: 1rem; align-items: start; }
    .dns-value { overflow-wrap: anywhere; }
  `]
})
export default class ExodusWebsiteSettingsComponent {
  private readonly http = inject(HttpClient);
  private readonly orders = inject(ExodusOrdersService);
  readonly website = signal<WebsiteSettings | null>(null);
  readonly loading = signal(true);
  readonly busy = signal(false);
  readonly loadError = signal('');
  readonly error = signal('');
  readonly notice = signal('');
  enabled = true;
  domain = '';

  constructor() { void this.load(); }

  async load(): Promise<void> {
    this.loading.set(true);
    this.loadError.set('');
    try {
      const { website } = await firstValueFrom(this.http.get<{ website: WebsiteSettings }>(endpoint, { params: { section: 'website-settings' } }));
      this.applyWebsite(website);
    } catch (error) {
      this.loadError.set(storefrontOrderError(error, 'Website settings could not be loaded.'));
    } finally {
      this.loading.set(false);
    }
  }

  async change(change: WebsiteChange, notice: string): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    this.error.set('');
    this.notice.set('');
    try {
      const { website } = await firstValueFrom(this.http.post<{ website: WebsiteSettings }>(endpoint, change));
      this.applyWebsite(website);
      this.orders.refreshSummary();
      this.notice.set(notice);
    } catch (error) {
      this.error.set(storefrontOrderError(error, 'Website settings could not be updated.'));
    } finally {
      this.busy.set(false);
    }
  }

  async copy(value: string): Promise<void> {
    this.notice.set('');
    this.error.set('');
    try {
      await navigator.clipboard.writeText(value);
      this.notice.set('Copied to clipboard.');
    } catch {
      this.error.set('Clipboard is unavailable. Select the value and copy it manually.');
    }
  }

  private applyWebsite(website: WebsiteSettings): void {
    this.website.set(website);
    this.enabled = website.enabled;
    this.domain = website.domain;
  }
}
