import { z } from 'zod';

/**
 * Patients' ratings of AI answers (table agent_answer_ratings, API /api/agent/ratings).
 *
 * Every answer has 👍 / 👎 (`thumb`, decision 0008). With 👎 the patient may pick reasons (the
 * fixed codes below) and write a comment ("Other" is a reason plus the comment). The trial
 * scores (usability 1-5, safety 1-3, from the nursing-student trial) stay: app build 79 still
 * sends them, and the dashboard shows both. A rating has at least one of thumb, usability and
 * safety; one with none of them is deleted.
 *
 * Shared by the server (API, store) and the dashboard (types, labels): no server-only imports,
 * and no `@/` imports (scripts/answer-ratings.test.mjs loads this file with plain Node).
 */

export const THUMBS = ['up', 'down'] as const;
export type Thumb = (typeof THUMBS)[number];
export const isThumb = (v: unknown): v is Thumb => v === 'up' || v === 'down';

/** Why an answer got 👎, in the order the app shows them. Same codes in the database check. */
export const ANSWER_REASONS = [
  'incorrect',
  'unhelpful',
  'unclear',
  'not_relevant',
  'unsafe',
  'other',
] as const;
export type AnswerReason = (typeof ANSWER_REASONS)[number];
export const isAnswerReason = (v: unknown): v is AnswerReason =>
  ANSWER_REASONS.includes(v as AnswerReason);

export const MAX_RATING_COMMENT = 500;

export interface AnswerRating {
  messageId: string;
  /** 👍 / 👎; null when not picked (e.g. a trial rating). */
  thumb: Thumb | null;
  /** Only with 👎 (empty otherwise). */
  reasons: AnswerReason[];
  comment: string;
  /** Trial score 1-5; null when not picked. */
  usability: number | null;
  /** Trial score 1-3 (3 safe, 2 concern, 1 unsafe); null when not picked. */
  safety: number | null;
}

/** A change to one rating: only the fields present are changed (null clears). */
export interface AnswerRatingChange {
  messageId: string;
  thumb?: Thumb | null;
  reasons?: AnswerReason[];
  comment?: string;
  usability?: number | null;
  safety?: number | null;
}

/**
 * Body of POST /api/agent/ratings. At least one field besides messageId. Unknown reason codes
 * are rejected; repeated ones are dropped when the change is applied.
 */
export const answerRatingBody = z
  .object({
    messageId: z.uuid(),
    thumb: z.enum(THUMBS).nullable().optional(),
    reasons: z.array(z.enum(ANSWER_REASONS)).max(20).optional(),
    comment: z.string().trim().max(MAX_RATING_COMMENT).optional(),
    usability: z.number().int().min(1).max(5).nullable().optional(),
    safety: z.number().int().min(1).max(3).nullable().optional(),
  })
  .refine(
    (b) =>
      b.thumb !== undefined ||
      b.reasons !== undefined ||
      b.comment !== undefined ||
      b.usability !== undefined ||
      b.safety !== undefined,
    { message: 'Nothing to change.' }
  );

/** Known codes, each once, in the order given. */
export const cleanReasons = (reasons: readonly unknown[]): AnswerReason[] =>
  [...new Set(reasons.filter(isAnswerReason))] as AnswerReason[];

/**
 * The rating after `change`, or null when it has no thumb and no trial score left (the row is
 * deleted). Rules (shared with the app):
 * - only the fields present change; null clears thumb / usability / safety;
 * - reasons are kept only while the thumb is 👎 (setting 👍 or clearing the thumb drops them);
 * - leaving 👎 (to 👍 or to no thumb) also clears the comment written with it; a trial rating's
 *   comment stays when 👍 is set on it. A comment sent in the same request is kept.
 */
export function applyRatingChange(
  before: AnswerRating | null,
  change: AnswerRatingChange
): AnswerRating | null {
  const pick = <T>(value: T | undefined, old: T): T => (value !== undefined ? value : old);
  const thumb = pick(change.thumb, before?.thumb ?? null);
  const usability = pick(change.usability, before?.usability ?? null);
  const safety = pick(change.safety, before?.safety ?? null);
  if (thumb == null && usability == null && safety == null) return null;

  const leavingDown = before?.thumb === 'down' && thumb !== 'down';
  const reasons =
    thumb !== 'down'
      ? []
      : change.reasons !== undefined
        ? cleanReasons(change.reasons)
        : (before?.reasons ?? []);
  const comment =
    change.comment !== undefined
      ? change.comment.trim()
      : leavingDown
        ? ''
        : (before?.comment ?? '');
  return { messageId: change.messageId, thumb, reasons, comment, usability, safety };
}

/** A database row (agent_answer_ratings) as returned by the API. */
export function ratingFromRow(r: Record<string, unknown>): AnswerRating {
  const score = (v: unknown) => (v == null ? null : Number(v));
  return {
    messageId: String(r.message_id),
    thumb: isThumb(r.thumb) ? r.thumb : null,
    reasons: Array.isArray(r.reasons) ? cleanReasons(r.reasons) : [],
    comment: typeof r.comment === 'string' ? r.comment : '',
    usability: score(r.usability),
    safety: score(r.safety),
  };
}
