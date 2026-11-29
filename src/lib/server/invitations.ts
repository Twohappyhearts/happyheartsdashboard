import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * Account invitations (migration 20261129000200_account_invitations.sql). The dashboard creates
 * the invitation; the Edge Function staff-notifications emails it through the email provider
 * (Brevo) with a one-time link to /invite#t=<token> and keeps only the token's SHA-256 hash; the
 * public /api/invitations routes check the token and set the password.
 */

export type InviteLanguage = 'en' | 'es';

/** New invitations for one account per hour (Add User + Resend). */
export const MAX_INVITES_PER_HOUR = 5;

/** Statuses of an invitation that can still be used or is still being sent. */
const OPEN = ['pending', 'sending', 'sent'];

const BASE_RE = /^https?:\/\/[^/?#\s]+$/;

export const hashToken = (token: string) => createHash('sha256').update(token, 'utf8').digest('hex');

/**
 * The dashboard address the email links to: APP_URL when set; in development the local
 * dashboard; otherwise null (the Edge Function's DASHBOARD_URL). The request's Host header is
 * never trusted in production: a forged one would send the link somewhere else.
 */
export function inviteLinkBase(request: Request): string | null {
  const configured = (process.env.APP_URL ?? '').trim().replace(/\/+$/, '');
  if (BASE_RE.test(configured)) return configured;
  if (process.env.NODE_ENV !== 'production') {
    const origin = new URL(request.url).origin;
    if (BASE_RE.test(origin)) return origin;
  }
  return null;
}

/** Makes the open invitations of an account unusable (a newer invitation or a temporary password replaces them). */
export async function revokeInvitations(admin: SupabaseClient, userId: string): Promise<void> {
  const { error } = await admin
    .from('account_invitations')
    .update({ status: 'revoked', token_hash: null, expires_at: null })
    .eq('user_id', userId)
    .in('status', OPEN);
  if (error) throw new Error(error.message);
}

/** A new invitation for the account (replacing any open one); it is emailed within a minute. */
export async function queueInvitation(
  admin: SupabaseClient,
  opts: { userId: string; email: string; language: InviteLanguage; createdBy: string; linkBase: string | null },
): Promise<void> {
  await revokeInvitations(admin, opts.userId);
  const { error } = await admin.from('account_invitations').insert({
    user_id: opts.userId,
    email: opts.email,
    language: opts.language,
    created_by: opts.createdBy,
    link_base: opts.linkBase,
  });
  if (error) throw new Error(error.message);
}

/** Invitations made for the account in the last hour. */
export async function recentInvitations(admin: SupabaseClient, userId: string): Promise<number> {
  const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const { count, error } = await admin
    .from('account_invitations')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', userId)
    .gte('created_at', since);
  if (error) throw new Error(error.message);
  return count ?? 0;
}

export type InvitationProblem = 'invalid' | 'expired' | 'used';

export interface OpenInvitation {
  id: number;
  userId: string;
  email: string;
  language: InviteLanguage;
  role: 'patient' | 'staff' | 'admin';
  expiresAt: string;
}

/** The invitation a link token belongs to, if it can still be used. */
export async function findInvitation(
  admin: SupabaseClient,
  token: unknown,
): Promise<{ ok: true; invitation: OpenInvitation } | { ok: false; problem: InvitationProblem }> {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{40,64}$/.test(token)) return { ok: false, problem: 'invalid' };
  const { data, error } = await admin
    .from('account_invitations')
    .select('id, user_id, email, language, status, expires_at')
    .eq('token_hash', hashToken(token))
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) return { ok: false, problem: 'invalid' };
  if (data.status === 'accepted') return { ok: false, problem: 'used' };
  if (data.status !== 'sent' || !data.expires_at) return { ok: false, problem: 'invalid' };
  if (Date.parse(data.expires_at) <= Date.now()) return { ok: false, problem: 'expired' };

  const { data: account, error: roleErr } = await admin
    .from('account_roles')
    .select('role, is_active')
    .eq('user_id', data.user_id)
    .maybeSingle();
  if (roleErr) throw new Error(roleErr.message);
  if (!account?.is_active) return { ok: false, problem: 'invalid' };

  return {
    ok: true,
    invitation: {
      id: Number(data.id),
      userId: String(data.user_id),
      email: String(data.email),
      language: data.language === 'es' ? 'es' : 'en',
      role: account.role,
      expiresAt: String(data.expires_at),
    },
  };
}
