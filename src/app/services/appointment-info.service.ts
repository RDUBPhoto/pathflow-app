import { Injectable, inject } from '@angular/core';
import { firstValueFrom, timeout } from 'rxjs';
import { appointmentCalendarLinks } from '../utils/appointment-calendar-links';
import { formatShopAppointment, shopCalendarIso } from '../utils/shop-time';
import { normalizePhoneToE164 } from '../utils/phone-format';
import { BusinessProfileService } from './business-profile.service';
import { CustomerPortalApi } from './customer-portal-api.service';
import type { Customer } from './customers-api.service';
import { EmailApiService } from './email-api.service';
import { ScheduleApi, ScheduleItem } from './schedule-api.service';
import { SmsApiService } from './sms-api.service';

type Channel = 'email' | 'sms';
type Recipient = Pick<Customer, 'id' | 'name' | 'firstName' | 'email' | 'phone' | 'smsConsentStatus' |
  'vehicleYear' | 'vehicleMake' | 'vehicleModel'>;
type SendOptions = { message: string; email?: string; phone?: string };
type Outcome = { patch?: Partial<ScheduleItem>; message: string; warning: boolean };

function detailsKey(schedule: Pick<ScheduleItem, 'customerId' | 'start' | 'end' | 'resource'>, timeZone: string): string {
  return JSON.stringify([schedule.customerId || '', shopCalendarIso(schedule.start, timeZone),
    shopCalendarIso(schedule.end, timeZone), schedule.resource]);
}

export function hasCurrentAppointmentInfo(schedule: ScheduleItem, timeZone: string): boolean {
  if (!schedule.appointmentInfoSentAt) return false;
  return detailsKey(schedule, timeZone) === detailsKey({
    customerId: schedule.appointmentInfoSentCustomerId ?? schedule.customerId,
    start: schedule.appointmentInfoSentScheduleStart || schedule.start,
    end: schedule.appointmentInfoSentScheduleEnd || schedule.end,
    resource: schedule.appointmentInfoSentResource || schedule.resource
  }, timeZone);
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function errorMessage(error: any): string {
  return error?.error?.error || error?.message || 'Could not send scheduled info.';
}

@Injectable({ providedIn: 'root' })
export class AppointmentInfoService {
  private readonly business = inject(BusinessProfileService);
  private readonly emailApi = inject(EmailApiService);
  private readonly smsApi = inject(SmsApiService);
  private readonly portal = inject(CustomerPortalApi);
  private readonly scheduleApi = inject(ScheduleApi);
  private readonly inFlight = new Map<string, Promise<Outcome>>();

  private businessName(): string {
    return this.business.companyName() || 'our team';
  }

  defaultMessage(schedule: ScheduleItem, customer: Recipient, timeZone: string): string {
    const firstName = String(customer.firstName || customer.name?.trim().split(/\s+/)[0] || 'there').trim();
    const lead = schedule.appointmentInfoSentAt ? 'your updated appointment' : 'your appointment';
    return `Hi ${firstName}, ${lead} with ${this.businessName()} is ${formatShopAppointment(schedule.start, schedule.end, timeZone)}. If you need to change it, please call us.`;
  }

  sendAfterSave(schedule: ScheduleItem, previous: ScheduleItem | null, customer: Recipient | null, timeZone: string): Promise<Outcome> {
    const snapshot = previous?.appointmentInfoSentAt ? {
      ...schedule,
      appointmentInfoSentCustomerId: schedule.appointmentInfoSentCustomerId ?? previous.customerId,
      appointmentInfoSentScheduleStart: schedule.appointmentInfoSentScheduleStart || previous.start,
      appointmentInfoSentScheduleEnd: schedule.appointmentInfoSentScheduleEnd || previous.end,
      appointmentInfoSentResource: schedule.appointmentInfoSentResource || previous.resource
    } : schedule;
    if (!schedule.id || !schedule.customerId || schedule.isBlocked ||
        (previous && !previous.isBlocked && detailsKey(previous, timeZone) === detailsKey(schedule, timeZone)) ||
        hasCurrentAppointmentInfo(snapshot, timeZone)) {
      return Promise.resolve({ message: '', warning: false });
    }
    if (!customer) return Promise.resolve({ message: 'Appointment saved, but the customer contact could not be found.', warning: true });
    return this.send(schedule, customer, timeZone);
  }

  send(schedule: ScheduleItem, customer: Recipient, timeZone: string, options?: SendOptions): Promise<Outcome> {
    if (!schedule.id || schedule.isBlocked || !schedule.customerId || schedule.customerId !== customer.id) {
      return Promise.resolve({ message: 'No matching customer for this appointment.', warning: true });
    }
    const key = `${schedule.id}:${detailsKey(schedule, timeZone)}`;
    const pending = this.inFlight.get(key);
    if (pending) return pending;
    const sending = this.deliver(schedule, customer, timeZone, options).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, sending);
    return sending;
  }

  private async deliver(schedule: ScheduleItem, customer: Recipient, timeZone: string, options?: SendOptions): Promise<Outcome> {
    const automatic = !options;
    const email = (options ? options.email : customer.email)?.trim() || '';
    const savedPhone = normalizePhoneToE164(customer.phone);
    let optedIn = ['opted-in', 'opted_in', 'confirmed', 'subscribed'].includes(String(customer.smsConsentStatus || '').toLowerCase());
    if (automatic && !optedIn && savedPhone) {
      const consent = await firstValueFrom(this.smsApi.getCustomerConsent(customer.id).pipe(timeout(5000))).catch(() => null);
      optedIn = consent?.status === 'opted-in' && consent.phone === savedPhone;
    }
    const phone = options ? normalizePhoneToE164(options.phone) : (optedIn ? savedPhone : '');
    if (!email && !phone) {
      return { message: automatic
        ? 'Appointment saved, but there is no email or SMS opt-in on file. Scheduled info was not sent.'
        : 'Choose Email, SMS, or both before sending.', warning: true };
    }
    const message = options?.message || this.defaultMessage(schedule, customer, timeZone);
    const portalUrl = await this.portal.appointmentUrl(schedule.workItemId);
    const sends: { channel: Channel; request: Promise<unknown> }[] = [];
    if (email) {
      const vehicle = schedule.vehicle || [customer.vehicleYear, customer.vehicleMake, customer.vehicleModel].filter(Boolean).join(' ');
      const content = this.emailContent(schedule, timeZone, message, portalUrl, vehicle);
      sends.push({ channel: 'email', request: firstValueFrom(this.emailApi.sendToCustomer({
        customerId: customer.id, customerName: customer.name, to: email,
        subject: `${this.businessName()} ${schedule.appointmentInfoSentAt ? 'appointment update' : 'appointment details'}`,
        message: content.plain, html: content.html, skipFooterTerms: true,
        calendarAppointment: { id: schedule.id, start: schedule.start, end: schedule.end, resource: schedule.resource }
      })).then(response => {
        if (!response.ok) throw new Error('Email was not accepted.');
      }) });
    }
    if (phone) {
      const calendarUrl = portalUrl || appointmentCalendarLinks({
        ...schedule, timeZone, title: `${this.businessName().slice(0, 80)} appointment`
      })?.google;
      const calendarMessage = calendarUrl ? `\n\nAdd to calendar: ${calendarUrl}` : '';
      sends.push({ channel: 'sms', request: firstValueFrom(this.smsApi.sendToCustomer({
        customerId: customer.id, customerName: customer.name, to: phone,
        message: (message.length + calendarMessage.length <= 1000) ? message + calendarMessage : message,
        ...(automatic ? { requireOptIn: true } : {})
      })).then(response => {
        if (!response.ok || response.deliveryStatus === 'failed') throw new Error('SMS was not accepted.');
      }) });
    }
    const results = await Promise.allSettled(sends.map(send => send.request));
    const sentVia = sends.filter((_, i) => results[i].status === 'fulfilled').map(send => send.channel);
    const failed = results.find(result => result.status === 'rejected');
    if (!sentVia.length) {
      return { message: `${automatic ? 'Appointment saved, but scheduled info was not sent. ' : ''}${errorMessage(failed?.reason)}`, warning: true };
    }
    const patch = {
      appointmentInfoSentAt: new Date().toISOString(), appointmentInfoSentVia: sentVia.join(','),
      appointmentInfoMessage: message, appointmentInfoSentScheduleStart: schedule.start,
      appointmentInfoSentScheduleEnd: schedule.end, appointmentInfoSentResource: schedule.resource,
      appointmentInfoSentCustomerId: customer.id
    };
    try {
      await firstValueFrom(this.scheduleApi.update({ id: schedule.id, ...patch }));
    } catch {
      return { patch, message: 'Scheduled info was sent, but the sent status could not be saved. Do not send it again.', warning: true };
    }
    return { patch, message: failed
      ? `Scheduled info sent by ${sentVia.join(' and ')}. Another channel failed: ${errorMessage(failed.reason)}`
      : 'Scheduled info sent.', warning: !!failed };
  }

  private emailContent(schedule: ScheduleItem, zone: string, message: string, portalUrl: string, vehicle: string) {
    const business = this.businessName();
    const location = this.business.companyAddress();
    const when = formatShopAppointment(schedule.start, schedule.end, zone);
    const details = [`Appointment with ${business}.`, vehicle ? `Vehicle: ${vehicle}` : '',
      'Call us if you need to change this appointment.'].filter(Boolean).join('\n');
    const links = appointmentCalendarLinks({ ...schedule, timeZone: zone, title: `${business} appointment`, location, description: details });
    const plain = `${message}\n\nAppointment: ${when}\n\nCalendar file: appointment.ics${links ? `\nAdd to Google Calendar: ${links.google}\nAdd to Outlook Calendar: ${links.outlook}` : ''}${portalUrl ? `\n\nYour visit: ${portalUrl}` : ''}`;
    const html = `<div style="font-family:Arial,Helvetica,sans-serif;line-height:1.55;color:#111827;">
      <p>${escapeHtml(message)}</p>
      <p><strong>Appointment:</strong> ${escapeHtml(when)}<br>
      ${vehicle ? `<strong>Vehicle:</strong> ${escapeHtml(vehicle)}<br>` : ''}
      ${location ? `<strong>Location:</strong> ${escapeHtml(location)}` : ''}</p>
      ${portalUrl ? `<p><a href="${escapeHtml(portalUrl)}">Open your service visit</a></p>` : ''}
      ${links ? `<p><a href="${escapeHtml(links.google)}">Add to Google Calendar</a> &nbsp; <a href="${escapeHtml(links.outlook)}">Add to Outlook Calendar</a></p>` : ''}
      <p>For other calendars, open the attached appointment.ics file.</p>
    </div>`;
    return { plain, html };
  }
}
