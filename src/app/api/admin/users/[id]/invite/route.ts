import { NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import {
  ApiError,
  assertCanManageRole,
  requireStaffCaller,
  staffJsonError,
  writeAudit,
  type AccountRole,
} from '@/lib/server/staff-auth';
import {
  MAX_INVITES_PER_HOUR,
  inviteLinkBase,
  queueInvitation,
  recentInvitations,
  type InviteLanguage,
} from '@/lib/server/invitations';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * POST /api/admin/users/:id/invite — (Re)send the invitation email. Body: { language? }.
 * For accounts that have not signed in yet; replaces any earlier invitation link.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const caller = await requireStaffCaller();
    const { id } = await params;
    if (!UUID_RE.test(id)) throw new ApiError(400, 'Invalid user id.');
    if (id === caller.userId) throw new ApiError(400, 'You cannot invite yourself.');
    const body = await request.json().catch(() => null);

    const admin = createAdminClient();
    const { data: row, error: rowErr } = await admin
      .from('account_roles')
      .select('role, is_active')
      .eq('user_id', id)
      .maybeSingle();
    if (rowErr) throw rowErr;
    if (!row) throw new ApiError(404, 'User not found.');
    assertCanManageRole(caller, row.role as AccountRole);
    if (!row.is_active) throw new ApiError(409, 'Re-enable this account before sending an invitation.');

    const { data: auth, error: authErr } = await admin.auth.admin.getUserById(id);
    if (authErr || !auth?.user?.email) throw new ApiError(404, 'This account has no email address.');
    if (auth.user.last_sign_in_at) {
      throw new ApiError(409, 'This person has already signed in. Use Reset Password instead.');
    }
    if ((await recentInvitations(admin, id)) >= MAX_INVITES_PER_HOUR) {
      throw new ApiError(429, 'Too many invitations for this account. Try again in an hour.');
    }

    let language: InviteLanguage = body?.language === 'es' ? 'es' : 'en';
    if (body?.language !== 'en' && body?.language !== 'es') {
      // Not chosen: the language of the last invitation.
      const { data: last } = await admin
        .from('account_invitations')
        .select('language')
        .eq('user_id', id)
        .order('id', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (last?.language === 'es') language = 'es';
    }

    await queueInvitation(admin, {
      userId: id,
      email: auth.user.email.toLowerCase(),
      language,
      createdBy: caller.userId,
      linkBase: inviteLinkBase(request),
    });
    await writeAudit(admin, caller, 'account.invitation_send', id, { language, resend: true }).catch((e) =>
      console.error('[admin api] audit failed', e),
    );
    return NextResponse.json({ ok: true });
  } catch (e) {
    return staffJsonError(e);
  }
}
