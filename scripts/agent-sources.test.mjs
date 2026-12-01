#!/usr/bin/env node
/**
 * Unit tests for the "[sources: …]" marker of AI answers (src/lib/agent-sources.ts): the dashboard
 * removes it from the answer text (staff AI chat, AI Conversations review, rated answers list and
 * CSV) and shows source chips instead.
 *
 *   npm test
 *
 * Needs Node 22.18 or newer (loads the .ts file directly).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitSources } from '../src/lib/agent-sources.ts';

const ANSWER = 'Most babies sleep 14 to 17 hours a day.';

test('the usual form', () => {
  assert.deepEqual(splitSources(`${ANSWER}\n[sources: 3, 9]`), { text: ANSWER, refs: [3, 9] });
});

test('spaces inside the brackets', () => {
  assert.deepEqual(splitSources(`${ANSWER}\n[ sources: 3, 9, 10 ]`), { text: ANSWER, refs: [3, 9, 10] });
});

test('no spaces, capital letter', () => {
  assert.deepEqual(splitSources(`${ANSWER}\n[Sources:3]`), { text: ANSWER, refs: [3] });
});

test('singular "source", spaces around the colon and commas', () => {
  assert.deepEqual(splitSources(`${ANSWER}\n[source : 2 , 4]`), { text: ANSWER, refs: [2, 4] });
  assert.deepEqual(splitSources(`${ANSWER}\n[  SOURCE :4 ,5 ,6  ]`), { text: ANSWER, refs: [4, 5, 6] });
});

test('full-width colon and commas (Chinese / Japanese answers)', () => {
  assert.deepEqual(splitSources(`${ANSWER}\n[sources：3，9]`), { text: ANSWER, refs: [3, 9] });
  assert.deepEqual(splitSources(`${ANSWER}\n[ sources ： 1， 2 ]`), { text: ANSWER, refs: [1, 2] });
});

test('spaces and tabs around the marker are removed', () => {
  assert.deepEqual(splitSources(`${ANSWER}\n  \t[ sources: 3 ]  `), { text: ANSWER, refs: [3] });
});

test('marker before the closing sentence', () => {
  const text = `${ANSWER}\n[ sources: 1, 2 ]\nWant to know more about naps? Just ask.`;
  assert.deepEqual(splitSources(text), {
    text: `${ANSWER}\n\nWant to know more about naps? Just ask.`,
    refs: [1, 2],
  });
});

test('several markers: refs in order, each once', () => {
  const text = `First part. [sources: 2, 4]\nSecond part.\n[ sources: 4, 7 ]`;
  assert.deepEqual(splitSources(text), { text: 'First part.\nSecond part.', refs: [2, 4, 7] });
});

test('repeated and invalid numbers are dropped', () => {
  assert.deepEqual(splitSources(`${ANSWER}\n[sources: 2, 2, 0, , 5]`), { text: ANSWER, refs: [2, 5] });
});

test('text without a marker is unchanged', () => {
  for (const text of [ANSWER, `${ANSWER} [see note 1]`, `Step [1] then [2].`, `[sources]`, `[ resources: 3 ]`]) {
    assert.deepEqual(splitSources(text), { text, refs: [] });
  }
});
