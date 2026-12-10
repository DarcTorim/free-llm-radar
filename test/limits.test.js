import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseReset, parseRateHeaders, contextOf } from '../src/limits.js';

const now = 1_000_000_000_000;
test('сброс: форматы Groq, секунды Cerebras, epoch', () => {
  assert.equal(parseReset('2m59.56s', now), now + 179_560);
  assert.equal(parseReset('14h12m', now), now + 51_120_000);
  assert.equal(parseReset('120ms', now), now + 120);
  assert.equal(parseReset('11726.5', now), now + 11_726_500);
  assert.equal(parseReset('1732380000', now), 1_732_380_000_000);
});
test('заголовки Groq: запросы — в день, токены — в минуту', () => {
  const b = parseRateHeaders(new Map(Object.entries({ 'x-ratelimit-limit-requests': '14400', 'x-ratelimit-remaining-requests': '14370', 'x-ratelimit-limit-tokens': '18000', 'x-ratelimit-remaining-tokens': '17997' })), 'groq', now);
  assert.equal(b.requests.label, 'запросов в день'); assert.equal(b.requests.remaining, 14370);
  assert.equal(b.tokens.label, 'токенов в минуту');
});
test('заголовки Cerebras: период в имени', () => {
  const b = parseRateHeaders(new Map(Object.entries({ 'x-ratelimit-limit-requests-day': '14400', 'x-ratelimit-remaining-requests-day': '13693', 'x-ratelimit-reset-requests-day': '100' })), 'cerebras', now);
  assert.equal(b['requests-day'].label, 'запросов в день'); assert.equal(b['requests-day'].resetAt, now + 100_000);
});
test('контекст из разных полей /models', () => {
  assert.equal(contextOf({ context_window: 131072 }), 131072);
  assert.equal(contextOf({ context_length: 8192 }), 8192);
  assert.equal(contextOf({ max_context_length: 32000 }), 32000);
  assert.equal(contextOf({ id: 'x' }), null);
});
