import type { RealtimeChannel, SupabaseClient } from '@supabase/supabase-js';
import { staffText } from '@/lib/i18n/staff';

/**
 * Staff-side chat data access. Mirrors happyhearts/lib/services/chat_service.dart.
 * The database (trigger + RLS) decides sender_id / sender_role / created_at, so
 * clients only ever send { id, conversation_id, content }.
 *
 * Editing and deleting go through database functions (migration
 * happyhearts/supabase/migrations/20261125000100_chat_message_edit_delete.sql): a message keeps
 * its id and is updated in place; its earlier texts are kept in chat_message_revisions.
 */

export const MAX_MESSAGE_LENGTH = 4000;
export const PAGE_SIZE = 30;
const COLUMNS =
  'id, conversation_id, sender_id, sender_role, content, created_at, edited_at, deleted_at, deleted_by_role, purged_at, edit_count';

/** The sender may edit a message for this long after sending (checked again by the database)... */
export const EDIT_WINDOW_MS = 15 * 60 * 1000;
/** ...at most this many times. */
export const MAX_EDITS = 10;
export const MAX_REASON_LENGTH = 500;

export type SendState = 'sent' | 'pending' | 'failed';

export interface ChatMessage {
  id: string;
  conversationId: string;
  senderId: string | null;
  senderRole: 'user' | 'team';
  content: string;
  createdAt: string; // ISO (UTC from server)
  state: SendState;
  /** Last edit by the sender; null if never edited. */
  editedAt: string | null;
  /** Deleted (shown as a placeholder; content is empty). */
  deletedAt: string | null;
  /** Who deleted it: the patient ('user') or the team ('team'). */
  deletedByRole: 'user' | 'team' | null;
  /** Its text was erased from the history too (Admin). */
  purged: boolean;
  /** Times the sender edited it (at most MAX_EDITS). */
  editCount: number;
}

export type RevisionAction = 'edit' | 'delete' | 'restore' | 'purge';

/** One earlier version of a message (chat_message_history). */
export interface MessageRevision {
  id: number;
  action: RevisionAction;
  /** The text just before this action; null for restore/purge or once erased. */
  content: string | null;
  actorId: string;
  actorRole: string;
  actorName: string | null;
  reason: string | null;
  createdAt: string;
}

export interface Patient {
  id: string;
  fullName: string;
  username: string;
}

/**
 * One conversation with a patient. A patient can have several (by topic); the whole research
 * team sees and answers all of them. A conversation the patient deleted is still listed here,
 * read-only.
 */
export interface ConversationSummary {
  id: string;
  patient: Patient;
  /** Its name, else the start of its first message; '' while it has no message. */
  title: string;
  /** Named by the patient or the team. */
  customTitle: boolean;
  createdAt: string;
  /** The patient deleted it: no one can write in it any more. */
  deletedAt: string | null;
  lastMessageAt: string | null;
  lastMessage: ChatMessage | null;
}

export interface PatientListItem extends Patient {
  conversationId: string | null;
  lastMessageAt: string | null;
}

export class ChatError extends Error {
  constructor(message: string, public code?: string) {
    super(message);
  }
}

/** Thrown when migration 20261019000600_staff_chat_helpers.sql has not been applied. */
export class MissingMigrationError extends ChatError {}

type Row = Record<string, unknown>;

export function toMessage(r: Row, state: SendState = 'sent'): ChatMessage {
  return {
    id: String(r.id),
    conversationId: String(r.conversation_id),
    senderId: (r.sender_id as string | null) ?? null,
    senderRole: r.sender_role === 'team' ? 'team' : 'user',
    content: String(r.content ?? ''),
    createdAt: String(r.created_at),
    state,
    editedAt: (r.edited_at as string | null) ?? null,
    deletedAt: (r.deleted_at as string | null) ?? null,
    deletedByRole: r.deleted_by_role === 'user' || r.deleted_by_role === 'team' ? r.deleted_by_role : null,
    purged: !!r.purged_at,
    editCount: Number(r.edit_count ?? 0),
  };
}

/** The sender may still edit this message (the database decides for good). */
export function canEdit(m: ChatMessage, myId: string | null, now = Date.now()) {
  return (
    !!myId &&
    m.senderId === myId &&
    m.state === 'sent' &&
    !m.deletedAt &&
    m.editCount < MAX_EDITS &&
    now - Date.parse(m.createdAt) < EDIT_WINDOW_MS
  );
}

/** Ascending by (createdAt, id) — same stable order as the mobile app. */
export function compareMessages(a: ChatMessage, b: ChatMessage) {
  const t = Date.parse(a.createdAt) - Date.parse(b.createdAt);
  if (t !== 0) return t;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** Error messages in the dashboard's language (src/lib/i18n/staff). */
const E = () => staffText().messages.errors;

function pgError(e: { code?: string; message?: string } | null, fallback: string): ChatError {
  if (!e) return new ChatError(fallback);
  if (e.code === 'PGRST202' || e.code === '42883') {
    return new MissingMigrationError(E().missingFunction, e.code);
  }
  if (e.code === '42501') return new ChatError(staffText().common.noStaffPermission, e.code);
  if (e.code === '23514') return new ChatError(E().tooLong(MAX_MESSAGE_LENGTH), e.code);
  if (e.code === 'HC001') return new ChatError(E().editWindow, e.code);
  if (e.code === 'HC002') return new ChatError(E().alreadyDeleted, e.code);
  if (e.code === 'HC003') return new ChatError(E().erased, e.code);
  if (e.code === 'HC004') return new ChatError(E().reasonNeeded(MAX_REASON_LENGTH), e.code);
  if (e.code === 'HC006') return new ChatError(E().editLimit(MAX_EDITS), e.code);
  if (e.code === 'HC007') return new ChatError(E().conversationDeleted, e.code);
  return new ChatError(`${fallback}: ${e.message ?? E().unknown}`, e.code);
}

function toPatient(raw: unknown, fallbackId: string): Patient {
  const p = (Array.isArray(raw) ? raw[0] : raw) as Row | null | undefined;
  return {
    id: (p?.id as string) ?? fallbackId,
    fullName: ((p?.full_name as string) ?? '').trim(),
    username: (p?.username as string) ?? '',
  };
}

function toSummary(r: Row): ConversationSummary {
  const last = r.last_message as Row | null;
  return {
    id: String(r.id),
    patient: {
      id: String(r.patient_id),
      fullName: ((r.full_name as string) ?? '').trim(),
      username: (r.username as string) ?? '',
    },
    title: ((r.title as string | null) ?? '').trim(),
    customTitle: r.custom_title === true,
    createdAt: String(r.created_at),
    deletedAt: (r.deleted_at as string | null) ?? null,
    lastMessageAt: (r.last_message_at as string | null) ?? (last ? String(last.created_at) : null),
    lastMessage: last ? toMessage(last) : null,
  };
}

/** Every conversation (deleted ones too), most recent first, with its title and last message. */
export async function listConversations(supabase: SupabaseClient): Promise<ConversationSummary[]> {
  const { data, error } = await supabase.rpc('staff_list_conversations', { p_limit: 500 });
  if (error) throw pgError(error, E().loadConversations);
  return ((data ?? []) as Row[]).map(toSummary);
}

export async function getConversation(
  supabase: SupabaseClient,
  conversationId: string
): Promise<ConversationSummary | null> {
  const { data, error } = await supabase.rpc('staff_list_conversations', { p_conversation_id: conversationId });
  if (error) throw pgError(error, E().loadConversation);
  const row = ((data ?? []) as Row[])[0];
  return row ? toSummary(row) : null;
}

/** Rename a conversation; an empty title goes back to the start of its first message. */
export async function renameConversation(supabase: SupabaseClient, conversationId: string, title: string): Promise<void> {
  const { error } = await supabase.rpc('rename_conversation', { p_conversation_id: conversationId, p_title: title.trim() });
  if (error) throw pgError(error, E().renameFailed);
}

/** Newest-first keyset pagination on (created_at, id); returned ascending. */
export async function fetchPage(
  supabase: SupabaseClient,
  conversationId: string,
  before?: ChatMessage
): Promise<{ messages: ChatMessage[]; hasMore: boolean }> {
  let q = supabase.from('chat_messages').select(COLUMNS).eq('conversation_id', conversationId);
  if (before) {
    const ts = new Date(before.createdAt).toISOString();
    q = q.or(`created_at.lt.${ts},and(created_at.eq.${ts},id.lt.${before.id})`);
  }
  const { data, error } = await q
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(PAGE_SIZE);
  if (error) throw pgError(error, E().loadMessages);
  const rows = (data ?? []) as Row[];
  return { messages: rows.map((r) => toMessage(r)).reverse(), hasMore: rows.length >= PAGE_SIZE };
}

/** Messages at/after `after` — used to recover anything missed while disconnected. */
export async function fetchSince(
  supabase: SupabaseClient,
  conversationId: string,
  after: string
): Promise<ChatMessage[]> {
  const { data, error } = await supabase
    .from('chat_messages')
    .select(COLUMNS)
    .eq('conversation_id', conversationId)
    .gte('created_at', after)
    .order('created_at', { ascending: true })
    .order('id', { ascending: true })
    .limit(200);
  if (error) throw pgError(error, E().loadMessages);
  return ((data ?? []) as Row[]).map((r) => toMessage(r));
}

/**
 * Insert with a client-generated id, so a retry can never create a duplicate.
 * A duplicate-key error on retry means the first attempt actually succeeded.
 */
export async function sendMessage(
  supabase: SupabaseClient,
  conversationId: string,
  messageId: string,
  content: string
): Promise<ChatMessage> {
  const { data, error } = await supabase
    .from('chat_messages')
    .insert({ id: messageId, conversation_id: conversationId, content })
    .select(COLUMNS)
    .single();
  if (!error && data) return toMessage(data as Row);

  if (error?.code === '23505') {
    const { data: existing } = await supabase
      .from('chat_messages')
      .select(COLUMNS)
      .eq('id', messageId)
      .maybeSingle();
    if (existing) return toMessage(existing as Row);
  }
  throw pgError(error, E().notSent);
}

async function messageAction(
  supabase: SupabaseClient,
  fn: string,
  args: Record<string, unknown>,
  fallback: string
): Promise<ChatMessage> {
  const { data, error } = await supabase.rpc(fn, args);
  if (error) throw pgError(error, fallback);
  const row = (Array.isArray(data) ? data[0] : data) as Row | null;
  if (!row?.id) throw new ChatError(fallback);
  return toMessage(row);
}

/** Edit your own message (within EDIT_WINDOW_MS); returns it as saved. */
export const editMessage = (supabase: SupabaseClient, messageId: string, content: string) =>
  messageAction(supabase, 'chat_edit_message', { p_message_id: messageId, p_content: content }, E().editFailed);

/** Delete your own message, or remove a patient's message (a reason is required then). */
export const deleteMessage = (supabase: SupabaseClient, messageId: string, reason?: string) =>
  messageAction(supabase, 'chat_delete_message', { p_message_id: messageId, p_reason: reason ?? null }, E().deleteFailed);

/** Admin: bring a deleted message back. */
export const restoreMessage = (supabase: SupabaseClient, messageId: string) =>
  messageAction(supabase, 'chat_restore_message', { p_message_id: messageId }, E().restoreFailed);

/** Admin: erase a message's text everywhere, its history included. Cannot be undone. */
export const purgeMessage = (supabase: SupabaseClient, messageId: string, reason: string) =>
  messageAction(supabase, 'chat_purge_message', { p_message_id: messageId, p_reason: reason }, E().purgeFailed);

/** Earlier versions of a message, oldest first (Careteam/Admin; each read is audit-logged). */
export async function messageHistory(supabase: SupabaseClient, messageId: string): Promise<MessageRevision[]> {
  const { data, error } = await supabase.rpc('chat_message_history', { p_message_id: messageId });
  if (error) throw pgError(error, E().historyFailed);
  return ((data ?? []) as Row[]).map((r) => ({
    id: Number(r.revision_id),
    action: r.action as RevisionAction,
    content: (r.content as string | null) ?? null,
    actorId: String(r.actor_id),
    actorRole: String(r.actor_role),
    actorName: (r.actor_name as string | null) ?? null,
    reason: (r.reason as string | null) ?? null,
    createdAt: String(r.created_at),
  }));
}

export async function listPatients(supabase: SupabaseClient): Promise<PatientListItem[]> {
  const { data, error } = await supabase.rpc('staff_list_patients');
  if (error) throw pgError(error, E().loadPatients);
  return ((data ?? []) as Row[]).map((r) => ({
    id: String(r.id),
    fullName: ((r.full_name as string) ?? '').trim(),
    username: (r.username as string) ?? '',
    conversationId: (r.conversation_id as string | null) ?? null,
    lastMessageAt: (r.last_message_at as string | null) ?? null,
  }));
}

export async function openConversationForPatient(
  supabase: SupabaseClient,
  patientId: string
): Promise<string> {
  const { data, error } = await supabase.rpc('staff_get_or_create_conversation', {
    p_patient_id: patientId,
  });
  if (error) throw pgError(error, E().open);
  const row = (Array.isArray(data) ? data[0] : data) as Row | null;
  if (!row?.id) throw new ChatError(E().openDot);
  return String(row.id);
}

/** Names for staff authors of team messages (staff can read all profiles). */
export async function fetchProfiles(
  supabase: SupabaseClient,
  ids: string[]
): Promise<Patient[]> {
  if (ids.length === 0) return [];
  const { data } = await supabase.from('profiles').select('id, full_name, username').in('id', ids);
  return ((data ?? []) as Row[]).map((r) => toPatient(r, String(r.id)));
}

/**
 * One channel for every conversation; RLS limits delivery to what staff may read.
 * New messages arrive as INSERT, edits and deletions as UPDATE (same message id).
 */
export function subscribeToAllMessages(
  supabase: SupabaseClient,
  key: string,
  onInsert: (m: ChatMessage) => void,
  onUpdate: (m: ChatMessage) => void,
  onStatus: (connected: boolean) => void
): RealtimeChannel {
  const handle = (cb: (m: ChatMessage) => void) => (payload: { new: unknown }) => {
    try {
      const m = toMessage(payload.new as Row);
      if (m.conversationId && m.conversationId !== 'null') cb(m);
    } catch {
      /* ignore malformed payloads */
    }
  };
  const channel = supabase
    .channel(`staff-chat:${key}`)
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'chat_messages' }, handle(onInsert))
    .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'chat_messages' }, handle(onUpdate))
    .subscribe((status) => onStatus(status === 'SUBSCRIBED'));
  return channel;
}

export function newMessageId(): string {
  const c = globalThis.crypto as Crypto;
  // randomUUID only exists in secure contexts (https / localhost).
  if (typeof c.randomUUID === 'function') return c.randomUUID();
  const b = new Uint8Array(16);
  c.getRandomValues(b);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function patientName(p: Patient) {
  return p.fullName || (p.username ? `@${p.username}` : E().unknownPatient);
}
