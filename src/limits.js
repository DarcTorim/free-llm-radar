// Учёт лимитов провайдеров: остаток из заголовков ответов (x-ratelimit-*), OpenRouter /api/v1/key,
// собственные счётчики за день, пауза после 429, размер контекста моделей.
import { getState, save, getProvider, resolveBase, authHeaders } from './store.js';

const utcDay = () => new Date().toISOString().slice(0, 10);
const nextUtcMidnight = () => { const d = new Date(); d.setUTCHours(24, 0, 0, 0); return d.getTime(); };

// "2m59.56s", "14h12m", "7.66s", "120ms", "11726.28" (сек), 1732380000 (epoch), ISO-дата
export function parseReset(v, now = Date.now()) {
  if (v == null || v === '') return null;
  const s = String(v).trim();
  if (/^\d+(\.\d+)?$/.test(s)) {
    const n = parseFloat(s);
    if (n > 1e12) return n;              // epoch ms
    if (n > 1e9) return n * 1000;        // epoch s
    return now + n * 1000;               // секунды до сброса
  }
  const re = /(\d+(?:\.\d+)?)(ms|h|m|s|d)/g;
  let ms = 0, m, any = false;
  while ((m = re.exec(s))) { any = true; ms += parseFloat(m[1]) * { ms: 1, s: 1e3, m: 6e4, h: 36e5, d: 864e5 }[m[2]]; }
  if (any) return now + ms;
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : t;
}

// Подписи окон. Groq: requests = в день, tokens = в минуту (по их документации).
const PERIOD_HINT = { groq: { requests: 'day', tokens: 'minute' } };
const PERIOD_RU = { day: 'в день', minute: 'в минуту', hour: 'в час', month: 'в месяц' };

function bucketLabel(providerId, key) {
  const kind = /token/.test(key) ? 'токенов' : 'запросов';
  const per = key.match(/(day|minute|hour|month)/)?.[1] || PERIOD_HINT[providerId]?.[key.split('-')[0]];
  return per ? `${kind} ${PERIOD_RU[per]}` : kind;
}

export function parseRateHeaders(headers, providerId, now = Date.now()) {
  const buckets = {};
  for (const [rawK, v] of headers.entries ? headers.entries() : Object.entries(headers)) {
    const k = rawK.toLowerCase();
    const m = k.match(/^x-ratelimit-(limit|remaining|reset)(?:-(.+))?$/) || k.match(/^ratelimit-(limit|remaining|reset)$/);
    if (!m) continue;
    const key = m[2] || 'requests';
    const b = (buckets[key] ||= { key, label: bucketLabel(providerId, key) });
    if (m[1] === 'reset') b.resetAt = parseReset(v, now);
    else { const n = parseFloat(v); if (!Number.isNaN(n)) b[m[1]] = n; }
  }
  for (const k of Object.keys(buckets)) if (buckets[k].remaining == null && buckets[k].limit == null) delete buckets[k];
  return buckets;
}

function conn(providerId) { return getState().connections[providerId]; }

function rollDay(c) {
  const d = utcDay();
  if (!c.usage || c.usage.day !== d) c.usage = { day: d, requests: 0, tokensIn: 0, tokensOut: 0, errors429: 0 };
  return c.usage;
}

let emitTimer = null;
function changed() {
  save();
  clearTimeout(emitTimer);
  emitTimer = setTimeout(async () => { const { bus } = await import('./agent.js'); bus.emit('changed'); }, 800);
}

// Вызывается на каждый ответ провайдера (и успешный, и 429)
export function recordResponse(providerId, res) {
  const c = conn(providerId);
  if (!c) return;
  const u = rollDay(c);
  u.requests++;
  const buckets = parseRateHeaders(res.headers, providerId);
  if (Object.keys(buckets).length) c.limits = { ...(c.limits || {}), buckets: { ...(c.limits?.buckets || {}), ...buckets }, at: Date.now(), source: 'headers' };
  if (res.status === 429) {
    u.errors429++;
    const ra = parseReset(res.headers.get('retry-after'));
    const exhausted = Object.values(c.limits?.buckets || {}).filter((b) => b.remaining === 0 && b.resetAt).map((b) => b.resetAt);
    c.cooldownUntil = Math.max(ra || 0, ...exhausted, Date.now() + 60_000);
  } else if (res.ok && c.cooldownUntil && c.cooldownUntil < Date.now()) delete c.cooldownUntil;
  changed();
}

export function recordUsage(providerId, usage) {
  const c = conn(providerId);
  if (!c || !usage) return;
  const u = rollDay(c);
  u.tokensIn += usage.prompt_tokens || usage.input_tokens || 0;
  u.tokensOut += usage.completion_tokens || usage.output_tokens || 0;
  if (usage.prompt_tokens) c.lastPromptTokens = usage.prompt_tokens;
  changed();
}

// OpenRouter: GET /api/v1/key → free_model_daily_requests, limit_remaining
export async function refreshOpenRouter(c) {
  const p = getProvider('openrouter');
  const r = await fetch(`${resolveBase(p, c)}/key`, { headers: authHeaders(p, c), signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`OpenRouter /key: HTTP ${r.status}`);
  const d = (await r.json()).data || {};
  const buckets = { ...(c.limits?.buckets || {}) };
  const f = d.free_model_daily_requests;
  if (f) buckets['free-daily'] = { key: 'free-daily', label: 'бесплатных запросов сегодня', limit: f.limit, remaining: f.remaining, resetAt: nextUtcMidnight() };
  if (d.limit != null) buckets.credits = { key: 'credits', label: 'кредитов, $', limit: d.limit, remaining: d.limit_remaining, resetAt: null };
  c.limits = { buckets, at: Date.now(), source: 'openrouter-key', freeTier: d.is_free_tier };
  changed();
}

const orLast = { t: 0 };
export function maybeRefreshOpenRouter() {
  const c = conn('openrouter');
  if (!c?.ok || Date.now() - orLast.t < 60_000) return;
  orLast.t = Date.now();
  refreshOpenRouter(c).catch(() => {});
}

// Квота, заданная вручную (для провайдеров без заголовков, например Gemini) → оценочный остаток
export function effectiveBuckets(c) {
  const out = { ...(c.limits?.buckets || {}) };
  const now = Date.now();
  for (const b of Object.values(out)) if (b.resetAt && b.resetAt < now && b.limit != null) { b.remaining = b.limit; b.stale = true; }
  if (c.quotaDay && !Object.keys(out).some((k) => /request/.test(k) && /day|requests$/.test(k))) {
    const used = c.usage?.day === utcDay() ? c.usage.requests : 0;
    out.estimate = { key: 'estimate', label: 'запросов в день (оценка по счётчику)', limit: c.quotaDay, remaining: Math.max(0, c.quotaDay - used), resetAt: nextUtcMidnight(), estimate: true };
  }
  return out;
}

// Доля оставшегося по самому «узкому» окну запросов (0..1), null — неизвестно
export function headroom(c) {
  const bs = Object.values(effectiveBuckets(c)).filter((b) => b.limit > 0 && b.remaining != null && b.key !== 'credits');
  if (!bs.length) return null;
  return Math.min(...bs.map((b) => b.remaining / b.limit));
}

export function isExhausted(c, now = Date.now()) {
  if (c.cooldownUntil && c.cooldownUntil > now) return true;
  return Object.values(effectiveBuckets(c)).some((b) => b.remaining === 0 && b.limit > 0 && (!b.resetAt || b.resetAt > now) && !/token/.test(b.key));
}

// ---------- контекст ----------
export function contextOf(m) {
  if (!m || typeof m !== 'object') return null;
  const v = m.context_length ?? m.context_window ?? m.max_context_length ?? m.max_model_len ?? m.max_input_tokens
    ?? m.inputTokenLimit ?? m.top_provider?.context_length ?? m.limits?.max_input_tokens ?? m.max_context_window;
  return Number(v) > 0 ? Number(v) : null;
}

export function modelContext(providerId, model) {
  const st = getState();
  const c = st.connections[providerId];
  return c?.modelInfo?.[model]?.context
    || (providerId === 'openrouter' ? st.openrouterFree.find((m) => m.id === model)?.context : null)
    || null;
}

// Грубая оценка токенов: ~3.5 символа на токен для смешанного ru/en/кода
export const estimateTokens = (messages) => Math.ceil(messages.reduce((s, m) => s + (typeof m.content === 'string' ? m.content.length : JSON.stringify(m.content || m.tool_calls || '').length) + 12, 0) / 3.5);
