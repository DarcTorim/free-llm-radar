// Telegram-бот: уведомления, подтверждение команд кнопками, команды /status /tasks /run и вопросы агенту.
import { getState, save, settings } from './store.js';
import { approvalEvents, resolveApproval } from './approvals.js';

export const tgStatus = { running: false, error: null, lastOk: null };
let offset = 0;
const approvalMsgs = new Map(); // approvalId -> message_id
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const escH = (s) => String(s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

const cfg = () => { const t = settings().telegram; return t.token ? t : null; };

export async function tg(method, body, timeout = 15_000) {
  const c = cfg();
  if (!c) throw new Error('Telegram не настроен');
  const r = await fetch(`${c.apiBase.replace(/\/+$/, '')}/bot${c.token}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeout),
  });
  const j = await r.json().catch(() => ({ ok: false, description: `HTTP ${r.status}` }));
  if (!j.ok) throw new Error(j.description || 'Telegram API error');
  return j.result;
}

// HTML-сообщение владельцу (текст уже экранирован вызывающим)
export async function notifyHtml(html, extra = {}) {
  const c = cfg();
  if (!c?.chatId) throw new Error('Telegram не настроен: нужен токен бота и chat id');
  const chunks = html.match(/[\s\S]{1,3900}/g) || [''];
  let last;
  for (const ch of chunks) last = await tg('sendMessage', { chat_id: c.chatId, text: ch, parse_mode: 'HTML', disable_web_page_preview: true, ...extra });
  return last;
}
export const notifyText = (text) => notifyHtml(escH(text));

// ---------- подтверждения ----------
approvalEvents.on('requested', async (id, info) => {
  const c = cfg();
  if (!c?.chatId) return;
  const risk = info.risk === 'danger' ? '🔴 ОПАСНО' : info.risk === 'write' ? '🟠 изменяет' : '🟢 чтение';
  try {
    const m = await notifyHtml(
      `🔐 <b>Агент просит подтверждение</b>${info.source ? ` · ${escH(info.source)}` : ''}\n${risk} · ${escH(info.name)} · ${escH(info.display?.where || '')}\n\n<pre>${escH((info.display?.text || '').slice(0, 3000))}</pre>`,
      { reply_markup: { inline_keyboard: [[{ text: '✅ Выполнить', callback_data: `ap:${id}:y` }, { text: '✖ Отклонить', callback_data: `ap:${id}:n` }]] } },
    );
    approvalMsgs.set(id, m.message_id);
  } catch (e) { tgStatus.error = e.message; }
});

approvalEvents.on('resolved', async (id, d, from, info) => {
  const msgId = approvalMsgs.get(id);
  if (!msgId) return;
  approvalMsgs.delete(id);
  const who = { web: 'в веб-интерфейсе', telegram: 'в Telegram', timeout: 'по таймауту' }[from] || from;
  try {
    await tg('editMessageText', {
      chat_id: cfg().chatId, message_id: msgId, parse_mode: 'HTML',
      text: `${d.approve ? '✅ Выполнено' : '✖ Отклонено'} ${who}\n${escH(info?.name || '')} · ${escH(info?.display?.where || '')}\n<pre>${escH((d.command || info?.display?.text || '').slice(0, 3000))}</pre>`,
    });
  } catch {}
});

// ---------- входящие ----------
async function handleUpdate(u) {
  const c = cfg();
  if (u.callback_query) {
    const q = u.callback_query;
    if (String(q.message?.chat?.id) !== String(c.chatId)) return tg('answerCallbackQuery', { callback_query_id: q.id, text: 'Нет доступа' });
    const m = q.data?.match(/^ap:([\w-]+):([yn])$/);
    const ok = m && resolveApproval(m[1], { approve: m[2] === 'y' }, 'telegram');
    return tg('answerCallbackQuery', { callback_query_id: q.id, text: ok ? (m[2] === 'y' ? 'Выполняю' : 'Отклонено') : 'Запрос уже неактуален' });
  }
  const msg = u.message;
  if (!msg?.text) return;
  const chatId = String(msg.chat.id);
  if (!c.chatId || chatId !== String(c.chatId)) {
    const st = getState();
    st.settings ||= {}; st.settings.telegramSeen = { id: chatId, name: msg.chat.username ? '@' + msg.chat.username : msg.chat.first_name || msg.chat.title || chatId, at: Date.now() };
    save();
    const { bus } = await import('./agent.js'); bus.emit('changed');
    if (!c.chatId) await tg('sendMessage', { chat_id: chatId, text: `Ваш chat id: ${chatId}\nОткройте RADAR → Интеграции → Telegram и нажмите «Использовать этот чат».` });
    return;
  }
  const text = msg.text.trim();
  const sched = await import('./scheduler.js');
  if (text === '/start' || text === '/help') {
    return notifyHtml('<b>RADAR на связи.</b>\n/status — сводка\n/tasks — задачи по расписанию\n/run &lt;имя задачи&gt; — запустить сейчас\nЛюбой другой текст — задание агенту (чтение выполняется сразу, изменения — с подтверждением здесь же).');
  }
  if (text === '/status') {
    const st = getState();
    const ok = Object.values(st.connections).filter((x) => x.ok && x.enabled !== false).length;
    return notifyHtml(`<b>Статус</b>\nПровайдеров подключено: ${ok}\nХостов: ${st.hosts.length}\nЗадач: ${st.tasks.length} (вкл: ${st.tasks.filter((t) => t.enabled).length})`);
  }
  if (text === '/tasks') {
    const st = getState();
    return notifyHtml(st.tasks.map((t) => `${t.enabled ? '▶' : '⏸'} <b>${escH(t.name)}</b> — <code>${escH(t.cron)}</code>\n   последний запуск: ${t.runs?.[0] ? `${new Date(t.runs[0].at).toLocaleString('ru-RU')} · ${t.runs[0].status}` : 'не было'}`).join('\n') || 'Задач нет');
  }
  const run = text.match(/^\/run\s+(.+)/);
  if (run) {
    const t = getState().tasks.find((x) => x.name.toLowerCase() === run[1].trim().toLowerCase());
    if (!t) return notifyText('Задача не найдена');
    await notifyText(`Запускаю «${t.name}»…`);
    return sched.runTask(t.id, 'telegram');
  }
  await tg('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {});
  const r = await sched.runHeadless({ prompt: text, source: 'Telegram' });
  const tools = r.tools.length ? `\n\n<i>${r.tools.map((x) => `${x.status === 'done' ? (x.exit === 0 ? '✓' : '✗') : '·'} ${escH(x.text.split('\n')[0].slice(0, 80))}`).join('\n')}</i>` : '';
  return notifyHtml(escH(r.error ? 'Ошибка: ' + r.error : r.text || '(пустой ответ)') + tools);
}

export async function startTelegram() {
  if (tgStatus.running) return;
  tgStatus.running = true;
  let lastToken = null;
  while (true) {
    const c = cfg();
    if (!c) { await sleep(5000); continue; }
    if (c.token !== lastToken) { offset = 0; lastToken = c.token; }
    try {
      const ups = await tg('getUpdates', { offset, timeout: 30, allowed_updates: ['message', 'callback_query'] }, 45_000);
      tgStatus.error = null; tgStatus.lastOk = Date.now();
      for (const u of ups) {
        offset = u.update_id + 1;
        handleUpdate(u).catch((e) => { tgStatus.error = e.message; });
      }
    } catch (e) {
      tgStatus.error = e.message;
      await sleep(e.message.includes('Conflict') ? 15_000 : 5000);
    }
  }
}
