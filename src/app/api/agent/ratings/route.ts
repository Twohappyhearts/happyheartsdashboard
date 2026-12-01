import { NextResponse } from 'next/server';
import { ApiError, jsonError } from '@/lib/server/staff-auth';
import { requireAgentCaller } from '@/lib/server/agent/auth';
import { saveAnswerRating } from '@/lib/server/agent/store';
import { answerRatingBody } from '@/lib/answer-ratings';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/agent/ratings: change the caller's rating of one AI answer.
 *
 * Body: { messageId, thumb?: 'up' | 'down' | null, reasons?: Reason[], comment?: string,
 *         usability?: 1-5 | null, safety?: 1-3 | null }
 * Only the fields present change, and at least one must be sent. Reasons are kept only with 👎
 * (codes in src/lib/answer-ratings.ts); leaving 👎 (for 👍 or no thumb) also clears the comment
 * written with it, while a trial rating's comment stays. The trial scores (usability, safety)
 * are what app build 79 sends; they keep working as before.
 *
 * Returns { rating: { messageId, thumb, reasons, comment, usability, safety } } as saved, or
 * { rating: null } when thumb, usability and safety are all empty (the rating was deleted).
 */
export async function POST(request: Request) {
  try {
    const caller = await requireAgentCaller(request);
    const body = answerRatingBody.safeParse(await request.json().catch(() => null));
    if (!body.success) throw new ApiError(400, 'Invalid rating.');
    const rating = await saveAnswerRating(caller.admin, caller.userId, body.data);
    return NextResponse.json({ rating });
  } catch (e) {
    return jsonError(e);
  }
}
