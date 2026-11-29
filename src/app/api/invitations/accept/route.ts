import { NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { passwordProblem } from '@/lib/server/staff-auth';
import { findInvitation, revokeInvitations } from '@/lib/server/invitations';

/**
 * POST /api/invitations/accept — public. Body: { token, password }.
 * Uses the invitation once: sets the account's password (secret key), clears the
 * temporary-password flag, and logs it. 200 { role, email }; 400 { problem: 'password' };
 * 410 { problem: 'invalid' | 'expired' | 'used' }.
 */
export async function POST(request: Request) {
  try {
    const body = await request.json().catch(() => null);
    const admin = createAdminClient();
    const found = await findInvitation(admin, body?.token);
    if (!found.ok) return NextResponse.json({ problem: found.problem }, { status: 410 });
    const inv = found.invitation;

    const password = body?.password;
    if (passwordProblem(password)) return NextResponse.json({ problem: 'password' }, { status: 400 });

    // Use it up first, so two tabs cannot both set a password with one link.
    const now = new Date().toISOString();
    const { data: claimed, error: claimErr } = await admin
      .from('account_invitations')
      .update({ status: 'accepted', accepted_at: now })
      .eq('id', inv.id)
      .eq('status', 'sent')
      .gt('expires_at', now)
      .select('id');
    if (claimErr) throw new Error(claimErr.message);
    if (!claimed?.length) return NextResponse.json({ problem: 'used' }, { status: 410 });

    const { error: pwErr } = await admin.auth.admin.updateUserById(inv.userId, { password: password as string });
    if (pwErr) {
      // Give the link back so the person can try another password.
      await admin.from('account_invitations').update({ status: 'sent', accepted_at: null }).eq('id', inv.id);
      console.error('[invitations] could not set the password', pwErr.message);
      return NextResponse.json({ problem: 'password' }, { status: 400 });
    }

    const { error: flagErr } = await admin
      .from('account_roles')
      .update({ must_change_password: false })
      .eq('user_id', inv.userId);
    if (flagErr) console.error('[invitations] could not clear the temporary-password flag', flagErr.message);
    await revokeInvitations(admin, inv.userId).catch(() => undefined);
    const { error: auditErr } = await admin.from('audit_log').insert({
      actor_id: inv.userId,
      actor_role: inv.role,
      action: 'account.invitation_accept',
      target_type: 'account',
      target_id: inv.userId,
      subject_user_id: inv.userId,
      details: {},
    });
    if (auditErr) console.error('[invitations] audit failed', auditErr.message);

    return NextResponse.json({ role: inv.role, email: inv.email });
  } catch (e) {
    console.error('[invitations] accept failed', e instanceof Error ? e.message : e);
    return NextResponse.json({ problem: 'error' }, { status: 500 });
  }
}
