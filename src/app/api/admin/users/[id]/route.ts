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
  requireStaffCaller,
  usernameTaken,
  writeAudit,
  type AccountRole,
} from '@/lib/server/staff-auth';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** ~100 years: Supabase's way to block sign-in until the ban is lifted. */
const BAN_FOREVER = '876000h';

/**
 * PATCH /api/admin/users/:id — Edit User / Enable-Disable.
 * Body (all optional): { role, name, email, username, isActive, phone }
 * - name: the display name (profiles.full_name).
 * - email: the login email (Supabase Auth); not for your own account.
 * - username: the research ID (REDCap participant_code), patients only. Careteam and
 *   Admin accounts have none: turning a patient into one clears it, turning an account
 *   into a patient requires one.
 * Email and username changes are written to audit_log (old -> new).
 * Disabling keeps all data, blocks sign-in (auth ban) and RLS access
 * (account_roles.is_active=false).
 */
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const caller = await requireStaffCaller();
    const { id } = await params;
    if (!UUID_RE.test(id)) throw new ApiError(400, 'Invalid user id.');
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') throw new ApiError(400, 'Invalid request.');

    const admin = createAdminClient();
    const [{ data: current, error: curErr }, { data: profile, error: profErr }] = await Promise.all([
      admin.from('account_roles').select('role, is_active').eq('user_id', id).maybeSingle(),
      admin.from('profiles').select('username').eq('id', id).maybeSingle(),
    ]);
    if (curErr) throw curErr;
    if (profErr) throw profErr;
    if (!current || !profile) throw new ApiError(404, 'User not found.');
    const isSelf = id === caller.userId;
    // Careteam accounts may change Patient accounts only, in any way; Admins any account.
    // Anyone may edit their own display name and phone (role, status and email changes
    // on your own account are refused below).
    if (!isSelf) assertCanManageRole(caller, current.role as AccountRole);

    // ---- Validate everything first, so a bad field changes nothing. ----
    const roleUpdate: { role?: AccountRole; is_active?: boolean } = {};
    if (body.role !== undefined) {
      const role = String(body.role) as AccountRole;
      if (!ROLES.includes(role)) throw new ApiError(400, 'Choose a valid role.');
      if (role !== current.role) {
        if (isSelf) throw new ApiError(400, 'You cannot change your own role.');
        assertCanManageRole(caller, current.role as AccountRole, role);
        roleUpdate.role = role;
      }
    }
    if (body.isActive !== undefined) {
      const isActive = Boolean(body.isActive);
      if (isActive !== current.is_active) {
        if (isSelf) throw new ApiError(400, 'You cannot disable your own account.');
        roleUpdate.is_active = isActive;
      }
    }
    const finalRole = roleUpdate.role ?? (current.role as AccountRole);

    const profileUpdate: { full_name?: string; phone?: string | null; username?: string | null } = {};
    if (body.name !== undefined) {
      const name = String(body.name ?? '').trim();
      if (name.length > NAME_MAX) throw new ApiError(400, 'Display name must be 100 characters or fewer.');
      profileUpdate.full_name = name;
    }
    if (body.phone !== undefined) profileUpdate.phone = cleanPhone(body.phone);

    const oldUsername = (profile.username as string | null) ?? null;
    if (finalRole === 'patient') {
      const requested = body.username !== undefined ? String(body.username ?? '').trim() : oldUsername ?? '';
      if (!requested) throw new ApiError(400, 'Enter a Participant ID for this patient.');
      if (requested !== oldUsername) {
        if (!USERNAME_RE.test(requested)) throw new ApiError(400, 'Participant ID must be 3–20 letters or numbers.');
        if (await usernameTaken(admin, requested, id)) {
          throw new ApiError(409, `The Participant ID “${requested}” is already taken.`);
        }
        profileUpdate.username = requested;
      }
    } else if (oldUsername !== null) {
      profileUpdate.username = null;
    }

    let newEmail: string | null = null;
    let oldEmail: string | null = null;
    if (body.email !== undefined) {
      const email = String(body.email ?? '').trim().toLowerCase();
      if (!EMAIL_RE.test(email) || email.length > 254) throw new ApiError(400, 'Enter a valid email address.');
      const { data: authUser, error: authErr } = await admin.auth.admin.getUserById(id);
      if (authErr || !authUser?.user) throw new ApiError(404, 'User not found.');
      oldEmail = (authUser.user.email ?? '').toLowerCase();
      if (email !== oldEmail) {
        if (isSelf) throw new ApiError(400, 'You cannot change your own email here.');
        newEmail = email;
      }
    }

    // ---- Apply: login email first (it can still be refused), then profile, then access. ----
    if (newEmail) {
      const { error } = await admin.auth.admin.updateUserById(id, { email: newEmail, email_confirm: true });
      if (error) {
        const msg = error.message.toLowerCase();
        if (msg.includes('already') && (msg.includes('registered') || msg.includes('exists'))) {
          throw new ApiError(409, 'An account with this email already exists.');
        }
        throw new ApiError(400, `Could not change the email: ${error.message}`);
      }
      await writeAudit(admin, caller, 'account.email.change', id, { from: oldEmail, to: newEmail });
    }
    if (Object.keys(profileUpdate).length > 0) {
      const { error } = await admin.from('profiles').update(profileUpdate).eq('id', id);
      if (error) {
        if (error.code === '23505' && profileUpdate.username) {
          throw new ApiError(409, `The username “${profileUpdate.username}” is already taken.`);
        }
        throw error;
      }
      if (profileUpdate.username !== undefined) {
        await writeAudit(admin, caller, 'profile.username.change', id, {
          from: oldUsername,
          to: profileUpdate.username,
        });
      }
    }
    if (roleUpdate.is_active !== undefined) {
      const { error } = await admin.auth.admin.updateUserById(id, {
        ban_duration: roleUpdate.is_active ? 'none' : BAN_FOREVER,
      });
      if (error) throw new ApiError(400, `Could not update sign-in access: ${error.message}`);
    }
    if (Object.keys(roleUpdate).length > 0) {
      const { error } = await admin.from('account_roles').update(roleUpdate).eq('user_id', id);
      if (error) throw error;
    }
    return NextResponse.json({ ok: true });
  } catch (e) {
    return staffJsonError(e);
  }
}
