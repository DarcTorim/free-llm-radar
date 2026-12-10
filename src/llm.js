import { NON_CHAT } from './providers.js';
import { getState, allProviders, getProvider, resolveBase, authHeaders } from './store.js';
import { recordResponse, isExhausted, headroom, contextOf, modelContext, estimateTokens, refreshOpenRouter, maybeRefreshOpenRouter } from './limits.js';

const TIMEOUT = 20_000;

function pickModelsArray(json) {
  if (Array.isArray(json)) return json;
  return json?.data || json?.models || json?.result || [];
}

export function chatModelsOf(p, raw) {
  const st = getState();
  let ids = raw
    .map((m) => (typeof m === 'string' ? m : m.id || m.name))
    .filter(Boolean)
    .map((id) => (p.stripPrefix && id.startsWith(p.stripPrefix) ? id.slice(p.stripPrefix.length) : id));
  if (p.freeOnly) {
    const free = new Set(st.openrouterFree.map((m) => m.id));
    ids = ids.filter((id) => free.size ? free.has(id) : id.endsWith(':free'));
  }
  return [...new Set(ids.filter((id) => !NON_CHAT.test(id)))].sort();
}

// Размер контекста по ответу /models (поля у провайдеров разные)
export function modelInfoOf(p, raw) {
  const info = {};
  for (const m of raw) {
    if (!m || typeof m !== 'object') continue;
    let id = m.id || m.name; if (!id) continue;
    if (p.stripPrefix && id.startsWith(p.stripPrefix)) id = id.slice(p.stripPrefix.length);
    const ctx = contextOf(m);
    if (ctx) info[id] = { context: ctx };
  }
  return info;
}

export async function listModels(p, conn) {
  if (p.noModelsEndpoint) return p.defaultModels || [];
  const url = p.modelsUrl || `${resolveBase(p, conn)}/models`;
  const r = await fetch(url, { headers: authHeaders(p, conn), signal: AbortSignal.timeout(TIMEOUT) });
  if (!r.ok) {
    if (p.defaultModels && r.status !== 401 && r.status !== 403) return p.defaultModels;
    throw new Error(`HTTP ${r.status}: ${(await r.text()).slice(0, 180)}`);
  }
  const raw = pickModelsArray(await r.json());
  conn.modelInfo = modelInfoOf(p, raw);
  const models = chatModelsOf(p, raw);
  return models.length ? models : p.defaultModels || [];
}

export async function complete(p, conn, model, messages, opts = {}) {
  const r = await fetch(`${resolveBase(p, conn)}/chat/completions`, {
    method: 'POST',
    headers: authHeaders(p, conn),
    body: JSON.stringify({ model, messages, max_tokens: opts.max_tokens ?? 800, temperature: opts.temperature ?? 0.2 }),
    signal: AbortSignal.timeout(opts.timeout ?? 60_000),
  });
  recordResponse(p.id, r);
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const j = await r.json();
  return j.choices?.[0]?.message?.content ?? '';
}

// Проверка подключения: список моделей + короткий пинг для замера задержки.
export async function probe(p, conn) {
  const t0 = Date.now();
  const models = await listModels(p, conn);
  if (!models.length) throw new Error('Провайдер не вернул ни одной чат-модели');
  const pingModel = models.includes(p.pingModel) ? p.pingModel : models[0];
  let latency = Date.now() - t0, pingError = null;
  try {
    const t1 = Date.now();
    await complete(p, conn, pingModel, [{ role: 'user', content: 'ping' }], { max_tokens: 5, timeout: 30_000 });
    latency = Date.now() - t1;
  } catch (e) { pingError = e.message; }
  if (p.id === 'openrouter') await refreshOpenRouter(conn).catch(() => {});
  return { models, latency, pingError, defaultModel: conn.defaultModel && models.includes(conn.defaultModel) ? conn.defaultModel : pingModel };
}

// Подключения, через которые можно ходить, — от быстрых к медленным.
export function healthyRoutes() {
  const st = getState();
  return Object.entries(st.connections)
    .filter(([, c]) => c.enabled !== false && c.ok && c.models?.length && !isExhausted(c))
    .map(([id, c]) => ({ p: getProvider(id), c, h: headroom(c) }))
    .filter((x) => x.p)
    // почти исчерпанные (<5%) — в конец очереди, остальные — по скорости
    .sort((a, b) => ((a.h != null && a.h < 0.05) - (b.h != null && b.h < 0.05)) || (a.c.latency || 9e9) - (b.c.latency || 9e9));
}

// Открывает поток к провайдеру. Для режима auto перебирает маршруты при 429/5xx/ошибках доступа.
export async function openStream({ providerId, model, messages, temperature, max_tokens, signal, extra = {} }) {
  const need = estimateTokens(messages) + (max_tokens || 1024);
  let skipped = [];
  const routes = providerId === 'auto'
    ? healthyRoutes().map(({ p, c }) => ({ p, c, model: c.defaultModel || c.models[0] })).filter((r) => {
        const ctx = modelContext(r.p.id, r.model);
        if (ctx && need > ctx) { skipped.push(`${r.p.name} · ${r.model}: контекст ${Math.round(ctx / 1000)}k < нужно ~${Math.round(need / 1000)}k`); return false; }
        return true;
      })
    : (() => {
        const p = getProvider(providerId), c = getState().connections[providerId];
        if (!p || !c) throw new Error('Провайдер не подключён');
        return [{ p, c, model: model || c.defaultModel || c.models[0] }];
      })();
  if (!routes.length) {
    const exhausted = Object.entries(getState().connections).filter(([, c]) => c.ok && isExhausted(c)).map(([id]) => getProvider(id)?.name);
    throw new Error(skipped.length ? 'Разговор не помещается в контекст ни одной модели по умолчанию:\n' + skipped.join('\n') + '\nНачните новый чат или выберите модель с большим контекстом.'
      : exhausted.length ? `Лимиты исчерпаны у всех подключённых провайдеров (${exhausted.join(', ')}). Подключите ещё одного или дождитесь сброса.`
      : 'Нет ни одного рабочего подключения. Откройте панель агента и подключите провайдера.');
  }

  const errors = [...skipped];
  for (const r of routes) {
    try {
      const res = await fetch(`${resolveBase(r.p, r.c)}/chat/completions`, {
        method: 'POST',
        headers: authHeaders(r.p, r.c),
        body: JSON.stringify({
          model: r.model, messages, stream: true,
          ...(temperature != null && { temperature }),
          ...(max_tokens && { max_tokens }),
          ...extra,
        }),
        signal,
      });
      recordResponse(r.p.id, res);
      if (r.p.id === 'openrouter') maybeRefreshOpenRouter();
      if (res.ok) return { res, provider: r.p, model: r.model, fallbacks: errors };
      const text = (await res.text()).slice(0, 300);
      errors.push(`${r.p.name}: HTTP ${res.status} ${text}`);
      if (providerId !== 'auto') {
        const hint = extra.tools && res.status === 400 && /tool|function/i.test(text) ? '\n\nПохоже, эта модель не поддерживает вызов инструментов — выберите другую или выключите «Инструменты».' : '';
        const lim = res.status === 429 ? '\n\nЛимит провайдера исчерпан. Переключитесь на «Авто» — запрос уйдёт к провайдеру, у которого лимит ещё есть.' : '';
        throw new Error(`${r.p.name} ответил HTTP ${res.status}: ${text}${hint}${lim}`);
      }
    } catch (e) {
      if (signal?.aborted) throw e;
      if (providerId !== 'auto') throw e;
      errors.push(`${r.p.name}: ${e.message}`);
    }
  }
  throw new Error('Все маршруты недоступны:\n' + errors.join('\n'));
}

export { allProviders };
