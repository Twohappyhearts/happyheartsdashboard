import { NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { findInvitation } from '@/lib/server/invitations';

/**
 * POST /api/invitations/check — public (the invited person is not signed in yet).
 * Body: { token } from the invitation link. 200 { email, role, language, expiresAt } or
 * 410 { problem: 'invalid' | 'expired' | 'used' }. The token travels in the body, never the URL.
 */
export async function POST(request: Request) {
  try {
    const body = await request.json().catch(() => null);
    const found = await findInvitation(createAdminClient(), body?.token);
    if (!found.ok) return NextResponse.json({ problem: found.problem }, { status: 410 });
    const { email, role, language, expiresAt } = found.invitation;
    return NextResponse.json({ email, role, language, expiresAt });
  } catch (e) {
    console.error('[invitations] check failed', e instanceof Error ? e.message : e);
    return NextResponse.json({ problem: 'error' }, { status: 500 });
  }
}
