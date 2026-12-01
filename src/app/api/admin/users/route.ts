import { NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import {
  ApiError,
  EMAIL_RE,
  NAME_MAX,
  ROLES,
  USERNAME_RE,
  assertCanManageRole,
  cleanPhone,
  staffJsonError,
  passwordProblem,
  requireStaffCaller,
  usernameTaken,
  writeAudit,
  type AccountRole,
} from '@/lib/server/staff-auth';
import { inviteLinkBase, queueInvitation, type InviteLanguage } from '@/lib/server/invitations';

/**
 * POST /api/admin/users — create an account (Users > Add User).
 * Body: { username, email, signIn?, password?, language?, role, name?, phone? }
 * username is the research ID (REDCap participant_code): required for patients,
 * ignored for Careteam/Admin accounts, which have none. name is the display name.
 * The login is created with the secret key, then admin_provision_account sets
 * the username / role / display name.
 *   signIn 'invite': no password yet; an invitation email (language 'en' | 'es') with a
 *     one-time link to set one is queued (src/lib/server/invitations.ts).
 *   signIn 'password' (default): a temporary password, to be changed at first sign-in.
 */
export async function POST(request: Request) {
  try {
    const caller = await requireStaffCaller();
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') throw new ApiError(400, 'Invalid request.');

    const role = String(body.role ?? 'patient') as AccountRole;
    const isPatient = role === 'patient';
    const username = isPatient ? String(body.username ?? '').trim() : '';
    const email = String(body.email ?? '').trim().toLowerCase();
    const invite = body.signIn === 'invite';
    const language: InviteLanguage = body.language === 'es' ? 'es' : 'en';
    const password = body.password;
    const name = String(body.name ?? '').trim();
    const phone = cleanPhone(body.phone);

    if (!ROLES.includes(role)) throw new ApiError(400, 'Choose a valid role.');
    if (isPatient && !USERNAME_RE.test(username)) throw new ApiError(400, 'Participant ID must be 3–20 letters or numbers.');
    if (!EMAIL_RE.test(email) || email.length > 254) throw new ApiError(400, 'Enter a valid email address.');
    const pwProblem = invite ? null : passwordProblem(password);
    if (pwProblem) throw new ApiError(400, pwProblem);
    if (name.length > NAME_MAX) throw new ApiError(400, 'Display name must be 100 characters or fewer.');
    assertCanManageRole(caller, role);

    const admin = createAdminClient();
    if (isPatient && (await usernameTaken(admin, username))) {
      throw new ApiError(409, `The Participant ID “${username}” is already taken.`);
    }

    const { data, error } = await admin.auth.admin.createUser({
      email,
      ...(invite ? {} : { password: password as string }),
      email_confirm: true,
      user_metadata: name ? { full_name: name } : undefined,
      app_metadata: {
        ...(isPatient ? { username } : {}),
        account_role: role,
        must_change_password: !invite,
      },
    });
    if (error) {
      const msg = error.message.toLowerCase();
      if (msg.includes('already') && (msg.includes('registered') || msg.includes('exists'))) {
        throw new ApiError(409, 'An account with this email already exists.');
      }
      if (msg.includes('password')) throw new ApiError(400, error.message);
      throw new ApiError(400, `Could not create the account: ${error.message}`);
    }
    // GoTrue writes app_metadata after the insert trigger runs, so apply the
    // staff-chosen username / role / display name (+ temp-password flag) now.
    const { error: provErr } = await admin.rpc('admin_provision_account', {
      p_user_id: data.user.id,
      p_username: isPatient ? username : null,
      p_role: role,
      p_display_name: name || null,
    });
    if (provErr) {
      // Roll back the half-created login so the form can simply be retried.
      await admin.auth.admin.deleteUser(data.user.id).catch(() => undefined);
      if (provErr.code === '23505') throw new ApiError(409, `The Participant ID “${username}” is already taken.`);
      throw new ApiError(400, `Could not finish creating the account: ${provErr.message}`);
    }
    if (phone) {
      const { error: phoneErr } = await admin.from('profiles').update({ phone }).eq('id', data.user.id);
      if (phoneErr) console.error('[admin api] could not save phone', phoneErr);
    }
    if (invite) {
      try {
        // They choose their own password from the invitation, so no temporary-password step.
        const { error: flagErr } = await admin
          .from('account_roles')
          .update({ must_change_password: false })
          .eq('user_id', data.user.id);
        if (flagErr) throw new Error(flagErr.message);
        await queueInvitation(admin, {
          userId: data.user.id,
          email,
          language,
          createdBy: caller.userId,
          linkBase: inviteLinkBase(request),
        });
      } catch (e) {
        // Roll back so the form can simply be retried.
        console.error('[admin api] could not queue the invitation', e);
        await admin.auth.admin.deleteUser(data.user.id).catch(() => undefined);
        throw new ApiError(500, 'Could not send the invitation. Try again.');
      }
      await writeAudit(admin, caller, 'account.invitation_send', data.user.id, { language }).catch((e) =>
        console.error('[admin api] audit failed', e),
      );
    }
    return NextResponse.json({ id: data.user.id, invited: invite }, { status: 201 });
  } catch (e) {
    return staffJsonError(e);
  }
}
