import type { SupabaseClient } from '@supabase/supabase-js';
import { staffText } from '@/lib/i18n/staff';

/**
 * Email notifications for the research team (migration 20261127000100_staff_notifications_ai_alerts).
 * Every active Careteam/Admin account gets them by default; each person can turn kinds off or use
 * another address (staff_notification_settings, own row only). Admins add team addresses that get
 * everything (notification_group_emails) and can see the latest emails (staff_notification_log).
 * The emails themselves are sent by the Edge Function staff-notifications.
 */

export type NotificationKind = 'patient_message' | 'assistance' | 'ai_emergency' | 'ai_low_rating';
export const NOTIFICATION_KINDS: NotificationKind[] = ['patient_message', 'assistance', 'ai_emergency', 'ai_low_rating'];
/**
 * Kinds that are emailed (one switch each in Settings). ai_low_rating (low trial rating or 👎)
 * is shown on the Alerts page only since migration 20261201120000_answer_thumbs; the old
 * history still lists its earlier emails.
 */
export const EMAILED_KINDS: NotificationKind[] = ['patient_message', 'assistance', 'ai_emergency'];

export interface MyNotificationSettings {
  /** '' = the login email. */
  email: string;
  kinds: Record<NotificationKind, boolean>;
}

export interface GroupEmail {
  id: string;
  email: string;
}

export type DeliveryStatus = 'pending' | 'sending' | 'sent' | 'failed' | 'expired';

/** One notification event (Admin log): what happened, about whom, how its emails went. */
export interface NotificationEventRow {
  id: number;
  kind: NotificationKind;
  createdAt: string;
  /** The conversation (patient_message) or the alert (the other kinds). */
  refId: string;
  patient: { name: string; username: string };
  total: number;
  sent: number;
  /** Not sent yet: waiting for its first try or a retry. */
  waiting: number;
  failed: number;
  expired: number;
  lastSentAt: string | null;
}

/** One email of an event. */
export interface NotificationDelivery {
  id: number;
  email: string;
  /** role null: a team address. */
  recipient: { name: string; username: string; role: 'admin' | 'staff' | null };
  status: DeliveryStatus;
  attempts: number;
  createdAt: string;
  sentAt: string | null;
  nextAttemptAt: string | null;
  error: string | null;
}

export const EVENT_PAGE_SIZE = 20;

export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export class NotificationError extends Error {}

type Row = Record<string, unknown>;

function fail(e: { code?: string; message?: string } | null, fallback: string): NotificationError {
  const E = staffText().notifications.errors;
  if (e?.code === '42501') return new NotificationError(staffText().common.noStaffPermission);
  if (e?.code === '23505') return new NotificationError(E.duplicate);
  if (e?.code === '23514') return new NotificationError(E.invalidEmail);
  return new NotificationError(fallback);
}

export const DEFAULT_SETTINGS: MyNotificationSettings = {
  email: '',
  kinds: { patient_message: true, assistance: true, ai_emergency: true, ai_low_rating: true },
};

export async function getMySettings(supabase: SupabaseClient, userId: string): Promise<MyNotificationSettings> {
  const { data, error } = await supabase
    .from('staff_notification_settings')
    .select('email, patient_message, assistance, ai_emergency, ai_low_rating')
    .eq('user_id', userId)
    .maybeSingle();
  if (error) throw fail(error, staffText().notifications.errors.load);
  if (!data) return DEFAULT_SETTINGS;
  const r = data as Row;
  return {
    email: String(r.email ?? ''),
    kinds: {
      patient_message: r.patient_message !== false,
      assistance: r.assistance !== false,
      ai_emergency: r.ai_emergency !== false,
      ai_low_rating: r.ai_low_rating !== false,
    },
  };
}

export async function saveMySettings(supabase: SupabaseClient, userId: string, s: MyNotificationSettings): Promise<void> {
  const { error } = await supabase.from('staff_notification_settings').upsert(
    { user_id: userId, email: s.email.trim().toLowerCase() || null, ...s.kinds },
    { onConflict: 'user_id' },
  );
  if (error) throw fail(error, staffText().notifications.errors.save);
}

export async function listGroupEmails(supabase: SupabaseClient): Promise<GroupEmail[]> {
  const { data, error } = await supabase.from('notification_group_emails').select('id, email').order('email');
  if (error) throw fail(error, staffText().notifications.errors.load);
  return ((data as Row[] | null) ?? []).map((r) => ({ id: String(r.id), email: String(r.email) }));
}

export async function addGroupEmail(supabase: SupabaseClient, email: string): Promise<void> {
  const { error } = await supabase.from('notification_group_emails').insert({ email: email.trim().toLowerCase() });
  if (error) throw fail(error, staffText().notifications.errors.save);
}

export async function removeGroupEmail(supabase: SupabaseClient, id: string): Promise<void> {
  const { error } = await supabase.from('notification_group_emails').delete().eq('id', id);
  if (error) throw fail(error, staffText().notifications.errors.save);
}

/** Admin: notification events, newest first; `before` = the last id already shown. */
export async function listNotificationEvents(supabase: SupabaseClient, before?: number): Promise<NotificationEventRow[]> {
  const { data, error } = await supabase.rpc('staff_notification_events', {
    p_limit: EVENT_PAGE_SIZE,
    p_before_id: before ?? null,
  });
  if (error) throw fail(error, staffText().notifications.errors.load);
  return ((data as Row[] | null) ?? []).map((r) => ({
    id: Number(r.id),
    kind: r.kind as NotificationKind,
    createdAt: String(r.created_at ?? ''),
    refId: String(r.ref_id ?? ''),
    patient: { name: String(r.patient_name ?? ''), username: String(r.patient_username ?? '') },
    total: Number(r.total ?? 0),
    sent: Number(r.sent ?? 0),
    waiting: Number(r.waiting ?? 0),
    failed: Number(r.failed ?? 0),
    expired: Number(r.expired ?? 0),
    lastSentAt: (r.last_sent_at as string | null) ?? null,
  }));
}

/** Admin: the emails of one event, problems first. */
export async function getEventDeliveries(supabase: SupabaseClient, eventId: number): Promise<NotificationDelivery[]> {
  const { data, error } = await supabase.rpc('staff_notification_deliveries', { p_event_id: eventId });
  if (error) throw fail(error, staffText().notifications.errors.detailsLoad);
  return ((data as Row[] | null) ?? []).map((r) => {
    const role = r.recipient_role === 'admin' || r.recipient_role === 'staff' ? r.recipient_role : null;
    return {
      id: Number(r.id),
      email: String(r.email ?? ''),
      recipient: { name: String(r.recipient_name ?? ''), username: String(r.recipient_username ?? ''), role },
      status: r.status as DeliveryStatus,
      attempts: Number(r.attempts ?? 0),
      createdAt: String(r.created_at ?? ''),
      sentAt: (r.sent_at as string | null) ?? null,
      nextAttemptAt: (r.next_attempt_at as string | null) ?? null,
      error: (r.last_error as string | null) ?? null,
    };
  });
}

/** Where the dashboard shows what an event is about. */
export function eventHref(e: Pick<NotificationEventRow, 'kind' | 'refId'>): string {
  const id = encodeURIComponent(e.refId);
  return e.kind === 'patient_message' ? `/messages?c=${id}` : `/alerts?type=${e.kind}&id=${id}`;
}
