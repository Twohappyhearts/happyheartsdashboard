#!/usr/bin/env node
/**
 * Unit tests for the rating rules shared with the app (src/lib/answer-ratings.ts):
 * POST /api/agent/ratings body validation and how a change is applied to a saved rating.
 *
 *   npm test
 *
 * Needs Node 22.18 or newer (loads the .ts file directly).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ANSWER_REASONS,
  answerRatingBody,
  applyRatingChange,
  cleanReasons,
  ratingFromRow,
} from '../src/lib/answer-ratings.ts';

const ID = '3f1c2a9e-8b7d-4c6e-9f00-1234567890ab';
const empty = { messageId: ID, thumb: null, reasons: [], comment: '', usability: null, safety: null };
const parse = (body) => answerRatingBody.safeParse(body);

test('the six reason codes', () => {
  assert.deepEqual(ANSWER_REASONS, ['incorrect', 'unhelpful', 'unclear', 'not_relevant', 'unsafe', 'other']);
});

test('body: needs messageId and at least one field', () => {
  assert.equal(parse({ messageId: ID }).success, false);
  assert.equal(parse({ thumb: 'up' }).success, false);
  assert.equal(parse({ messageId: 'not-a-uuid', thumb: 'up' }).success, false);
  assert.equal(parse({ messageId: ID, thumb: 'up' }).success, true);
  assert.equal(parse({ messageId: ID, thumb: null }).success, true);
  assert.equal(parse({ messageId: ID, reasons: [] }).success, true);
  assert.equal(parse({ messageId: ID, comment: '' }).success, true);
});

test('body: thumb and reasons only take the fixed values', () => {
  assert.equal(parse({ messageId: ID, thumb: 'sideways' }).success, false);
  assert.equal(parse({ messageId: ID, thumb: 'down', reasons: ['incorrect', 'boring'] }).success, false);
  assert.equal(parse({ messageId: ID, thumb: 'down', reasons: 'incorrect' }).success, false);
  const ok = parse({ messageId: ID, thumb: 'down', reasons: ['other', 'unsafe', 'other'] });
  assert.equal(ok.success, true);
});

test('body: comment is trimmed and at most 500 characters', () => {
  const r = parse({ messageId: ID, comment: '  too vague  ' });
  assert.equal(r.success, true);
  assert.equal(r.data.comment, 'too vague');
  assert.equal(parse({ messageId: ID, comment: 'x'.repeat(500) }).success, true);
  assert.equal(parse({ messageId: ID, comment: ` ${'x'.repeat(500)} ` }).success, true);
  assert.equal(parse({ messageId: ID, comment: 'x'.repeat(501) }).success, false);
});

test('body: old trial fields still accepted (app build 79)', () => {
  assert.equal(parse({ messageId: ID, usability: 4 }).success, true);
  assert.equal(parse({ messageId: ID, safety: 3, comment: 'ok' }).success, true);
  assert.equal(parse({ messageId: ID, usability: null }).success, true);
  assert.equal(parse({ messageId: ID, usability: 6 }).success, false);
  assert.equal(parse({ messageId: ID, safety: 0 }).success, false);
  assert.equal(parse({ messageId: ID, usability: 2.5 }).success, false);
});

test('thumb up on a new rating', () => {
  assert.deepEqual(applyRatingChange(null, { messageId: ID, thumb: 'up' }), { ...empty, thumb: 'up' });
});

test('thumb down with reasons and comment; repeated reasons dropped', () => {
  const r = applyRatingChange(null, {
    messageId: ID,
    thumb: 'down',
    reasons: ['unclear', 'incorrect', 'unclear'],
    comment: ' hard to read ',
  });
  assert.deepEqual(r, { ...empty, thumb: 'down', reasons: ['unclear', 'incorrect'], comment: 'hard to read' });
});

test('reasons and comment sent after the thumb down', () => {
  const down = applyRatingChange(null, { messageId: ID, thumb: 'down' });
  const withReasons = applyRatingChange(down, { messageId: ID, reasons: ['other'] });
  const withComment = applyRatingChange(withReasons, { messageId: ID, comment: 'wrong dose' });
  assert.deepEqual(withComment, { ...empty, thumb: 'down', reasons: ['other'], comment: 'wrong dose' });
});

test('leaving thumb down for thumb up clears its reasons and comment', () => {
  const down = { ...empty, thumb: 'down', reasons: ['unsafe'], comment: 'scary' };
  assert.deepEqual(applyRatingChange(down, { messageId: ID, thumb: 'up' }), { ...empty, thumb: 'up' });
  // A comment sent in the same request is kept.
  assert.deepEqual(applyRatingChange(down, { messageId: ID, thumb: 'up', comment: 'fine now' }), {
    ...empty,
    thumb: 'up',
    comment: 'fine now',
  });
});

test('thumb up on a trial rating keeps the trial comment', () => {
  const trial = { ...empty, usability: 2, safety: 2, comment: 'too long' };
  assert.deepEqual(applyRatingChange(trial, { messageId: ID, thumb: 'up' }), { ...trial, thumb: 'up' });
  // Thumb up again, then cleared: the trial comment is still there.
  const up = applyRatingChange(trial, { messageId: ID, thumb: 'up' });
  assert.deepEqual(applyRatingChange(up, { messageId: ID, thumb: 'up' }), { ...trial, thumb: 'up' });
  assert.deepEqual(applyRatingChange(up, { messageId: ID, thumb: null }), trial);
});

test('reasons are not kept without a thumb down', () => {
  const up = { ...empty, thumb: 'up' };
  assert.deepEqual(applyRatingChange(up, { messageId: ID, reasons: ['incorrect'] }), up);
  const trial = { ...empty, usability: 3, safety: 2 };
  assert.deepEqual(applyRatingChange(trial, { messageId: ID, reasons: ['incorrect'] }), trial);
});

test('clearing the thumb deletes a thumb-only rating', () => {
  const down = { ...empty, thumb: 'down', reasons: ['unclear'], comment: 'hm' };
  assert.equal(applyRatingChange(down, { messageId: ID, thumb: null }), null);
});

test('clearing a thumb down keeps the trial scores, drops its reasons and comment', () => {
  const both = { ...empty, thumb: 'down', reasons: ['unclear'], comment: 'hm', usability: 2, safety: 3 };
  assert.deepEqual(applyRatingChange(both, { messageId: ID, thumb: null }), {
    ...empty,
    usability: 2,
    safety: 3,
  });
});

test('nothing to keep: a change with no thumb and no score gives null', () => {
  assert.equal(applyRatingChange(null, { messageId: ID, comment: 'just a comment' }), null);
  assert.equal(applyRatingChange(null, { messageId: ID, reasons: ['other'] }), null);
});

test('trial ratings (app build 79) behave as before', () => {
  const u = applyRatingChange(null, { messageId: ID, usability: 4 });
  assert.deepEqual(u, { ...empty, usability: 4 });
  const us = applyRatingChange(u, { messageId: ID, safety: 1 });
  assert.deepEqual(us, { ...empty, usability: 4, safety: 1 });
  const c = applyRatingChange(us, { messageId: ID, comment: 'unsafe advice' });
  assert.deepEqual(c, { ...empty, usability: 4, safety: 1, comment: 'unsafe advice' });
  const cleared = applyRatingChange(c, { messageId: ID, usability: null });
  assert.deepEqual(cleared, { ...empty, safety: 1, comment: 'unsafe advice' });
  assert.equal(applyRatingChange(cleared, { messageId: ID, safety: null }), null);
});

test('trial scores do not touch a thumb set by a newer build', () => {
  const down = { ...empty, thumb: 'down', reasons: ['incorrect'] };
  assert.deepEqual(applyRatingChange(down, { messageId: ID, usability: 2 }), { ...down, usability: 2 });
  // Both trial scores cleared: the thumb keeps the rating.
  const both = { ...down, usability: 2, safety: 2 };
  assert.deepEqual(applyRatingChange(both, { messageId: ID, usability: null, safety: null }), down);
});

test('database rows: unknown values are dropped', () => {
  assert.deepEqual(
    ratingFromRow({ message_id: ID, thumb: 'down', reasons: ['unsafe', 'bogus', 'unsafe'], comment: null, usability: 3, safety: null }),
    { ...empty, thumb: 'down', reasons: ['unsafe'], usability: 3 }
  );
  assert.deepEqual(ratingFromRow({ message_id: ID, thumb: 'meh', reasons: null, comment: 'x' }), { ...empty, comment: 'x' });
  assert.deepEqual(cleanReasons(['other', 1, null, 'other', 'incorrect']), ['other', 'incorrect']);
});
