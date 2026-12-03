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
  readonly account = signal<PartsStaff | null>(null);
  readonly limit = signal<number | null>(null);
  readonly markup = signal<number | null>(null);

  ngOnInit(): void { void this.load(); }

  async copyStaffLink(href: string): Promise<void> {
    this.error.set('');
    try {
      await navigator.clipboard.writeText(href);
      this.notice.set('Job Portal link copied.');
    } catch {
      this.error.set('Could not copy the link. Open Staff Sign-In to copy it from the address bar.');
    }
  }

  private async load(): Promise<void> {
    this.busy.set(true);
    try {
      const setup = await firstValueFrom(this.api.getSetup());
      this.setup.set(setup);
      this.limit.set(setup.rules.foremanLimit / 100);
      this.markup.set(setup.rules.markupPercent);
    } catch (error) {
      this.report(error, 'Could not load Job Portal setup.');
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

  edit(email: string): void {
    const account = this.setup()?.staff.find(user => user.email === email);
    this.account.set(account ? { ...account } : null);
    this.error.set('');
    this.notice.set('');
  }

  patch(change: Partial<PartsStaff>): void { this.account.update(account => account && ({ ...account, ...change })); }

  async saveAccount(): Promise<void> {
    const account = this.account();
    if (this.busy() || !account) return;
    this.busy.set(true);
    this.error.set('');
    this.notice.set('');
    try {
      const saved = await firstValueFrom(this.api.saveStaff(account));
      this.setup.update(setup => setup && { ...setup, staff: setup.staff.map(item => item.email === saved.email ? saved : item) });
      this.edit(saved.email);
      this.notice.set('Staff access saved.');
    } catch (error) { this.report(error, 'Could not save staff access.'); }
    finally { this.busy.set(false); }
  }

  private report(error: unknown, fallback: string): void {
    this.error.set((error as { error?: { error?: string } })?.error?.error || fallback);
  }
}
