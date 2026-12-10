// Агент разведки: обходит открытые источники, находит бесплатные API нейросетей,
// проверяет эндпоинты, при наличии подключённой модели — сам разбирает находки через LLM,
// считает, сколько найдено в каждом источнике и что изменилось с прошлого раза.

import { EventEmitter } from 'node:events';
import { PROVIDERS, NON_CHAT, normalizeName } from './providers.js';
import { getState, save, allProviders } from './store.js';
import { healthyRoutes, complete } from './llm.js';
import { contextOf } from './limits.js';

export const bus = new EventEmitter();
let running = false;
export const isRunning = () => running;

const raw = (repo) => `https://raw.githubusercontent.com/${repo}/HEAD/README.md`;

// Списки провайдеров (README). Порядок = приоритет при описании находок.
export const LIST_SOURCES = [
  { id: 'cheahjs', name: 'free-llm-api-resources', repo: 'cheahjs/free-llm-api-resources', note: 'бесплатные и с пробными кредитами' },
  { id: 'mnfst', name: 'awesome-free-llm-apis (mnfst)', repo: 'mnfst/awesome-free-llm-apis', note: 'только постоянные бесплатные тарифы' },
  { id: 'freellm', name: 'awesome-freellm-apis (freellm.net)', repo: 'open-free-llm-api/awesome-freellm-apis', note: 'обновляется ежедневно' },
  { id: 'amardeep', name: 'awesome-free-llm-apis (amardeeplakshkar)', repo: 'amardeeplakshkar/awesome-free-llm-apis', note: 'без триалов и карт' },
  { id: 'cybird', name: 'FREE-LLM-API-Provider', repo: 'CYBIRD-D/FREE-LLM-API-Provider', note: 'включая китайские платформы' },
  ...(process.env.EXTRA_SOURCES || '').split(',').filter(Boolean).map((url) => ({ id: 'x-' + normalizeName(url).slice(-20), name: new URL(url).pathname.split('/').slice(1, 3).join('/') || new URL(url).hostname, url })),
].map((s) => ({ ...s, url: s.url || raw(s.repo), page: s.repo ? `https://github.com/${s.repo}` : s.url }));

// Каталоги моделей, открытые без ключа
export const CATALOG_SOURCES = [
  { id: 'llm7', name: 'LLM7.io', url: 'https://api.llm7.io/v1/models', headers: { Authorization: 'Bearer unused' }, note: 'работает без ключа' },
  { id: 'ovh', name: 'OVHcloud AI Endpoints', url: 'https://catalog.endpoints.ai.ovh.net/rest/v1/models_v2', note: 'без ключа — 2 запроса/мин' },
  { id: 'pollinations', name: 'Pollinations', url: 'https://gen.pollinations.ai/v1/models', note: 'ключ необязателен' },
  { id: 'huggingface', name: 'Hugging Face Router', url: 'https://router.huggingface.co/v1/models', credits: true, note: 'оплачиваются из ежемесячных бесплатных кредитов' },
];

function log(level, text, extra) {
  const st = getState();
  const entry = { t: Date.now(), level, text, ...extra };
  st.log.push(entry);
  if (st.log.length > 400) st.log.splice(0, st.log.length - 400);
  bus.emit('log', entry);
}

async function getText(url, opts = {}) {
  const r = await fetch(url, { signal: AbortSignal.timeout(opts.timeout ?? 20_000), headers: opts.headers });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.text();
}

const slug = (s) => normalizeName(s).slice(0, 40) || 'src' + Math.random().toString(36).slice(2, 7);
const cleanName = (s) => String(s).replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/[*_`#]/g, '').replace(/[^\p{L}\p{N}\s.()\-+&/:]/gu, '').replace(/\s+/g, ' ').trim();
const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
const root2 = (h) => h.split('.').slice(-2).join('.');

function matchKnown(name, url) {
  const n = normalizeName(name);
  const host = hostOf(url);
  return allProviders().find((p) =>
    (p.aliases || [p.name]).some((a) => normalizeName(a) === n) ||
    normalizeName(p.name) === n ||
    (host && [p.keyUrl, p.baseUrl].some((u) => { const h = hostOf(u); return h && root2(h) === root2(host) && !/github\.com|huggingface\.co/.test(host); })));
}

// URL, похожий на OpenAI-совместимый base URL
const BASE_RE = /https?:\/\/[^\s)`'"<>|]+?\/(?:v\d+(?:beta)?|openai\/v\d+|api\/v\d+|api\/paas\/v\d+|inference|compatibility\/v\d+)(?=[\s)`'"<>|/]|$)/i;
const BAD_SECTION = /^(table of contents|contents|providers?|free providers?|overview|introduction|faq|license|contributing|quick ?start|how to|usage|examples?|related|resources|links|disclaimer|notes?|changelog|legend|star history|sponsors?|acknowledg|about|why|quick reference|summary|getting started|tips|see also)/i;

// Разбор README: ### заголовки с описанием И строки таблиц с ссылками/base URL.
export function parseReadme(md) {
  const out = new Map();
  const add = (it) => {
    if (!it.name || it.name.length < 2 || it.name.length > 48 || BAD_SECTION.test(it.name)) return;
    const k = normalizeName(it.name);
    if (!k) return;
    const prev = out.get(k);
    if (prev) { prev.models.push(...it.models); prev.body ||= it.body; prev.endpoint ||= it.endpoint; prev.url ||= it.url; return; }
    out.set(k, it);
  };
  let section = '', cur = null;
  const flush = () => {
    if (!cur) return;
    cur.body = cur.body.trim();
    cur.endpoint ||= cur.body.match(BASE_RE)?.[0]?.replace(/\/+$/, '') || null;
    add(cur); cur = null;
  };
  for (const line of md.split('\n')) {
    const h2 = line.match(/^##\s+(.+)/);
    const h3 = line.match(/^###\s+(.+)/);
    if (h2) { flush(); section = cleanName(h2[1]); continue; }
    if (h3) {
      flush();
      const link = h3[1].match(/\[([^\]]+)\]\(([^)]+)\)/);
      cur = { name: cleanName(link ? link[1] : h3[1]), url: link ? link[2] : '', section, body: '', models: [] };
      continue;
    }
    // строка таблицы: | [Провайдер](url) | ... | https://api.../v1 | ...
    if (/^\s*\|/.test(line) && !/^\s*\|\s*:?-{2,}/.test(line)) {
      const cells = line.split('|').slice(1, -1).map((c) => c.trim());
      if (cells.length >= 2) {
        const first = cells[0];
        const link = first.match(/\[([^\]]+)\]\((https?:[^)]+)\)/);
        const name = cleanName(link ? link[1] : first);
        const endpoint = line.match(BASE_RE)?.[0]?.replace(/\/+$/, '') || null;
        const anyUrl = link?.[2] || line.match(/https?:\/\/[^\s)|`'"<>]+/)?.[0] || '';
        const looksHeader = /^(provider|name|провайдер|platform|service|model|модель)$/i.test(name);
        if (!looksHeader && (link || endpoint) && !/^\d/.test(name)) add({ name, url: anyUrl, section, body: '', models: [], endpoint, fromTable: true });
      }
    }
    if (!cur) continue;
    cur.body += line + '\n';
    const li = line.match(/^\s*[-*]\s+(.+)/);
    if (li) {
      const txt = li[1].replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[*_`]/g, '').trim();
      if (txt.length < 90 && !/limit|request|token|day|minute|month|require|credit|http|verif|phone|card/i.test(txt)) cur.models.push(txt);
    }
  }
  flush();
  return [...out.values()];
}

const isTrialSection = (s) => /trial|credit|пробн/i.test(s);

// ---------- сводка ----------
function diffIds(sourceId, ids) {
  const st = getState();
  const prev = st.sourceModels[sourceId];
  st.sourceModels[sourceId] = ids;
  if (!prev) return { added: [], removed: [], first: true };
  const p = new Set(prev), n = new Set(ids);
  return { added: ids.filter((x) => !p.has(x)), removed: prev.filter((x) => !n.has(x)) };
}

async function scanOpenRouter(stats) {
  log('step', 'OpenRouter: запрашиваю каталог моделей');
  const j = await (await fetch('https://openrouter.ai/api/v1/models', { signal: AbortSignal.timeout(25_000) })).json();
  const free = (j.data || [])
    .filter((m) => m.id.endsWith(':free') || (m.pricing && +m.pricing.prompt === 0 && +m.pricing.completion === 0 && +(m.pricing.request || 0) === 0))
    .map((m) => ({ id: m.id, name: m.name, context: m.context_length }));
  const st = getState();
  st.openrouterFree = free;
  const d = diffIds('openrouter', free.map((m) => m.id));
  st.discovered.openrouter = { ...(st.discovered.openrouter || {}), models: free.map((m) => m.id), seenAt: Date.now(), source: 'openrouter.ai/api/v1/models' };
  stats.push({ id: 'openrouter', name: 'OpenRouter', kind: 'models', url: 'https://openrouter.ai/models?max_price=0', note: 'модели с пометкой :free', ok: true, count: free.length, total: (j.data || []).length, ...d });
  log('ok', `OpenRouter: ${free.length} бесплатных моделей из ${(j.data || []).length}${d.added.length ? `, новых: ${d.added.length}` : ''}${d.removed.length ? `, пропало: ${d.removed.length}` : ''}`, { fresh: d.added.slice(0, 8) });
}

async function scanCatalogs(stats) {
  const st = getState();
  for (const c of CATALOG_SOURCES) {
    log('step', `${c.name}: читаю каталог моделей`);
    try {
      const r = await fetch(c.url, { headers: { Accept: 'application/json', ...(c.headers || {}) }, signal: AbortSignal.timeout(20_000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = await r.json();
      const arr = Array.isArray(j) ? j : j.data || j.models || j.items || [];
      const contexts = {};
      const ids = [...new Set(arr.map((m) => {
        const id = typeof m === 'string' ? m : m.id || m.name || m.model_id || m.model;
        if (id && typeof m === 'object') {
          const ctx = contextOf(m) || m.providers?.map(contextOf).find(Boolean);
          if (ctx) contexts[id] = ctx;
        }
        return id;
      }).filter((id) => id && !NON_CHAT.test(id)))].sort();
      const d = diffIds(c.id, ids);
      st.discovered[c.id] = { ...(st.discovered[c.id] || {}), models: ids, contexts, catalog: true, catalogName: c.name, credits: !!c.credits, seenAt: Date.now(), source: c.url };
      stats.push({ id: c.id, name: c.name, kind: c.credits ? 'credits' : 'models', url: c.url, note: c.note, ok: true, count: ids.length, ...d });
      log('ok', `${c.name}: ${ids.length} моделей${d.added.length ? `, новых: ${d.added.length}` : ''}${d.removed.length ? `, пропало: ${d.removed.length}` : ''}`);
    } catch (e) {
      stats.push({ id: c.id, name: c.name, kind: c.credits ? 'credits' : 'models', url: c.url, note: c.note, ok: false, error: e.message, count: st.sourceModels[c.id]?.length ?? null, added: [], removed: [] });
      log('warn', `${c.name}: каталог недоступен (${e.message})`);
    }
  }
}

async function scanLists(stats) {
  const st = getState();
  let newTotal = 0;
  for (const src of LIST_SOURCES) {
    log('step', `Читаю список «${src.name}»`);
    let md;
    try { md = await getText(src.url); }
    catch (e) {
      stats.push({ id: src.id, name: src.name, kind: 'providers', url: src.page, note: src.note, ok: false, error: e.message, count: null, known: 0, fresh: 0 });
      log('warn', `Список ${src.name} недоступен: ${e.message}`); continue;
    }
    const items = parseReadme(md);
    let known = 0, fresh = 0;
    for (const it of items) {
      const kp = matchKnown(it.name, it.url || it.endpoint || '');
      if (kp) {
        known++;
        const prev = st.discovered[kp.id] || {};
        const notes = it.body ? it.body.split('\n').filter((l) => /limit|request|token|day|minute|month|require|credit|rpm|rpd/i.test(l)).slice(0, 4).map((l) => l.replace(/^\s*[-*|]\s*/, '').replace(/[*_`|]/g, ' ').replace(/\s+/g, ' ').trim()).join(' · ').slice(0, 400) : '';
        st.discovered[kp.id] = {
          ...prev,
          notes: prev.notes && prev.notesFrom !== src.id && prev.notesFrom ? prev.notes : notes || prev.notes || '',
          notesFrom: notes ? src.id : prev.notesFrom,
          listedModels: [...new Set([...(prev.listedModels || []), ...it.models])].slice(0, 60),
          lists: [...new Set([...(prev.lists || []), src.id])],
          trial: prev.trial ?? isTrialSection(it.section),
          seenAt: Date.now(),
        };
        continue;
      }
      const id = 'c-' + slug(it.name);
      const ex = st.candidates.find((c) => c.id === id);
      if (ex) {
        ex.seenAt = Date.now();
        ex.lists = [...new Set([...(ex.lists || []), src.id])];
        if (!ex.snippet && it.body) ex.snippet = it.body.slice(0, 1500);
        if (!ex.endpoint && it.endpoint) { ex.endpoint = it.endpoint; ex.endpointStatus = 'из списка'; }
        continue;
      }
      st.candidates.push({
        id, name: it.name, url: it.url, section: it.section, trial: isTrialSection(it.section),
        snippet: (it.body || '').slice(0, 1500), models: it.models.slice(0, 30), lists: [src.id],
        endpoint: it.endpoint || null, endpointStatus: it.endpoint ? 'из списка' : null,
        source: src.page, foundAt: Date.now(), seenAt: Date.now(), status: 'new',
      });
      fresh++; newTotal++;
      log('find', `Новая находка: ${it.name}`, { candidate: id });
    }
    stats.push({ id: src.id, name: src.name, kind: 'providers', url: src.page, note: src.note, ok: true, count: items.length, known, fresh });
    log('info', `${src.name}: ${items.length} провайдеров, известных ${known}, новых ${fresh}`);
  }
  return newTotal;
}

async function scanGithubLeads() {
  log('step', 'GitHub: ищу свежие репозитории со списками бесплатных LLM API');
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'free-llm-radar' };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const q = encodeURIComponent('free llm api in:name,description,readme');
  const j = await (await fetch(`https://api.github.com/search/repositories?q=${q}&sort=updated&per_page=15`, { headers, signal: AbortSignal.timeout(20_000) })).json();
  const st = getState();
  const known = new Set(LIST_SOURCES.map((s) => s.repo?.toLowerCase()));
  st.leads = (j.items || []).filter((r) => !known.has(r.full_name.toLowerCase())).slice(0, 12).map((r) => ({
    name: r.full_name, url: r.html_url, raw: raw(r.full_name), stars: r.stargazers_count, description: r.description, updated: r.pushed_at,
  }));
  log('ok', `GitHub: ${st.leads.length} репозиториев-кандидатов в источники`);
}

// Пробуем угадать OpenAI-совместимый эндпоинт кандидата: 200 или 401/403 с JSON = живой API.
async function probeEndpoint(c) {
  if (c.endpoint) {
    try {
      const r = await fetch(`${c.endpoint}/models`, { signal: AbortSignal.timeout(6000) });
      const ct = r.headers.get('content-type') || '';
      if ((r.ok || r.status === 401 || r.status === 403) && ct.includes('json')) return { base: c.endpoint, status: r.status };
    } catch {}
  }
  let host;
  try { host = new URL(c.url).hostname.replace(/^(www|console|platform|cloud|dashboard|app|docs)\./, ''); } catch { return null; }
  if (/github\.com|huggingface\.co|gitee\.com/.test(host)) return null;
  const guesses = [`https://api.${host}/v1`, `https://${host}/api/v1`, `https://${host}/v1`, `https://api.${host}/openai/v1`];
  for (const base of guesses) {
    try {
      const r = await fetch(`${base}/models`, { signal: AbortSignal.timeout(6000) });
      const ct = r.headers.get('content-type') || '';
      if ((r.ok || r.status === 401 || r.status === 403) && ct.includes('json')) return { base, status: r.status };
    } catch { /* следующий вариант */ }
  }
  return null;
}

async function probeCandidates() {
  const st = getState();
  const todo = st.candidates.filter((c) => c.status !== 'dismissed' && !c.probedAt).slice(0, 20);
  if (!todo.length) return;
  log('step', `Проверяю эндпоинты у ${todo.length} находок`);
  await Promise.all(todo.map(async (c) => {
    const ep = await probeEndpoint(c);
    c.probedAt = Date.now();
    if (ep) {
      c.endpoint = ep.base; c.endpointStatus = ep.status;
      c.openNoKey = ep.status === 200;
      log('ok', `${c.name}: API отвечает ${ep.base} (HTTP ${ep.status}${ep.status === 200 ? ', без ключа' : ''})`);
    }
  }));
}

// LLM-разбор находок: агент сам вытаскивает base_url, лимиты и модели.
async function enrichWithLLM() {
  const st = getState();
  const route = healthyRoutes()[0];
  const todo = st.candidates.filter((c) => c.status !== 'dismissed' && !c.ai).slice(0, 8);
  if (!todo.length) return;
  if (!route) { log('info', 'Подключите хотя бы одну модель — агент начнёт сам разбирать находки через LLM'); return; }
  const model = route.c.defaultModel || route.c.models[0];
  log('step', `Разбираю ${todo.length} находок через ${route.p.name} · ${model}`);
  for (const c of todo) {
    const prompt = `Ты — агент, который каталогизирует бесплатные API языковых моделей. По описанию провайдера верни ТОЛЬКО JSON без пояснений:
{"base_url": "OpenAI-совместимый base URL, заканчивающийся на /v1 или похожий, либо null", "openai_compatible": true|false|null, "key_url": "страница получения ключа или null", "free_tier_ru": "1 короткое предложение на русском о бесплатных лимитах", "best_models": ["до 5 лучших моделей"], "verdict_ru": "1 короткое предложение: стоит ли подключать для чата и почему"}

Провайдер: ${c.name}
Ссылка: ${c.url}
Найденный эндпоинт: ${c.endpoint || 'неизвестно'}
Упоминается в списках: ${(c.lists || []).join(', ')}
Описание из списка:
${(c.snippet || '(только строка таблицы)').slice(0, 1200)}`;
    try {
      const txt = await complete(route.p, route.c, model, [{ role: 'user', content: prompt }], { max_tokens: 500, temperature: 0 });
      const m = txt.match(/\{[\s\S]*\}/);
      if (!m) throw new Error('модель не вернула JSON');
      c.ai = JSON.parse(m[0]);
      c.ai.by = `${route.p.name} · ${model}`;
      if (!c.endpoint && c.ai.base_url && /^https:\/\//.test(c.ai.base_url)) c.suggestedBase = c.ai.base_url.replace(/\/chat\/completions\/?$/, '').replace(/\/+$/, '');
      log('ok', `${c.name}: ${c.ai.verdict_ru || 'разобрано'}`);
    } catch (e) {
      log('warn', `${c.name}: не удалось разобрать (${e.message.slice(0, 120)})`);
      c.ai = { error: e.message.slice(0, 200) };
    }
  }
}

function summarize(stats) {
  const st = getState();
  const free = new Set();
  for (const s of stats) if (s.kind === 'models' && st.sourceModels[s.id]) for (const id of st.sourceModels[s.id]) free.add(`${s.id}:${id}`);
  const live = PROVIDERS.filter((p) => !p.retired);
  return {
    at: Date.now(),
    sources: stats,
    totals: {
      freeModels: free.size,
      creditModels: stats.filter((s) => s.kind === 'credits').reduce((a, s) => a + (s.count || 0), 0),
      providers: live.length + st.custom.length,
      keyless: live.filter((p) => p.keyless).length,
      candidates: st.candidates.filter((c) => c.status === 'new').length,
      sourcesOk: stats.filter((s) => s.ok).length,
      sourcesTotal: stats.length,
      newModels: stats.reduce((a, s) => a + (s.added?.length || 0), 0),
      goneModels: stats.reduce((a, s) => a + (s.removed?.length || 0), 0),
      newProviders: stats.reduce((a, s) => a + (s.fresh || 0), 0),
    },
  };
}

export async function runDiscovery() {
  if (running) return false;
  running = true;
  bus.emit('status', { running: true });
  log('start', 'Агент разведки запущен');
  const st = getState();
  const stats = [];
  let found = 0;
  const steps = [
    ['OpenRouter', () => scanOpenRouter(stats)],
    ['каталоги без ключа', () => scanCatalogs(stats)],
    ['списки провайдеров', async () => { found += await scanLists(stats); }],
    ['поиск на GitHub', scanGithubLeads],
    ['проверка эндпоинтов', probeCandidates],
    ['разбор через LLM', enrichWithLLM],
  ];
  for (const [name, step] of steps) {
    try { await step(); }
    catch (e) {
      log('warn', `Шаг «${name}» завершился ошибкой: ${e.message}`);
      if (name === 'OpenRouter') stats.push({ id: 'openrouter', name: 'OpenRouter', kind: 'models', ok: false, error: e.message, count: st.openrouterFree.length || null, added: [], removed: [] });
    }
    save();
  }
  st.lastScan = Date.now();
  st.scanStats = summarize(stats);
  const t = st.scanStats.totals;
  log('done', `Готово. Бесплатных моделей: ${t.freeModels} (+${t.newModels}/−${t.goneModels}), источников ответило ${t.sourcesOk} из ${t.sourcesTotal}, новых провайдеров: ${t.newProviders}.`);
  save();
  running = false;
  bus.emit('status', { running: false, found });
  return true;
}

export function schedule() {
  const hours = Number(process.env.SCAN_INTERVAL_HOURS || 12);
  const st = getState();
  if (!st.lastScan || Date.now() - st.lastScan > hours * 3600e3) setTimeout(runDiscovery, 1500);
  setInterval(runDiscovery, hours * 3600e3).unref();
}
