import type { ScheduleItem } from '../services/schedule-api.service';
import { shopTimeMillis } from './shop-time';

export function bayAvailability(
  bays: ReadonlyArray<{ id: string; name: string }>,
  appointments: readonly ScheduleItem[],
  start: number,
  end: number,
  timeZone: string,
  editingId: string | null = null
) {
  const validRange = Number.isFinite(start) && Number.isFinite(end) && start < end;
  const occupied = new Map<string, 'Booked' | 'Blocked'>();
  if (validRange) {
    for (const appointment of appointments) {
      if (appointment.id === editingId) continue;
      const bayStart = shopTimeMillis(appointment.start, timeZone);
      const bayEnd = Math.min(
        shopTimeMillis(appointment.end, timeZone),
        shopTimeMillis(appointment.actualEnd, timeZone) || Infinity,
        shopTimeMillis(appointment.bayReleasedAt, timeZone) || Infinity
      );
      if (!(bayStart < end && start < bayEnd && bayStart < bayEnd)) continue;
      if (appointment.isBlocked || !occupied.has(appointment.resource)) {
        occupied.set(appointment.resource, appointment.isBlocked ? 'Blocked' : 'Booked');
      }
    }
  }
  return bays.map(bay => ({
    ...bay,
    status: validRange ? occupied.get(bay.id) ?? 'Open' : 'Choose a time'
  }));
}
