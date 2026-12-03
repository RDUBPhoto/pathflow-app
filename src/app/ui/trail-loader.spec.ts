import { TestBed, fakeAsync, tick } from '@angular/core/testing';
import { TRAIL_VEHICLES, TrailLoadingService } from './trail-loader';

describe('Trail Run loading', () => {
  it('does not show a blocking overlay for a quick operation', fakeAsync(() => {
    const loading = TestBed.inject(TrailLoadingService);
    const finish = loading.begin({ label: 'Loading dashboard...' });
    tick(200);
    expect(loading.current()).toBeNull();
    finish();
    tick(1000);
    expect(loading.current()).toBeNull();
  }));

  it('waits for overlapping work and keeps the same vehicle until the overlay closes', fakeAsync(() => {
    const loading = TestBed.inject(TrailLoadingService);
    const finishPage = loading.begin({ label: 'Loading dashboard...' });
    tick(220);
    const currentVehicle = loading.current()!.vehicle;
    const finishPayment = loading.begin({ label: 'Processing payment...', detail: 'Keep this page open.' });
    finishPage();
    finishPage();
    expect(loading.current()).toEqual({ vehicle: currentVehicle, label: 'Processing payment...', detail: 'Keep this page open.' });
    finishPayment();
    expect(loading.current()).toBeNull();

    const finishImport = loading.begin({ label: 'Importing parts...' });
    tick(220);
    expect(loading.current()?.vehicle).not.toBe(currentVehicle);
    finishImport();
    expect(loading.current()).toBeNull();
  }));

  it('shows the entire shuffled fleet before repeating and does not repeat between shuffles', fakeAsync(() => {
    const loading = TestBed.inject(TrailLoadingService);
    // The second shuffle would start with the last vehicle of the first one without the boundary check.
    spyOn(Math, 'random').and.returnValues(.99, .99, .99, .99, 0, .99, .99, .99, .26);
    const show = () => TRAIL_VEHICLES.map(() => {
      const finish = loading.begin({ label: 'Loading...' });
      tick(220);
      const vehicle = loading.current()!.vehicle;
      finish();
      return vehicle;
    });
    const first = show();
    const second = show();
    expect([...first].sort()).toEqual([...TRAIL_VEHICLES].sort());
    expect([...second].sort()).toEqual([...TRAIL_VEHICLES].sort());
    expect(second[0]).not.toBe(first[first.length - 1]);
    expect(second).not.toEqual(first);
  }));
});
