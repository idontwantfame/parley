import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitText } from '../src/adapters/summarizer/token-budget.js';

const LIMITS = { maxChars: 1000, maxTokens: 10_000 };
const line = (i) => `[00:${String(i).padStart(2, '0')}] Alex: ${'x'.repeat(35)}\n`; // 50 characters
const lines = (count) => Array.from({ length: count }, (_, i) => line(i % 60)).join('');

test('a short last part is shared evenly with the part before it', () => {
  const text = lines(41); // 20 + 20 + 1 lines
  const parts = splitText(text, LIMITS);
  assert.equal(parts.length, 3);
  assert.equal(parts.join(''), text);
  assert.ok(parts.at(-1).length >= 500, `last part has ${parts.at(-1).length} characters`);
  assert.ok(parts.every((part) => part.length <= LIMITS.maxChars && part.endsWith('\n')));
});

test('a last part of a useful size is left as it is', () => {
  assert.deepEqual(splitText(lines(30), LIMITS).map((part) => part.length), [1000, 500]);
});

test('a text without line ends is shared without cutting a character in two', () => {
  const text = '🎲'.repeat(1003);
  const parts = splitText(text, LIMITS);
  assert.equal(parts.join(''), text);
  assert.ok(parts.at(-1).length > 300, `last part has ${parts.at(-1).length} characters`);
  assert.ok(parts.every((part) => part.isWellFormed() && part.length <= LIMITS.maxChars));
});

test('sharing never makes a part larger than the token limit', () => {
  const limits = { maxChars: 1000, maxTokens: 400 };
  const text = 'a'.repeat(1000) + '漢'.repeat(300); // the end needs far more tokens per character
  const parts = splitText(text, limits);
  assert.equal(parts.join(''), text);
  assert.ok(parts.every((part) => [...part].reduce((sum, c) => sum + (c === 'a' ? 0.4 : 1), 0) <= limits.maxTokens));
});
