import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { AppointmentInfoService, hasCurrentAppointmentInfo } from './appointment-info.service';
import { BusinessProfileService } from './business-profile.service';
import { CustomerPortalApi } from './customer-portal-api.service';
import { EmailApiService } from './email-api.service';
import { ScheduleApi, ScheduleItem } from './schedule-api.service';
import { SmsApiService } from './sms-api.service';

describe('appointment notifications', () => {
  const zone = 'America/Chicago';
  const slot: ScheduleItem = {
    id: 'appointment', customerId: 'customer', resource: 'bay-1',
    start: '2026-12-01T10:00:00', end: '2026-12-01T12:00:00', notes: 'Internal shop note'
  };
  const customer = { id: 'customer', name: 'Test Customer', phone: '+15125550100', email: 'customer@example.test' };
  let service: AppointmentInfoService;
  let email: jasmine.Spy;
  let sms: jasmine.Spy;
  let consent: jasmine.Spy;
  let save: jasmine.Spy;

  beforeEach(() => {
    email = jasmine.createSpy('email').and.returnValue(of({ ok: true }));
    sms = jasmine.createSpy('sms').and.returnValue(of({ ok: true, deliveryStatus: 'queued' }));
    consent = jasmine.createSpy('consent').and.returnValue(of({ status: 'not-recorded' }));
    save = jasmine.createSpy('save').and.returnValue(of({ ok: true, id: slot.id }));
    TestBed.configureTestingModule({ providers: [
      { provide: BusinessProfileService, useValue: { companyName: () => 'Test Shop', companyAddress: () => '' } },
      { provide: EmailApiService, useValue: { sendToCustomer: email } },
      { provide: SmsApiService, useValue: { sendToCustomer: sms, getCustomerConsent: consent } },
      { provide: ScheduleApi, useValue: { update: save } },
      { provide: CustomerPortalApi, useValue: { appointmentUrl: async () => '' } }
    ] });
    service = TestBed.inject(AppointmentInfoService);
  });

  it('uses consent recorded for the exact saved phone', async () => {
    consent.and.returnValue(of({ status: 'opted-in', phone: customer.phone }));
    await service.sendAfterSave(slot, null, customer, zone);
    expect(sms).toHaveBeenCalledOnceWith(jasmine.objectContaining({ to: customer.phone, requireOptIn: true }));
  });

  it('emails the appointment without sending an unconfirmed text or sharing shop notes', async () => {
    const result = await service.sendAfterSave(slot, null, customer, zone);
    expect(email).toHaveBeenCalledOnceWith(jasmine.objectContaining({
      to: customer.email, subject: 'Test Shop appointment details',
      calendarAppointment: { id: slot.id, start: slot.start, end: slot.end, resource: slot.resource }
    }));
    expect(email.calls.mostRecent().args[0].message).not.toContain(slot.notes);
    expect(sms).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledOnceWith(jasmine.objectContaining({
      id: slot.id, appointmentInfoSentCustomerId: customer.id, appointmentInfoSentVia: 'email'
    }));
    expect(hasCurrentAppointmentInfo({ ...slot, ...result.patch }, zone)).toBeTrue();
  });

  it('resends an adjusted slot even if the old sent record predates delivery snapshots', async () => {
    const old = { ...slot, appointmentInfoSentAt: '2026-11-30T09:00:00Z' };
    const changed = { ...old, start: '2026-12-01T11:00:00' };
    const result = await service.sendAfterSave(changed, old, { ...customer, smsConsentStatus: 'opted-in' }, zone);
    expect(sms).toHaveBeenCalledOnceWith(jasmine.objectContaining({ requireOptIn: true, message: jasmine.stringMatching(/updated appointment/) }));
    expect(hasCurrentAppointmentInfo({ ...changed, ...result.patch }, zone)).toBeTrue();
    expect(hasCurrentAppointmentInfo({ ...changed, ...result.patch, resource: 'bay-2' }, zone)).toBeFalse();
    expect(hasCurrentAppointmentInfo({ ...changed, ...result.patch, customerId: 'someone-else' }, zone)).toBeFalse();
  });

  it('skips blocked bays and ignores edits that did not change the booking', async () => {
    await service.sendAfterSave({ ...slot, isBlocked: true }, null, customer, zone);
    await service.sendAfterSave({ ...slot, notes: 'Revised', start: '2026-12-01T16:00:00Z' }, slot, customer, zone);
    expect(email).not.toHaveBeenCalled();
    expect(sms).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it('leaves the appointment unsent if every channel fails', async () => {
    email.and.returnValue(throwError(() => new Error('Provider declined')));
    const result = await service.sendAfterSave(slot, null, customer, zone);
    expect(result.patch).toBeUndefined();
    expect(result.message).toContain('Provider declined');
    expect(save).not.toHaveBeenCalled();
  });

  it('does not send twice when two actions try to notify for the same slot', async () => {
    await Promise.all([
      service.sendAfterSave(slot, null, customer, zone),
      service.sendAfterSave(slot, null, customer, zone)
    ]);
    expect(email).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('uses the job vehicle in calendar links and the email instead of the primary vehicle', async () => {
    await service.sendAfterSave({ ...slot, vehicle: '2021 Jeep Wrangler' }, null, {
      ...customer, vehicleYear: '2013', vehicleMake: 'Ford', vehicleModel: 'Raptor'
    }, zone);
    const payload = email.calls.mostRecent().args[0];
    const links = payload.message.match(/https:\/\/\S+/g).map((url: string) => new URL(url));
    expect(links[0].searchParams.get('details')).toContain('2021 Jeep Wrangler');
    expect(links[1].searchParams.get('body')).toContain('2021 Jeep Wrangler');
    expect(payload.html).toContain('2021 Jeep Wrangler');
    expect(payload.html).not.toContain('2013 Ford Raptor');
  });

  it('uses the primary vehicle for appointments without a vehicle snapshot', async () => {
    await service.sendAfterSave(slot, null, { ...customer, vehicleYear: '2013', vehicleMake: 'Ford', vehicleModel: 'Raptor' }, zone);
    const payload = email.calls.mostRecent().args[0];
    expect(payload.html).toContain('2013 Ford Raptor');
    expect(new URL(payload.message.match(/https:\/\/\S+/)[0]).searchParams.get('details')).toContain('2013 Ford Raptor');
  });

  it('includes a Google Calendar link in texts when no visit link exists', async () => {
    await service.sendAfterSave(slot, null, { ...customer, email: '', smsConsentStatus: 'opted-in' }, zone);
    const message = sms.calls.mostRecent().args[0].message as string;
    const url = new URL(message.split('Add to calendar: ')[1]);
    expect(url.origin).toBe('https://calendar.google.com');
    expect(url.searchParams.get('dates')).toBe('20261201T160000Z/20261201T180000Z');
    expect(message.length).toBeLessThan(500);
  });
});
