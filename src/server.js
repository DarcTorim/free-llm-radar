import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { timingSafeEqual } from 'node:crypto';
import { load, save, getState, allProviders, getProvider, mask } from './store.js';
import { probe, openStream } from './llm.js';
import { runDiscovery, schedule, bus, isRunning } from './agent.js';
import { PROVIDERS } from './providers.js';
import { runAgentChat } from './agentloop.js';
import { publicHost, findHost } from './tools.js';
import { SYS, runOn, audit } from './exec.js';
import { randomUUID } from 'node:crypto';
import { settings } from './store.js';
import { requestApproval, resolveApproval } from './approvals.js';
import { startTelegram, tgStatus, notifyText } from './telegram.js';
import { startScheduler, runTask, saveTask, publicTask, parseCron, nextRun } from './scheduler.js';
import { listApps } from './coolify.js';
import { effectiveBuckets, headroom, isExhausted, refreshOpenRouter } from './limits.js';

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '0.0.0.0';
const PASSWORD = process.env.APP_PASSWORD || '';
const PUBLIC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

await load();

// ---------- helpers ----------
const json = (res, code, data) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(data)); };
async function body(req) {
  let s = '';
  for await (const ch of req) { s += ch; if (s.length > 2e6) throw new Error('Слишком большой запрос'); }
  return s ? JSON.parse(s) : {};
}
function authorized(req) {
  if (!PASSWORD) return true;
  const h = req.headers.authorization || '';
  if (!h.startsWith('Basic ')) return false;
  const pass = Buffer.from(h.slice(6), 'base64').toString().split(':').slice(1).join(':');
  const a = Buffer.from(pass), b = Buffer.from(PASSWORD);
  return a.length === b.length && timingSafeEqual(a, b);
}

// Выполнять команды можно: с паролем, с localhost, либо при явном ALLOW_EXEC=1.
function execAllowed(req) {
  if (process.env.DISABLE_EXEC === '1') return false;
  if (PASSWORD || process.env.ALLOW_EXEC === '1') return true;
  const a = req.socket.remoteAddress || '';
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

function publicState(req) {
  const st = getState();
  const providers = allProviders().map((p) => {
    const c = st.connections[p.id];
    return {
      id: p.id, name: p.name, color: p.color, tagline: p.tagline, limits: p.limits, keyUrl: p.keyUrl, keyHint: p.keyHint,
      needsAccountId: !!p.needsAccountId, custom: !!p.custom, baseUrl: p.baseUrl,
      keyless: !!p.keyless, keyOptional: !!p.keyOptional, retired: p.retired || null,
      discovered: st.discovered[p.id] || null,
      freeModelCount: p.id === 'openrouter' ? st.openrouterFree.length : undefined,
      connection: c ? {
        key: mask(c.apiKey), accountId: c.accountId, enabled: c.enabled !== false, ok: c.ok, error: c.error, pingError: c.pingError,
        models: c.models || [], defaultModel: c.defaultModel, latency: c.latency, checkedAt: c.checkedAt,
        contexts: Object.fromEntries((c.models || []).map((m) => [m, c.modelInfo?.[m]?.context || (p.id === 'openrouter' ? st.openrouterFree.find((x) => x.id === m)?.context : null) || null])),
        limits: Object.values(effectiveBuckets(c)), limitsAt: c.limits?.at, limitsSource: c.limits?.source,
        usage: c.usage?.day === new Date().toISOString().slice(0, 10) ? c.usage : null,
        headroom: headroom(c), exhausted: isExhausted(c), cooldownUntil: c.cooldownUntil > Date.now() ? c.cooldownUntil : null, quotaDay: c.quotaDay || null,
      } : null,
    };
  });
  return {
    providers,
    candidates: st.candidates.filter((c) => c.status !== 'dismissed' && c.status !== 'added'),
    leads: st.leads, openrouterFree: st.openrouterFree,
    lastScan: st.lastScan, scanning: isRunning(), log: st.log.slice(-150),
    scanStats: st.scanStats, catalogs: Object.fromEntries(Object.entries(st.discovered).filter(([, d]) => d.catalog).map(([id, d]) => [id, { models: d.models, contexts: d.contexts, name: d.catalogName, credits: d.credits }])),
    auth: !!PASSWORD,
    hosts: st.hosts.map(publicHost),
    sys: { hostname: SYS.hostname, platform: SYS.platform, release: SYS.release, user: SYS.user, cwd: SYS.cwd, bash: !!SYS.bash, pwsh: !!SYS.pwsh, ssh: !!SYS.ssh, sshpass: !!SYS.sshpass },
    execAllowed: execAllowed(req),
    tasks: st.tasks.map(publicTask),
    integrations: (() => {
      const c = settings();
      return {
        telegram: { hasToken: !!c.telegram.token, chatId: c.telegram.chatId, apiBase: c.telegram.apiBase, seen: st.settings?.telegramSeen || null, error: tgStatus.error, lastOk: tgStatus.lastOk },
        coolify: { url: c.coolify.url, hasToken: !!c.coolify.token },
      };
    })(),
  };
}

async function checkConnection(id) {
  const st = getState(), p = getProvider(id), c = st.connections[id];
  try {
    const r = await probe(p, c);
    Object.assign(c, { ok: true, error: null, ...r, checkedAt: Date.now() });
  } catch (e) {
    const why = e.cause?.code || e.cause?.message;
    Object.assign(c, { ok: false, error: (why ? `${e.message} (${why})` : e.message).slice(0, 300), checkedAt: Date.now() });
  }
  save();
  bus.emit('changed');
  return c;
}

// ---------- routes ----------
const routes = {
  'GET /api/state': (req, res) => json(res, 200, publicState(req)),

  'POST /api/scan': (req, res) => { const started = !isRunning(); runDiscovery(); json(res, 202, { started }); },

  'GET /api/events': (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    const send = (ev, data) => res.write(`event: ${ev}\ndata: ${JSON.stringify(data ?? {})}\n\n`);
    const onLog = (e) => send('log', e), onStatus = (s) => send('status', s), onChanged = () => send('changed');
    bus.on('log', onLog); bus.on('status', onStatus); bus.on('changed', onChanged);
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
    req.on('close', () => { clearInterval(ping); bus.off('log', onLog); bus.off('status', onStatus); bus.off('changed', onChanged); });
  },

  'POST /api/connect': async (req, res) => {
    const { providerId, apiKey, accountId } = await body(req);
    const p = getProvider(providerId);
    if (!p) return json(res, 404, { error: 'Неизвестный провайдер' });
    const st = getState();
    const prev = st.connections[providerId] || {};
    st.connections[providerId] = { ...prev, apiKey: apiKey?.trim() || prev.apiKey, accountId: accountId?.trim() || prev.accountId, enabled: true };
    if (!st.connections[providerId].apiKey && !p.keyless && !p.keyOptional) return json(res, 400, { error: 'Нужен API-ключ' });
    if (p.retired) return json(res, 400, { error: `${p.name} закрыт ${p.retired} — подключение невозможно` });
    if (p.needsAccountId && !st.connections[providerId].accountId) return json(res, 400, { error: 'Нужен Account ID' });
    const c = await checkConnection(providerId);
    json(res, 200, { ok: c.ok, error: c.error, models: c.models?.length || 0, latency: c.latency });
  },

  'POST /api/check': async (req, res) => {
    const { providerId } = await body(req);
    if (!getState().connections[providerId]) return json(res, 404, { error: 'Не подключён' });
    const c = await checkConnection(providerId);
    json(res, 200, { ok: c.ok, error: c.error });
  },

  'POST /api/disconnect': async (req, res) => {
    const { providerId } = await body(req);
    delete getState().connections[providerId];
    save(); bus.emit('changed'); json(res, 200, { ok: true });
  },

  'POST /api/toggle': async (req, res) => {
    const { providerId, enabled } = await body(req);
    const c = getState().connections[providerId];
    if (!c) return json(res, 404, { error: 'Не подключён' });
    c.enabled = !!enabled; save(); bus.emit('changed'); json(res, 200, { ok: true });
  },

  'POST /api/quota': async (req, res) => {
    const { providerId, quotaDay } = await body(req);
    const c = getState().connections[providerId];
    if (!c) return json(res, 404, { error: 'Не подключён' });
    c.quotaDay = Number(quotaDay) > 0 ? Number(quotaDay) : null;
    save(); bus.emit('changed'); json(res, 200, { ok: true });
  },
  'POST /api/limits/refresh': async (req, res) => {
    const { providerId } = await body(req);
    const c = getState().connections[providerId];
    if (!c) return json(res, 404, { error: 'Не подключён' });
    try {
      if (providerId === 'openrouter') await refreshOpenRouter(c);
      else await checkConnection(providerId); // список моделей + короткий пинг — его ответ несёт свежие лимиты
      json(res, 200, { ok: true });
    } catch (e) { json(res, 400, { error: e.message }); }
  },
  'POST /api/default-model': async (req, res) => {
    const { providerId, model } = await body(req);
    const c = getState().connections[providerId];
    if (!c) return json(res, 404, { error: 'Не подключён' });
    c.defaultModel = model; save(); json(res, 200, { ok: true });
  },

  // Добавить провайдера из находки агента или вручную
  'POST /api/custom': async (req, res) => {
    const { name, baseUrl, keyUrl, candidateId, tagline } = await body(req);
    if (!name || !/^https?:\/\//.test(baseUrl || '')) return json(res, 400, { error: 'Нужны название и base URL (https://…)' });
    const st = getState();
    const id = 'x-' + name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30);
    if (PROVIDERS.some((p) => p.id === id) || st.custom.some((p) => p.id === id)) return json(res, 409, { error: 'Такой провайдер уже есть' });
    const cand = st.candidates.find((c) => c.id === candidateId);
    st.custom.push({
      id, name, custom: true, color: '#c8f169', aliases: [name],
      baseUrl: baseUrl.replace(/\/chat\/completions\/?$/, '').replace(/\/+$/, ''),
      keyUrl: keyUrl || cand?.ai?.key_url || cand?.url || '',
      tagline: tagline || cand?.ai?.verdict_ru || 'Добавлен из находок агента',
      limits: cand?.ai?.free_tier_ru || (cand?.trial ? 'Пробные кредиты' : 'Бесплатный доступ (по данным открытых списков)'),
    });
    if (cand) cand.status = 'added';
    save(); bus.emit('changed'); json(res, 200, { id });
  },

  'POST /api/custom/delete': async (req, res) => {
    const { providerId } = await body(req);
    const st = getState();
    st.custom = st.custom.filter((p) => p.id !== providerId);
    delete st.connections[providerId];
    save(); bus.emit('changed'); json(res, 200, { ok: true });
  },

  'POST /api/candidates/dismiss': async (req, res) => {
    const { id } = await body(req);
    const c = getState().candidates.find((x) => x.id === id);
    if (c) c.status = 'dismissed';
    save(); json(res, 200, { ok: true });
  },

  'POST /api/chat': async (req, res) => {
    const b = await body(req);
    const ac = new AbortController();
    const mine = new Set();
    res.on('close', () => {
      if (!res.writableFinished) ac.abort();
      for (const id of mine) resolveApproval(id, { approve: false, reason: 'чат закрыт' }, 'web');
    });
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    const send = (ev, data) => { if (!res.writableEnded) res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`); };
    const waitApproval = (id, info) => { mine.add(id); return requestApproval(id, { ...info, source: 'чат' }).finally(() => mine.delete(id)); };
    const t0 = Date.now();
    const ping = setInterval(() => res.write(': ping\n\n'), 20_000);
    try {
      await runAgentChat({ body: b, send, signal: ac.signal, waitApproval, execAllowed: execAllowed(req) });
      send('end', { ms: Date.now() - t0 });
    } catch (e) {
      if (!ac.signal.aborted) send('fail', { error: e.message });
    }
    clearInterval(ping);
    res.end();
  },

  'POST /api/approve': async (req, res) => {
    const { id, approve, command, reason } = await body(req);
    if (!resolveApproval(id, { approve: !!approve, command, reason }, 'web')) return json(res, 404, { error: 'Запрос на подтверждение уже неактуален' });
    json(res, 200, { ok: true });
  },

  // Ручной запуск команды из чата (!команда)
  'POST /api/exec': async (req, res) => {
    if (!execAllowed(req)) return json(res, 403, { error: 'Выполнение команд выключено: задайте APP_PASSWORD или откройте приложение с localhost.' });
    const { target, shell, command } = await body(req);
    const ac = new AbortController();
    res.on('close', () => { if (!res.writableFinished) ac.abort(); });
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
    const send = (ev, data) => res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
    try {
      const host = findHost(target);
      const r = await runOn({ host, shell, command, timeoutSec: 600, signal: ac.signal, onData: (chunk) => send('tool_out', { chunk }) });
      audit({ tool: 'manual', target: host?.name || 'local', shell, command, code: r.code });
      send('tool_status', { status: 'done', exit: r.code, ms: r.ms });
    } catch (e) {
      send('tool_out', { chunk: e.message }); send('tool_status', { status: 'error', exit: -1 });
    }
    res.end();
  },

  'POST /api/settings': async (req, res) => {
    const b = await body(req);
    const st = getState();
    st.settings ||= {};
    if (b.telegram) {
      const prev = st.settings.telegram || {};
      st.settings.telegram = b.telegram.clear ? {} : {
        token: b.telegram.token?.trim() || prev.token, chatId: b.telegram.chatId?.toString().trim() ?? prev.chatId,
        apiBase: b.telegram.apiBase?.trim() || prev.apiBase,
      };
    }
    if (b.coolify) {
      const prev = st.settings.coolify || {};
      st.settings.coolify = b.coolify.clear ? {} : { url: b.coolify.url?.trim() ?? prev.url, token: b.coolify.token?.trim() || prev.token };
    }
    save(); bus.emit('changed'); json(res, 200, { ok: true });
  },
  'POST /api/telegram/test': async (req, res) => {
    try { await notifyText('RADAR на связи. Сюда будут приходить отчёты задач и запросы на подтверждение команд.'); json(res, 200, { ok: true }); }
    catch (e) { json(res, 400, { error: e.message }); }
  },
  'POST /api/coolify/test': async (req, res) => {
    try { const apps = await listApps(); json(res, 200, { ok: true, apps: apps.length, names: apps.slice(0, 8).map((a) => a.name) }); }
    catch (e) { json(res, 400, { error: e.message }); }
  },

  'POST /api/tasks/save': async (req, res) => {
    try { json(res, 200, { id: saveTask(await body(req)).id }); } catch (e) { json(res, 400, { error: e.message }); }
  },
  'POST /api/tasks/delete': async (req, res) => {
    const { id } = await body(req); const st = getState();
    st.tasks = st.tasks.filter((t) => t.id !== id); save(); bus.emit('changed'); json(res, 200, { ok: true });
  },
  'POST /api/tasks/toggle': async (req, res) => {
    const { id, enabled } = await body(req); const t = getState().tasks.find((x) => x.id === id);
    if (!t) return json(res, 404, { error: 'Нет задачи' });
    t.enabled = !!enabled; save(); bus.emit('changed'); json(res, 200, { ok: true });
  },
  'POST /api/tasks/run': async (req, res) => {
    if (!execAllowed(req)) return json(res, 403, { error: 'Выполнение команд выключено' });
    const { id } = await body(req);
    runTask(id, 'manual'); json(res, 202, { started: true });
  },
  'POST /api/cron/preview': async (req, res) => {
    const { cron } = await body(req);
    try { parseCron(cron); json(res, 200, { next: nextRun(cron) }); } catch (e) { json(res, 400, { error: e.message }); }
  },

  'POST /api/hosts/save': async (req, res) => {
    const h = await body(req);
    const st = getState();
    if (!h.name?.trim() || !h.host?.trim() || !h.user?.trim()) return json(res, 400, { error: 'Нужны имя, адрес и пользователь' });
    if (!/^[\w.-]+$/.test(h.name.trim())) return json(res, 400, { error: 'Имя хоста — латиница, цифры, точка, дефис (агент обращается к хосту по имени)' });
    const prev = st.hosts.find((x) => x.id === h.id);
    if (st.hosts.some((x) => x.name.toLowerCase() === h.name.trim().toLowerCase() && x.id !== h.id)) return json(res, 409, { error: 'Хост с таким именем уже есть' });
    const rec = {
      id: prev?.id || randomUUID().slice(0, 8),
      name: h.name.trim(), host: h.host.trim(), port: Number(h.port) || 22, user: h.user.trim(),
      shell: ['bash', 'powershell', 'cmd'].includes(h.shell) ? h.shell : 'bash',
      auth: ['key', 'keyfile', 'password', 'agent'].includes(h.auth) ? h.auth : 'agent',
      privateKey: h.privateKey?.trim() || (h.auth === 'key' ? prev?.privateKey : undefined),
      keyFile: h.keyFile?.trim() || undefined,
      password: h.password || (h.auth === 'password' ? prev?.password : undefined),
      notes: h.notes?.trim() || '',
      mode: ['inherit', 'readonly', 'ask', 'auto'].includes(h.mode) ? h.mode : 'inherit',
      lastTest: prev?.lastTest,
    };
    if (rec.auth === 'key' && !rec.privateKey) return json(res, 400, { error: 'Вставьте приватный ключ' });
    if (rec.auth === 'password' && !rec.password) return json(res, 400, { error: 'Укажите пароль' });
    if (prev) Object.assign(prev, rec); else st.hosts.push(rec);
    save(); bus.emit('changed');
    json(res, 200, { id: rec.id });
  },

  'POST /api/hosts/delete': async (req, res) => {
    const { id } = await body(req);
    const st = getState();
    st.hosts = st.hosts.filter((h) => h.id !== id);
    save(); bus.emit('changed'); json(res, 200, { ok: true });
  },

  'POST /api/hosts/test': async (req, res) => {
    if (!execAllowed(req)) return json(res, 403, { error: 'Выполнение команд выключено' });
    const { id } = await body(req);
    const h = getState().hosts.find((x) => x.id === id);
    if (!h) return json(res, 404, { error: 'Нет такого хоста' });
    const cmd = h.shell === 'powershell' ? '"$env:COMPUTERNAME · PowerShell $($PSVersionTable.PSVersion) · $([Environment]::OSVersion.VersionString)"'
      : h.shell === 'cmd' ? 'ver' : 'echo "$(hostname) · $(uname -sr) · $(uptime -p 2>/dev/null || uptime)"';
    let r;
    try { r = await runOn({ host: h, command: cmd, timeoutSec: 25 }); } catch (e) { r = { code: -1, output: e.message }; }
    h.lastTest = { ok: r.code === 0, out: r.output.trim().slice(0, 300), at: Date.now() };
    save(); bus.emit('changed');
    json(res, 200, h.lastTest);
  },
};

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

http.createServer(async (req, res) => {
  try {
    if (!authorized(req)) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Free LLM Radar", charset="UTF-8"' });
      return res.end('Требуется пароль');
    }
    const url = new URL(req.url, 'http://x');
    const handler = routes[`${req.method} ${url.pathname}`];
    if (handler) return await handler(req, res, url);
    if (url.pathname.startsWith('/api/')) return json(res, 404, { error: 'Нет такого метода' });
    const file = path.join(PUBLIC, url.pathname === '/' ? 'index.html' : path.normalize(url.pathname));
    if (!file.startsWith(PUBLIC)) return json(res, 403, { error: 'forbidden' });
    try {
      const data = await readFile(file);
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
      res.end(data);
    } catch {
      res.writeHead(200, { 'Content-Type': MIME['.html'] });
      res.end(await readFile(path.join(PUBLIC, 'index.html')));
    }
  } catch (e) {
    if (!res.headersSent) json(res, 500, { error: e.message }); else res.end();
  }
}).listen(PORT, HOST, () => {
  console.log(`Free LLM Radar → http://localhost:${PORT}${PASSWORD ? ' (с паролем)' : ''}`);
  if (process.env.NO_AUTOSCAN !== '1') schedule();
  startScheduler();
  if (process.env.NO_TELEGRAM !== '1') startTelegram();
});
