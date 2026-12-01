import { ChangeDetectionStrategy, Component, OnInit, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { TenantContextService } from '../../services/tenant-context.service';
import { PartsRequestsApiService, PartsSetup, PartsStaff } from './parts-requests-api.service';

@Component({
  selector: 'app-parts-requests-setup',
  imports: [FormsModule, RouterLink],
  templateUrl: './parts-requests-setup.component.html',
  styleUrl: './parts-requests-preview.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export default class PartsRequestsSetupComponent implements OnInit {
  private readonly api = inject(PartsRequestsApiService);
  readonly tenantId = inject(TenantContextService).tenantId;
  readonly setup = signal<PartsSetup | null>(null);
  readonly busy = signal(false);
  readonly error = signal('');
  readonly notice = signal('');
  readonly account = signal<PartsStaff>(this.emptyAccount());
  readonly limit = signal<number | null>(null);
  readonly markup = signal<number | null>(null);
  readonly pin = signal('');

  ngOnInit(): void { void this.load(); }

  private async load(): Promise<void> {
    this.busy.set(true);
    try {
      const setup = await firstValueFrom(this.api.getSetup());
      this.setup.set(setup);
      this.limit.set(setup.rules.foremanLimit / 100);
      this.markup.set(setup.rules.markupPercent);
    } catch (error) {
      this.report(error, 'Could not load Parts Requests setup.');
    } finally { this.busy.set(false); }
  }

  async saveRules(): Promise<void> {
    const limit = this.limit();
    const markup = this.markup();
    if (this.busy() || limit == null || markup == null) return;
    this.busy.set(true);
    this.error.set('');
    this.notice.set('');
    try {
      const rules = await firstValueFrom(this.api.saveRules({ foremanLimit: Math.round(limit * 100), markupPercent: markup }));
      this.setup.update(setup => setup && { ...setup, rules });
      this.notice.set('Approval rules saved.');
    } catch (error) { this.report(error, 'Could not save approval rules.'); }
    finally { this.busy.set(false); }
  }

  edit(account = this.emptyAccount()): void {
    const active = new Set(this.setup()?.jobs.map(job => job.id));
    this.account.set({ ...account, jobs: account.jobs.filter(job => active.has(job)) });
    this.pin.set('');
    this.error.set('');
    this.notice.set('');
  }

  patch(change: Partial<PartsStaff>): void { this.account.update(account => ({ ...account, ...change })); }

  assign(id: string, value: boolean): void {
    this.patch({ jobs: value ? [...this.account().jobs, id] : this.account().jobs.filter(job => job !== id) });
  }

  async saveAccount(): Promise<void> {
    const account = this.account();
    if (this.busy() || !account.name.trim() || (!account.id && !this.pin())) return;
    this.busy.set(true);
    this.error.set('');
    this.notice.set('');
    try {
      const saved = await firstValueFrom(this.api.saveStaff({ ...account, jobs: account.role === 'tech' ? account.jobs : [] }, this.pin()));
      this.setup.update(setup => setup && { ...setup, staff: [...setup.staff.filter(item => item.id !== saved.id), saved]
        .sort((a, b) => a.name.localeCompare(b.name)) });
      this.edit(saved);
      this.notice.set('Staff access saved.');
    } catch (error) { this.report(error, 'Could not save staff access.'); }
    finally { this.busy.set(false); }
  }

  private emptyAccount(): PartsStaff { return { name: '', role: 'tech', active: true, jobs: [] }; }

  private report(error: unknown, fallback: string): void {
    this.error.set((error as { error?: { error?: string } })?.error?.error || fallback);
  }
}
