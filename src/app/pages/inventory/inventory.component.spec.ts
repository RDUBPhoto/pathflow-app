import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, provideRouter } from '@angular/router';
import { Subject, of, throwError } from 'rxjs';
import { InventoryApiService, InventoryItem } from '../../services/inventory-api.service';
import { InvoicesDataService } from '../../services/invoices-data.service';
import { JobPartsFoundationService } from '../../services/job-parts-foundation.service';
import { PurchaseOrdersApiService } from '../../services/purchase-orders-api.service';
import { VendorsApiService } from '../../services/vendors-api.service';
import InventoryComponent from './inventory.component';

describe('inventory part deletion', () => {
  const part: InventoryItem = {
    id: 'part-1', name: 'Shop filter', sku: 'FLT-1', vendor: '', category: '',
    onHand: 3, onOrder: 2, reorderAt: 0, unitCost: 5, lastUpdated: ''
  };
  let component: InventoryComponent;
  let api: jasmine.SpyObj<InventoryApiService>;
  let confirm: jasmine.Spy;

  beforeEach(() => {
    api = jasmine.createSpyObj<InventoryApiService>('InventoryApiService', ['deleteItem', 'upsertItem']);
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        { provide: ActivatedRoute, useValue: {} },
        { provide: InventoryApiService, useValue: api },
        { provide: InvoicesDataService, useValue: {} },
        { provide: JobPartsFoundationService, useValue: {} },
        { provide: PurchaseOrdersApiService, useValue: {} },
        { provide: VendorsApiService, useValue: {} }
      ]
    });
    component = TestBed.runInInjectionContext(() => new InventoryComponent());
    component.items.set([part]);
    component.openItemDetails(part);
    confirm = spyOn(window, 'confirm').and.returnValue(true);
  });

  it('keeps the part and editor open when confirmation is cancelled', () => {
    confirm.and.returnValue(false);

    component.deleteSelectedItem();

    expect(confirm).toHaveBeenCalledOnceWith(
      'Permanently delete "Shop filter" (SKU: FLT-1) from inventory? This also removes its stock counts: 3 on hand and 2 on order.'
    );
    expect(api.deleteItem).not.toHaveBeenCalled();
    expect(component.items()).toEqual([part]);
    expect(component.itemModalOpen()).toBeTrue();
  });

  it('removes only the selected row once confirmed by the API and clamps the page', () => {
    const otherParts = Array.from({ length: component.pageSize }, (_, i) => ({ ...part, id: `other-${i}` }));
    component.items.set([...otherParts, part]);
    component.page.set(2);
    const response = new Subject<{ ok: boolean; id: string }>();
    api.deleteItem.and.returnValue(response);

    component.deleteSelectedItem();
    component.deleteSelectedItem();
    component.saveSelectedItem();

    expect(api.deleteItem).toHaveBeenCalledOnceWith(part.id);
    expect(api.upsertItem).not.toHaveBeenCalled();
    expect(component.items()).toContain(part);
    expect(component.deleting()).toBeTrue();

    response.next({ ok: true, id: part.id });
    response.complete();

    expect(component.items()).toEqual(otherParts);
    expect(component.page()).toBe(1);
    expect(component.selectedItem()).toBeNull();
    expect(component.editor()).toBeNull();
    expect(component.itemModalOpen()).toBeFalse();
    expect(component.status()).toBe('Deleted Shop filter.');
  });

  it('keeps the selected part on a failed delete and allows a retry', () => {
    api.deleteItem.and.returnValues(
      throwError(() => ({ error: { error: 'Unable to delete stock record.' } })),
      of({ ok: true, id: part.id })
    );

    component.deleteSelectedItem();

    expect(component.error()).toBe('Unable to delete stock record.');
    expect(component.selectedItem()).toBe(part);
    expect(component.itemModalOpen()).toBeTrue();
    expect(component.deleting()).toBeFalse();

    component.deleteSelectedItem();

    expect(component.error()).toBe('');
    expect(component.items()).toEqual([]);
  });

  it('selects all matching rows across pages and resets selection when the search changes', () => {
    component.closeItemDetails();
    const matching = Array.from({ length: component.pageSize + 1 }, (_, i) => ({ ...part, id: `matching-${i}` }));
    const other = { ...part, id: 'other', name: 'Steering rack', sku: 'RACK-1' };
    component.items.set([...matching, other]);
    component.setSearch('filter');

    component.selectAllInventory(true);

    expect(component.allInventorySelected()).toBeTrue();
    expect(component.selectedInventoryItems()).toEqual(matching);
    expect(component.pagedItems().length).toBe(component.pageSize);
    component.nextPage();
    expect(component.selectedInventoryItems().length).toBe(component.pageSize + 1);

    component.setSearch('rack');

    expect(component.selectedInventoryItems()).toEqual([]);
    expect(component.page()).toBe(1);
  });

  it('requires more than one selected item and honors bulk cancellation', () => {
    component.closeItemDetails();
    const other = { ...part, id: 'other' };
    component.items.set([part, other]);
    component.toggleInventorySelection(part.id, true);
    component.deleteSelectedInventory();
    expect(confirm).not.toHaveBeenCalled();

    component.selectAllInventory(true);
    confirm.and.returnValue(false);
    component.deleteSelectedInventory();

    expect(confirm).toHaveBeenCalledOnceWith(jasmine.stringMatching(/delete 2 selected parts/));
    expect(api.deleteItem).not.toHaveBeenCalled();
    expect(component.selectedInventoryItems()).toEqual([part, other]);
  });

  it('removes successful deletions and keeps only unconfirmed parts selected', () => {
    component.closeItemDetails();
    const other = { ...part, id: 'other' };
    const untouched = { ...part, id: 'untouched' };
    component.items.set([part, other, untouched]);
    component.toggleInventorySelection(part.id, true);
    component.toggleInventorySelection(other.id, true);
    const success = new Subject<{ ok: boolean; id: string }>();
    api.deleteItem.withArgs(part.id).and.returnValue(success);
    api.deleteItem.withArgs(other.id).and.returnValue(throwError(() => new Error('Write failed')));

    component.deleteSelectedInventory();
    component.deleteSelectedInventory();

    expect(api.deleteItem.calls.allArgs()).toEqual([[part.id], [other.id]]);
    expect(component.bulkDeleteProgress()).toEqual({ done: 1, total: 2 });
    success.next({ ok: true, id: part.id });
    success.complete();

    expect(component.items()).toEqual([other, untouched]);
    expect(component.selectedInventoryItems()).toEqual([other]);
    expect(component.bulkDeleteProgress()).toBeNull();
    expect(component.status()).toBe('Deleted 1 part.');
    expect(component.error()).toContain('Could not confirm deletion for 1 part.');
  });
});
