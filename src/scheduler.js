// Задачи по расписанию: агент сам запускается по cron, проверяет инфраструктуру и пишет в Telegram.
import { randomUUID } from 'node:crypto';
import { getState, save, settings } from './store.js';
import { runAgentChat } from './agentloop.js';
import { requestApproval } from './approvals.js';
import { bus } from './agent.js';

// ---------- cron ----------
const RANGES = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];

function parseField(f, [min, max]) {
  const set = new Set();
  for (const part of f.split(',')) {
    const m = part.match(/^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/);
    if (!m) throw new Error(`Неверное поле cron: ${part}`);
    let [a, b] = m[1] === '*' ? [min, max] : m[1].split('-').map(Number);
    if (b === undefined) b = m[2] ? max : a;
    const step = Number(m[2] || 1);
    if (a < min || b > max || a > b || step < 1) throw new Error(`Значение вне диапазона: ${part}`);
    for (let i = a; i <= b; i += step) set.add(i);
  }
  return set;
}

export function parseCron(expr) {
  const f = String(expr).trim().split(/\s+/);
  if (f.length !== 5) throw new Error('Cron — 5 полей: минута час день месяц день_недели');
  const sets = f.map((x, i) => parseField(x, RANGES[i]));
  if (sets[4].has(7)) sets[4].add(0);
  return { sets, domStar: f[2] === '*', dowStar: f[4] === '*' };
}

export function cronMatch(expr, d) {
  const { sets, domStar, dowStar } = typeof expr === 'string' ? parseCron(expr) : expr;
  const [mi, h, dom, mon, dow] = sets;
  if (!mi.has(d.getMinutes()) || !h.has(d.getHours()) || !mon.has(d.getMonth() + 1)) return false;
  const domOk = dom.has(d.getDate()), dowOk = dow.has(d.getDay());
  if (domStar && dowStar) return true;
  if (domStar) return dowOk;
  if (dowStar) return domOk;
  return domOk || dowOk;
}

export function nextRun(expr, from = new Date()) {
  const c = parseCron(expr);
  const d = new Date(from); d.setSeconds(0, 0); d.setMinutes(d.getMinutes() + 1);
  for (let i = 0; i < 60 * 24 * 366; i++) { if (cronMatch(c, d)) return d.getTime(); d.setMinutes(d.getMinutes() + 1); }
  return null;
}

// ---------- запуск агента без пользователя ----------
const UNATTENDED = `Это фоновый запуск: пользователь сейчас не в чате и не видит промежуточных шагов.
Выполни задачу целиком сам. Изменения допускаются, только если задача прямо их требует, — их может подтвердить владелец в Telegram.
Ответ начни строго с метки: [OK] — если всё в порядке, или [ALERT] — если есть проблема, требующая внимания. Дальше — краткий отчёт по пунктам (до 15 строк).`;

export async function runHeadless({ prompt, providerId = 'auto', model, approval = 'read', source = 'расписание' }) {
  const t0 = Date.now();
  let text = '', meta = null, error = null;
  const tools = [];
  const send = (ev, d) => {
    if (ev === 'delta' && d.c) text += d.c;
    else if (ev === 'meta') meta = d;
    else if (ev === 'tool') { const t = tools.find((x) => x.id === d.id); if (t) t.text = d.display?.text || ''; else tools.push({ id: d.id, name: d.name, text: d.display?.text || '', where: d.display?.where, status: 'queued' }); }
    else if (ev === 'tool_status') { const t = tools.find((x) => x.id === d.id); if (t) Object.assign(t, { status: d.status, exit: d.exit }); }
  };
  const tgReady = !!settings().telegram.chatId;
  const waitApproval = (id, info) => tgReady
    ? requestApproval(id, { ...info, source }, 30 * 60e3)
    : Promise.resolve({ approve: false, reason: 'фоновый запуск без Telegram — изменения не подтверждены' });
  try {
    await runAgentChat({
      body: { providerId, model, tools: true, approval, messages: [{ role: 'user', content: prompt }] },
      send, waitApproval, execAllowed: true, extraSystem: UNATTENDED,
    });
  } catch (e) { error = e.message; }
  text = text.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
  const status = error ? 'error' : /^\s*\[ALERT\]/i.test(text) ? 'alert' : 'ok';
  return { text, tools: tools.map(({ id, ...t }) => t), meta: meta && { provider: meta.provider, model: meta.model }, error, status, ms: Date.now() - t0 };
}

const running = new Set();

export async function runTask(id, trigger = 'cron') {
  const st = getState();
  const t = st.tasks.find((x) => x.id === id);
  if (!t || running.has(id)) return null;
  running.add(id); t.running = true; bus.emit('changed');
  const r = await runHeadless({ prompt: t.prompt, providerId: t.providerId || 'auto', model: t.model, approval: t.approval || 'read', source: `задача «${t.name}»` });
  running.delete(id); t.running = false;
  const run = { at: Date.now(), trigger, ...r };
  t.runs = [run, ...(t.runs || [])].slice(0, 20);
  save(); bus.emit('changed');
  const shouldNotify = t.notify === 'always' || (t.notify !== 'never' && r.status !== 'ok');
  if (shouldNotify && settings().telegram.chatId) {
    const { notifyHtml, escH } = await import('./telegram.js');
    const icon = { ok: '✅', alert: '⚠️', error: '❌' }[r.status];
    const body = r.error ? 'Ошибка запуска: ' + r.error : r.text.replace(/^\s*\[(OK|ALERT)\]\s*/i, '');
    notifyHtml(`${icon} <b>${escH(t.name)}</b> · ${(r.ms / 1000).toFixed(0)} с${r.meta ? ` · ${escH(r.meta.model)}` : ''}\n\n${escH(body).slice(0, 3500)}`).catch(() => {});
  }
  return run;
}

export function publicTask(t) {
  let next = null; try { next = t.enabled ? nextRun(t.cron) : null; } catch {}
  return { ...t, next };
}

export function saveTask(input) {
  const st = getState();
  if (!input.name?.trim() || !input.prompt?.trim()) throw new Error('Нужны название и задание');
  parseCron(input.cron);
  const prev = st.tasks.find((x) => x.id === input.id);
  const rec = {
    id: prev?.id || randomUUID().slice(0, 8),
    name: input.name.trim(), prompt: input.prompt.trim(), cron: input.cron.trim(),
    providerId: input.providerId || 'auto', model: input.model || null,
    approval: ['read', 'ask', 'auto'].includes(input.approval) ? input.approval : 'read',
    notify: ['always', 'problems', 'never'].includes(input.notify) ? input.notify : 'problems',
    enabled: input.enabled !== false, runs: prev?.runs || [], created: prev?.created || Date.now(),
  };
  if (prev) Object.assign(prev, rec); else st.tasks.push(rec);
  save(); bus.emit('changed');
  return rec;
}

let lastKey = '';
export function startScheduler() {
  setInterval(() => {
    const now = new Date();
    const key = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()} ${now.getHours()}:${now.getMinutes()}`;
    if (key === lastKey) return;
    lastKey = key;
    for (const t of getState().tasks) {
      if (!t.enabled) continue;
      try { if (cronMatch(t.cron, now)) runTask(t.id, 'cron'); } catch {}
    }
  }, 15_000).unref();
}
