import type { InvoiceTimelineEntry } from '../services/invoices-data.service';

export type DeliveryChannel = 'email' | 'sms';
export type TimelineDelivery = { channel: DeliveryChannel; sent: boolean; reason?: string; smsId?: string };

export function deliveryFailureReason(error: unknown): string {
  const failure = error as { status?: number; error?: { error?: unknown; detail?: unknown; message?: unknown } };
  const reason = [failure?.error?.error, failure?.error?.detail, failure?.error?.message]
    .find(value => typeof value === 'string' && value.trim() && !/^server error$/i.test(value.trim()));
  if (failure?.status === 429) return 'Too many requests. Try again shortly.';
  if (typeof reason === 'string') return cleanDeliveryReason(reason);
  if (failure?.status === 0) return 'Could not reach the server.';
  return failure?.status ? `Request failed (HTTP ${failure.status}).` : '';
}

export function cleanDeliveryReason(reason: string): string {
  return reason.replace(/https?:\/\/\S+|\b(?:Bearer|Basic)\s+\S+/gi, '[redacted]').replace(/\s+/g, ' ').trim().slice(0, 240);
}

export async function settleDocumentDelivery(sends: Array<{ channel: DeliveryChannel; promise: Promise<unknown> }>): Promise<TimelineDelivery[]> {
  return Promise.all(sends.map(async ({ channel, promise }) => {
    try {
      const response = await promise as { id?: string; ok?: boolean; deliveryStatus?: string; error?: string } | undefined;
      const smsId = channel === 'sms' && response?.id ? String(response.id) : undefined;
      if (response?.ok === false || response?.deliveryStatus === 'failed') {
        return { channel, sent: false, reason: cleanDeliveryReason(response.error || ''), smsId };
      }
      return { channel, sent: true, smsId };
    } catch (error) {
      return { channel, sent: false, reason: deliveryFailureReason(error) };
    }
  }));
}

export function documentDeliveryEntry(label: string, deliveries: TimelineDelivery[], createdBy?: string): InvoiceTimelineEntry {
  return {
    id: `delivery-${crypto.randomUUID()}`,
    createdAt: new Date().toISOString(),
    actorType: 'system',
    createdBy,
    deliveryLabel: label,
    deliveries,
    message: deliverySummary(label, deliveries)
  };
}

export function deliverySummary(label: string, deliveries: TimelineDelivery[]): string {
  const channels = [...new Set(deliveries.filter(item => item.sent).map(item => item.channel === 'sms' ? 'SMS' : 'email'))];
  return channels.length ? `${label} sent to customer by ${channels.join(' and ')}.` : `${label} could not be sent.`;
}

export function deliveryWarnings(deliveries: TimelineDelivery[]): string[] {
  return [...new Set(deliveries.filter(item => !item.sent).map(item => {
    const channel = item.channel === 'sms' ? 'SMS' : 'Email';
    return item.reason ? `${channel} failed: ${item.reason}` : `${channel} could not be sent.`;
  }))];
}

export function groupLegacySends(entries: InvoiceTimelineEntry[]): InvoiceTimelineEntry[] {
  const match = (entry: InvoiceTimelineEntry) => /^(Quote|Invoice|Parts invoice|Final invoice) sent to customer by (email|SMS)\.$/i.exec(entry.message);
  const grouped: InvoiceTimelineEntry[] = [];
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    const next = entries[index + 1];
    const first = !entry.deliveries && match(entry);
    const second = first && next && !next.deliveries && match(next);
    if (first && second && first[1] === second[1] && first[2] !== second[2] &&
        entry.createdBy === next.createdBy && entry.createdById === next.createdById &&
        Math.abs(Date.parse(entry.createdAt) - Date.parse(next.createdAt)) <= 5000) {
      grouped.push({ ...entry, message: `${first[1]} sent to customer by email and SMS.` });
      index++;
    } else {
      grouped.push(entry);
    }
  }
  return grouped;
}
