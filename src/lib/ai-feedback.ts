import { isAnswerReason, type AnswerReason, type Thumb } from './answer-ratings';

/**
 * AI Feedback (Analytics › AI Feedback and its list of rated answers): types shared by the server
 * (src/lib/server/agent/feedback.ts) and the dashboard, and the dashboard's fetch helpers.
 * Patients give each answer 👍 or 👎; with 👎 they may pick reasons (src/lib/answer-ratings.ts)
 * and write a comment. 👎 raises an alert (Alerts page only, no email).
 * Trial ratings (nursing-student trial, app builds before 👍/👎): usability 1–5 (5 best) and
 * safety 1–3 (3 safe, 2 concern, 1 unsafe). Combined score = usability + safety (2–8): 2–3 Very
 * Low, 4 Low, 5 Moderate, 6–7 High, 8 Very High. Very Low and Low also raise an alert.
 */

export const FEEDBACK_RANGES = ['7d', '30d', '90d', 'all'] as const;
export type FeedbackRange = (typeof FEEDBACK_RANGES)[number];

export const FEEDBACK_BUCKETS = ['day', 'week', 'month'] as const;
export type FeedbackBucket = (typeof FEEDBACK_BUCKETS)[number];

export type FeedbackDimension = 'source' | 'model' | 'language';

export const RATING_LEVELS = ['very_low', 'low', 'moderate', 'high', 'very_high'] as const;
export type RatingLevel = (typeof RATING_LEVELS)[number];
/** A level, or 'alert' = Very Low + Low (the answers that raise an alert). */
export type RatingLevelFilter = RatingLevel | 'alert';
export const isRatingLevelFilter = (v: unknown): v is RatingLevelFilter =>
  v === 'alert' || RATING_LEVELS.includes(v as RatingLevel);

/** Combined score ranges, per level. */
export const LEVEL_RANGES: Record<RatingLevel, string> = {
  very_low: '2–3',
  low: '4',
  moderate: '5',
  high: '6–7',
  very_high: '8',
};

export function ratingLevel(usability: number | null, safety: number | null): RatingLevel | null {
  if (usability == null || safety == null) return null;
  const s = usability + safety;
  return s <= 3 ? 'very_low' : s === 4 ? 'low' : s === 5 ? 'moderate' : s <= 7 ? 'high' : 'very_high';
}

/** List filter for 👍 / 👎: 'none' = no thumb (trial scores only). */
export const THUMB_FILTERS = ['up', 'down', 'none'] as const;
export type ThumbFilter = (typeof THUMB_FILTERS)[number];
export const isThumbFilter = (v: unknown): v is ThumbFilter => THUMB_FILTERS.includes(v as ThumbFilter);

export interface FeedbackFilters {
  range: FeedbackRange;
  /** Patient's app language code, 'unknown' when not set; null = all. */
  language: string | null;
  /** Model id as stored on the answer, 'unknown' when missing; null = all. */
  model: string | null;
}

export interface RatedAnswerFilters extends FeedbackFilters {
  usability: number | null;
  safety: number | null;
  level: RatingLevelFilter | null;
  thumb: ThumbFilter | null;
  reason: AnswerReason | null;
  withComment: boolean;
  search: string;
}

/** Numbers for one group of answers (everything, one day/week/month, one model…). */
export interface FeedbackAggregate {
  answers: number;
  rated: number;
  /** Patients who got an answer. */
  patients: number;
  /** Patients who rated at least one answer. */
  raters: number;
  /** Ratings of the patient who rated the most. */
  topRater: number;
  nUsability: number;
  nSafety: number;
  comments: number;
  /** Per patient when counting by patient. */
  avgUsability: number | null;
  /** Share of usability ratings 4–5. */
  top2Share: number | null;
  avgSafety: number | null;
  /** Scores 1..5. */
  usabilityCount: number[];
  usabilityShare: (number | null)[];
  /** Unsafe, Concern, Safe (scores 1..3). */
  safetyCount: number[];
  safetyShare: (number | null)[];
  /** Answers with both scores (the combined score needs both). */
  nCombined: number;
  /** Very Low, Low, Moderate, High, Very High. */
  combinedCount: number[];
  combinedShare: (number | null)[];
  /** Answers with 👍 or 👎. */
  nThumbs: number;
  thumbsUp: number;
  thumbsDown: number;
  /** Patients who gave at least one 👍 or 👎. */
  thumbRaters: number;
  /** 👍 / (👍 + 👎); per patient when counting by patient. */
  upShare: number | null;
  /** 👎 answers per reason, in ANSWER_REASONS order (several reasons per answer). */
  reasonCount: number[];
  /** Share of 👎 answers with each reason (adds up to more than 100%). */
  reasonShare: (number | null)[];
  /** Answers with a trial score (usability or safety). */
  nTrial: number;
}

export interface FeedbackGroup extends FeedbackAggregate {
  key: string;
}

export interface FeedbackStats {
  overall: FeedbackAggregate;
  /** Every day/week/month of the range, oldest first; key = its first day (YYYY-MM-DD). */
  buckets: FeedbackGroup[];
  groups: Record<FeedbackDimension, FeedbackGroup[]>;
  options: { languages: string[]; models: string[] };
}

export interface RatedAnswer {
  messageId: string;
  conversationId: string;
  answeredAt: string;
  /** Display name, else @username. */
  participant: string | null;
  /** Research ID (username): what exports use instead of the name. */
  participantId: string | null;
  language: string;
  model: string;
  thumb: Thumb | null;
  reasons: AnswerReason[];
  usability: number | null;
  safety: number | null;
  comment: string | null;
  question: string;
  answer: string;
}

/** Counts for the list's filters: each group counts with every other filter but its own. */
export interface RatedAnswerFacets {
  /** Answers matching every filter. */
  matching: number;
  total: number;
  /** Answers with usability 1..5. */
  usability: number[];
  /** Answers per level (Very Low..Very High), and all of them, for the level filter. */
  levels: number[];
  levelTotal: number;
  comments: number;
  /** 👍, 👎, no thumb; and all of them. */
  thumbs: number[];
  thumbTotal: number;
  /** Answers per reason (ANSWER_REASONS order), and all of them. */
  reasons: number[];
  reasonTotal: number;
}

export class FeedbackError extends Error {}

/** Query string of the filters (only what differs from the defaults). */
export function feedbackQuery(f: Partial<RatedAnswerFilters>, extra: Record<string, string> = {}): string {
  const p = new URLSearchParams();
  if (f.range && f.range !== '30d') p.set('range', f.range);
  if (f.language) p.set('language', f.language);
  if (f.model) p.set('model', f.model);
  if (f.usability) p.set('usability', String(f.usability));
  if (f.safety) p.set('safety', String(f.safety));
  if (f.level) p.set('level', f.level);
  if (f.thumb) p.set('thumb', f.thumb);
  if (f.reason) p.set('reason', f.reason);
  if (f.withComment) p.set('comment', '1');
  if (f.search) p.set('q', f.search);
  for (const [k, v] of Object.entries(extra)) p.set(k, v);
  return p.toString();
}

/** Filters from a query string (the dashboard URL); anything unknown falls back to the default. */
export function readFeedbackQuery(p: URLSearchParams): RatedAnswerFilters {
  const range = p.get('range') as FeedbackRange;
  const score = (key: string, max: number) => {
    const n = Number(p.get(key));
    return Number.isInteger(n) && n >= 1 && n <= max ? n : null;
  };
  return {
    range: FEEDBACK_RANGES.includes(range) ? range : '30d',
    language: p.get('language') || null,
    model: p.get('model') || null,
    usability: score('usability', 5),
    safety: score('safety', 3),
    level: isRatingLevelFilter(p.get('level')) ? (p.get('level') as RatingLevelFilter) : null,
    thumb: isThumbFilter(p.get('thumb')) ? (p.get('thumb') as ThumbFilter) : null,
    reason: isAnswerReason(p.get('reason')) ? (p.get('reason') as AnswerReason) : null,
    withComment: p.get('comment') === '1',
    search: p.get('q') ?? '',
  };
}

async function get<T>(url: string): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, { credentials: 'same-origin', cache: 'no-store' });
  } catch {
    throw new FeedbackError('Could not reach the server.');
  }
  const body = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!res.ok || !body) throw new FeedbackError(body?.error ?? `Request failed (${res.status}).`);
  return body;
}

export function getFeedbackStats(filters: FeedbackFilters, by: 'answer' | 'patient', bucket: FeedbackBucket) {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return get<FeedbackStats>(`/api/admin/ai-feedback/stats?${feedbackQuery(filters, { by, bucket, tz })}`);
}

export function listRatedAnswers(filters: RatedAnswerFilters, before: string | null) {
  return get<{ answers: RatedAnswer[]; next: string | null; facets: RatedAnswerFacets }>(
    `/api/admin/ai-feedback/answers?${feedbackQuery(filters, before ? { before } : {})}`,
  );
}

/** Download the CSV of every rated answer matching the filters. */
export async function exportRatedAnswers(filters: RatedAnswerFilters): Promise<void> {
  let res: Response;
  try {
    res = await fetch(`/api/admin/ai-feedback/answers/export?${feedbackQuery(filters)}`, { credentials: 'same-origin', cache: 'no-store' });
  } catch {
    throw new FeedbackError('Could not reach the server.');
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new FeedbackError(body?.error ?? `Request failed (${res.status}).`);
  }
  const blob = await res.blob();
  const name = /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') ?? '')?.[1] ?? 'ai-rated-answers.csv';
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Answer text for a short preview: markdown marks removed. */
export const plainPreview = (text: string) =>
  text
    .replace(/\*\*|__|`/g, '')
    .replace(/^\s*(#{1,6}|[-*•]|\d+\.)\s+/gm, '')
    .replace(/\n{2,}/g, '\n')
    .trim();
