import { UiInput } from '../../ui/controls';
import { TrailBlock } from '../../ui/trail-loader';
import { Component, signal, computed, ChangeDetectionStrategy } from '@angular/core';

import { FormsModule } from '@angular/forms';
import { CurrencyPipe, DatePipe } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { Router } from '@angular/router';
import { CustomersApi, Customer } from '../../services/customers-api.service';
import { UserMenuComponent } from '../../components/user/user-menu/user-menu.component';
import { PageBackButtonComponent } from '../../components/navigation/page-back-button/page-back-button.component';
import { CompanySwitcherComponent } from '../../components/header/company-switcher/company-switcher.component';
import { customerVehicles, vehicleSummary } from '../../utils/customer-vehicles';

type SortKey = 'name' | 'phone' | 'email';
type SortDir = 'asc' | 'desc';
type TerminalPayment = {
  id: string;
  mode: 'live' | 'test';
  reference: string;
  paidAt: string;
  amount: number;
  name: string;
  email: string;
  phone: string;
};

type UICustomer = Customer & {
  createdAt?: string;
  vehicleYear?: string;
  vehicleMake?: string;
  vehicleModel?: string;
  vehicleTrim?: string;
};

@Component({
  selector: 'app-customers',
  standalone: true,
  imports: [
    TrailBlock,
    FormsModule,
    CurrencyPipe,
    DatePipe,
    UiInput,
    UserMenuComponent,
    PageBackButtonComponent,
    CompanySwitcherComponent
],
  templateUrl: './customers.component.html',
  changeDetection: ChangeDetectionStrategy.Eager,
  styleUrls: ['./customers.component.scss']
})
export default class CustomersComponent {
  readonly pageSize = 25;
  customers = signal<UICustomer[]>([]);
  loading = signal<boolean>(false);
  status = signal<string>('');
  duplicateTotal = signal<number>(0);
  duplicateLoading = signal<boolean>(false);
  duplicateError = signal<string>('');
  terminalPayments = signal<TerminalPayment[]>([]);
  terminalReviewOpen = signal(false);
  terminalSelection = signal('');
  terminalCustomerId = signal('');
  terminalCustomerSearch = signal('');
  terminalLinkBusy = signal(false);
  terminalReviewStatus = signal('');
  terminalMatches = computed(() => {
    const query = this.terminalCustomerSearch().trim().toLowerCase();
    if (query.length < 2) return [];
    return this.customers().filter(customer =>
      [customer.name, customer.email, customer.phone, customer.mobile].some(value => value?.toLowerCase().includes(query))
    ).slice(0, 25);
  });

  sortKey = signal<SortKey>('name');
  sortDir = signal<SortDir>('asc');
  searchTerm = signal<string>('');
  page = signal<number>(1);

  filtered = computed(() => {
    const key = this.sortKey();
    const dir = this.sortDir() === 'asc' ? 1 : -1;
    const q = this.searchTerm().trim().toLowerCase();
    let arr = this.customers().slice();
    if (q) {
      arr = arr.filter(c => {
        const f1 = (c.name || '').toLowerCase();
        const f2 = (c.phone || '').toLowerCase();
        const f3 = (c.email || '').toLowerCase();
        const f8 = ((c as any).secondaryEmail || '').toLowerCase();
        const f4 = (c.vehicleYear || '').toLowerCase();
        const f5 = (c.vehicleMake || '').toLowerCase();
        const f6 = (c.vehicleModel || '').toLowerCase();
        const f7 = (c.vehicleTrim || '').toLowerCase();
        return f1.includes(q) || f2.includes(q) || f3.includes(q) || f8.includes(q) || f4.includes(q) || f5.includes(q) || f6.includes(q) || f7.includes(q)
          || customerVehicles(c).some(vehicle => `${vehicleSummary(vehicle)} ${vehicle.vin || ''}`.toLowerCase().includes(q));
      });
    }
    arr.sort((a, b) => {
      const av = ((a as any)[key] || '').toString().toLowerCase();
      const bv = ((b as any)[key] || '').toString().toLowerCase();
      if (av < bv) return -1 * dir;
      if (av > bv) return 1 * dir;
      return 0;
    });
    return arr;
  });

  totalPages = computed(() => Math.max(1, Math.ceil(this.filtered().length / this.pageSize)));

  pagedCustomers = computed(() => {
    const total = this.filtered().length;
    const maxPage = Math.max(1, Math.ceil(total / this.pageSize));
    const page = Math.max(1, Math.min(this.page(), maxPage));
    const start = (page - 1) * this.pageSize;
    return this.filtered().slice(start, start + this.pageSize);
  });

  pageStart = computed(() => {
    if (!this.filtered().length) return 0;
    const maxPage = this.totalPages();
    const page = Math.max(1, Math.min(this.page(), maxPage));
    return (page - 1) * this.pageSize + 1;
  });

  pageEnd = computed(() => this.pageStart() + this.pagedCustomers().length - 1);

  constructor(private api: CustomersApi, private router: Router, private http: HttpClient) {
    this.refresh();
  }

  refresh() {
    this.loading.set(true);
    this.status.set('');
    this.api.list().subscribe({
      next: customers => {
        this.customers.set(customers as UICustomer[]);
        this.page.set(1);
        this.loading.set(false);
        this.loadDuplicateSummary();
        this.loadTerminalPayments();
      },
      error: err => {
        this.status.set(`Load error ${err?.status || ''}`);
        this.loading.set(false);
        this.duplicateTotal.set(0);
      }
    });
  }

  private loadTerminalPayments() {
    this.http.get<{ items: TerminalPayment[] }>('/api/paylynx-terminal', {
      headers: { 'x-skip-action-toast': '1' }
    }).subscribe({
      next: response => this.terminalPayments.set(response.items || []),
      error: () => {
        if (this.terminalReviewOpen()) this.terminalReviewStatus.set('Unable to load terminal payments.');
      }
    });
  }

  selectTerminalPayment(id: string) {
    this.terminalSelection.set(id);
    this.terminalCustomerSearch.set('');
    this.terminalCustomerId.set('');
    this.terminalReviewStatus.set('');
  }

  linkTerminalPayment() {
    const id = this.terminalSelection();
    const customerId = this.terminalCustomerId();
    if (!id || !customerId || this.terminalLinkBusy()) return;
    this.terminalLinkBusy.set(true);
    this.http.patch('/api/paylynx-terminal', { id, customerId }, {
      headers: { 'x-skip-action-toast': '1' }
    }).subscribe({
      next: () => {
        this.terminalLinkBusy.set(false);
        this.terminalPayments.update(items => items.filter(item => item.id !== id));
        this.selectTerminalPayment('');
        this.terminalReviewStatus.set('Payment linked.');
        this.loadTerminalPayments();
      },
      error: () => {
        this.terminalLinkBusy.set(false);
        this.terminalReviewStatus.set('Unable to link this payment. Refresh and try again.');
      }
    });
  }

  loadDuplicateSummary() {
    this.duplicateLoading.set(true);
    this.duplicateError.set('');
    this.api.duplicateSummary(25).subscribe({
      next: summary => {
        this.duplicateTotal.set(Number(summary?.total || 0));
        this.duplicateLoading.set(false);
      },
      error: () => {
        this.duplicateLoading.set(false);
        this.duplicateError.set('Duplicate scan unavailable.');
        this.duplicateTotal.set(0);
      }
    });
  }

  setSort(k: SortKey) {
    if (this.sortKey() === k) {
      this.sortDir.set(this.sortDir() === 'asc' ? 'desc' : 'asc');
    } else {
      this.sortKey.set(k);
      this.sortDir.set('asc');
    }
    this.page.set(1);
  }

  onSearchChange(v: string) {
    this.searchTerm.set(v ?? '');
    this.page.set(1);
  }

  clearSearch() {
    this.searchTerm.set('');
    this.page.set(1);
  }

  prevPage() {
    this.page.update(value => Math.max(1, value - 1));
  }

  nextPage() {
    this.page.update(value => Math.min(this.totalPages(), value + 1));
  }

  openAdd() {
    this.router.navigate(['/customers/new']);
  }

  openEdit(c: UICustomer) {
    this.router.navigate(['/customers', c.id]);
  }

  openSmsForCustomer(c: UICustomer, event?: Event): void {
    event?.preventDefault();
    event?.stopPropagation();
    const customerId = String(c?.id || '').trim();
    if (!customerId) return;
    this.router.navigate(['/customers', customerId], { queryParams: { tab: 'sms' } });
  }

  openDuplicateReview() {
    this.router.navigate(['/customers/duplicates']);
  }

  vehicleSummaryFor(c: UICustomer): string {
    const parts: string[] = [];
    if (c.vehicleYear) parts.push(String(c.vehicleYear));
    if (c.vehicleMake) parts.push(String(c.vehicleMake));
    if (c.vehicleModel) parts.push(String(c.vehicleModel));
    return parts.join(' ');
  }

  trackCustomer(_i: number, c: UICustomer) {
    return c.id;
  }
}
