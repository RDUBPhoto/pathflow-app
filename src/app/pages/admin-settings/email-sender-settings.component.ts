import { Component, inject, OnInit, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom, forkJoin } from 'rxjs';
import { EmailApiService, EmailSenderConfig, EmailSenderDomain } from '../../services/email-api.service';
import { TrailBlock } from '../../ui/trail-loader';

@Component({
  selector: 'app-email-sender-settings',
  standalone: true,
  imports: [FormsModule, TrailBlock],
  template: `
    <section class="card ui-card app-surface mb-3" aria-label="Customer email sender">
      <div class="card-header ui-card-header">
        <h2 class="card-title ui-card-title mb-0">Customer email sender</h2>
      </div>
      <div class="card-body ui-card-content d-grid gap-3">
        <ng-container [trailBlock]="loading()" trailLabel="Loading email sender…"></ng-container>
        @if (error()) { <div class="alert alert-warning mb-0" role="alert">{{ error() }}</div> }
        @if (notice()) { <p class="text-success mb-0" role="status">{{ notice() }}</p> }
        @if (sender(); as active) {
          <div>Current From address <strong>{{ active.fromEmail || 'Pending setup' }}</strong></div>
        }
        @if (domain(); as setup) {
          <div class="d-flex flex-wrap align-items-center gap-2">
            <strong>{{ setup.domain }}</strong>
            <span class="badge" [class.bg-success]="setup.verified" [class.bg-secondary]="!setup.verified">
              {{ setup.verified ? 'Verified' : 'Awaiting DNS' }}
            </span>
          </div>
          @if (!setup.verified) {
            <p class="text-secondary mb-0">Add these CNAME records at your DNS provider, then check the domain. These records authorize Pathflow to send email for your shop.</p>
            <div class="table-responsive">
              <table class="table table-sm mb-0" aria-label="Email authentication CNAME records">
                <thead><tr><th scope="col">Name</th><th scope="col">Points to</th></tr></thead>
                <tbody>
                  @for (record of setup.records; track record.host) {
                    <tr><td><code>{{ record.host }}</code></td><td><code>{{ record.value }}</code></td></tr>
                  }
                </tbody>
              </table>
            </div>
            <div><button class="btn btn-outline-primary" type="button" [disabled]="busy()" (click)="checkDomain()">Check email domain</button></div>
          }
          <form #senderForm="ngForm" class="row g-3" (ngSubmit)="senderForm.valid && save()">
            <label class="col-md-6">
              <span class="form-label">From address</span>
              <input class="form-control" name="fromEmail" type="email" autocomplete="email" email required [(ngModel)]="fromEmail" [disabled]="busy()">
            </label>
            <label class="col-md-6">
              <span class="form-label">Reply-to address (optional)</span>
              <input class="form-control" name="replyTo" type="email" autocomplete="off" email [(ngModel)]="replyTo" [disabled]="busy()">
            </label>
            <div class="col-12">
              <button class="btn btn-primary" type="submit" [disabled]="busy() || !setup.verified || senderForm.invalid">Save email sender</button>
            </div>
          </form>
        } @else if (!loading() && !error()) {
          <p class="text-secondary mb-0">A sending domain hasn’t been connected for this workspace.</p>
        }
        @if (!loading() && !sender() && error()) {
          <div><button class="btn btn-outline-primary" type="button" (click)="load()">Try again</button></div>
        }
      </div>
    </section>
  `
})
export default class EmailSenderSettingsComponent implements OnInit {
  private readonly emailApi = inject(EmailApiService);
  readonly domain = signal<EmailSenderDomain | null>(null);
  readonly sender = signal<EmailSenderConfig | null>(null);
  readonly loading = signal(true);
  readonly busy = signal(false);
  readonly error = signal('');
  readonly notice = signal('');
  fromEmail = '';
  replyTo = '';

  ngOnInit(): void {
    void this.load();
  }

  async load(): Promise<void> {
    this.loading.set(true);
    this.error.set('');
    try {
      const { sender, setup } = await firstValueFrom(forkJoin({
        sender: this.emailApi.getSenderConfig(),
        setup: this.emailApi.getSenderDomain()
      }));
      this.sender.set(sender.sender);
      this.domain.set(setup.domain);
      this.fromEmail = sender.sender.source === 'tenant' ? sender.sender.fromEmail : setup.domain?.suggestedFrom || '';
      this.replyTo = sender.sender.replyTo;
    } catch {
      this.error.set('Email sender settings could not be loaded.');
    } finally {
      this.loading.set(false);
    }
  }

  async checkDomain(): Promise<void> {
    await this.update(async () => {
      const { domain } = await firstValueFrom(this.emailApi.checkSenderDomain());
      this.domain.set(domain);
      return domain?.verified ? 'Email domain verified.' : 'SendGrid is still waiting for the DNS records.';
    });
  }

  async save(): Promise<void> {
    if (!this.domain()?.verified) return;
    await this.update(async () => {
      const { sender } = await firstValueFrom(this.emailApi.setSenderConfig({
        fromEmail: this.fromEmail.trim(),
        replyTo: this.replyTo.trim()
      }));
      this.sender.set(sender);
      this.fromEmail = sender.fromEmail;
      this.replyTo = sender.replyTo;
      return 'Email sender saved.';
    });
  }

  private async update(action: () => Promise<string>): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    this.error.set('');
    this.notice.set('');
    try {
      this.notice.set(await action());
    } catch (error) {
      const response = (error as { error?: { detail?: string; error?: string } })?.error;
      this.error.set(response?.detail || response?.error || 'Email sender settings could not be updated.');
    } finally {
      this.busy.set(false);
    }
  }
}
