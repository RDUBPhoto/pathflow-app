import { shopCalendarIso } from './shop-time';

export function appointmentCalendarLinks(event: {
  start: string; end: string; timeZone: string; title: string; location?: string; description?: string;
}): { google: string; outlook: string } | null {
  const start = shopCalendarIso(event.start, event.timeZone);
  const end = shopCalendarIso(event.end, event.timeZone);
  if (!start || !end || Date.parse(start) >= Date.parse(end)) return null;
  const compact = (date: string) => date.replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const google = new URLSearchParams({
    action: 'TEMPLATE', text: event.title, dates: `${compact(start)}/${compact(end)}`
  });
  const outlook = new URLSearchParams({
    path: '/calendar/action/compose', rru: 'addevent', subject: event.title, startdt: start, enddt: end
  });
  if (event.location) {
    google.set('location', event.location);
    outlook.set('location', event.location);
  }
  if (event.description) {
    google.set('details', event.description);
    outlook.set('body', event.description);
  }
  return {
    google: `https://calendar.google.com/calendar/render?${google}`,
    outlook: `https://outlook.live.com/calendar/0/deeplink/compose?${outlook}`
  };
}
