// Сквозная проверка: задача по расписанию → подтверждение в (фейковом) Telegram → отчёт; Coolify-клиент.
// Запуск: node test/integrations-e2e.js (сам поднимает моки и сервер).
import http from 'node:http';
import { spawn } from 'node:child_process';
import { rmSync } from 'node:fs';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- фейковый Telegram ----
const sent = []; const updates = []; let uid = 1, mid = 100;
http.createServer(async (req, res) => {
  let b = ''; for await (const c of req) b += c; const j = b ? JSON.parse(b) : {};
  const method = req.url.split('/').pop();
  const ok = (result) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true, result })); };
  if (method === 'getUpdates') { for (let i = 0; i < 10 && !updates.length; i++) await sleep(100); return ok(updates.splice(0)); }
  if (method === 'sendMessage') { sent.push({ ...j, message_id: ++mid }); return ok({ message_id: mid }); }
  if (method === 'editMessageText') { sent.push({ edit: true, ...j }); return ok(true); }
  ok(true);
}).listen(9921);
const push = (u) => updates.push({ update_id: uid++, ...u });

// ---- фейковый Coolify ----
http.createServer((req, res) => {
  const send = (code, o) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (req.headers.authorization !== 'Bearer cf-token') return send(401, { message: 'Unauthenticated.' });
  if (req.url === '/api/v1/applications') return send(200, [{ uuid: 'u1', name: 'revithub', status: 'running:healthy', fqdn: 'https://revit.example.ru' }, { uuid: 'u2', name: 'duty-admin', status: 'exited:unhealthy' }]);
  if (req.url === '/api/v1/applications/u2/restart') return req.method === 'POST' ? send(405, { message: 'Method not allowed' }) : send(200, { message: 'Restart request queued.' });
  send(404, { message: 'Resource not found.' });
}).listen(9931);

rmSync('/tmp/radar-int', { recursive: true, force: true });
const mock = spawn('node', ['test/mock-provider.js'], { stdio: 'ignore' });
const srv = spawn('node', ['src/server.js'], { env: { ...process.env, PORT: '8790', DATA_DIR: '/tmp/radar-int', NO_AUTOSCAN: '1', TELEGRAM_BOT_TOKEN: 't', TELEGRAM_CHAT_ID: '42', TELEGRAM_API_BASE: 'http://127.0.0.1:9921', COOLIFY_URL: 'http://127.0.0.1:9931', COOLIFY_TOKEN: 'cf-token' }, stdio: ['ignore', 'inherit', 'inherit'] });
const B = 'http://127.0.0.1:8790';
const post = async (p, b) => (await fetch(B + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) })).json();
let fails = 0; const check = (c, m) => { console.log(c ? '✓' : '✗', m); if (!c) fails++; };
try {
  await sleep(1200);
  await post('/api/custom', { name: 'Mock Local', baseUrl: 'http://127.0.0.1:9911/v1' });
  check((await post('/api/connect', { providerId: 'x-mock-local', apiKey: 'test-key' })).ok, 'провайдер подключён');

  const { id } = await post('/api/tasks/save', { name: 'Проверка', prompt: 'проверь сервер', cron: '0 9 * * *', notify: 'always', approval: 'read' });
  check(!!id, 'задача создана');
  await post('/api/tasks/run', { id });
  // ждём запрос подтверждения в Telegram
  let ask; for (let i = 0; i < 50 && !ask; i++) { await sleep(100); ask = sent.find((m) => m.reply_markup); }
  check(!!ask, 'запрос подтверждения пришёл в Telegram с кнопками');
  const cb = ask.reply_markup.inline_keyboard[0][0].callback_data;
  push({ callback_query: { id: 'q1', data: cb, message: { chat: { id: 42 }, message_id: ask.message_id } } });
  let report; for (let i = 0; i < 80 && !report; i++) { await sleep(100); report = sent.find((m) => !m.edit && !m.reply_markup && /^(✅|⚠️|❌) <b>Проверка/.test(m.text || '')); }
  check(!!report, 'отчёт задачи отправлен в Telegram');
  check(sent.some((m) => m.edit && /Выполнено в Telegram/.test(m.text)), 'сообщение с кнопками обновлено после подтверждения');
  const st = await (await fetch(B + '/api/state')).json();
  const run = st.tasks[0].runs[0];
  check(run.tools.length === 2 && run.tools.every((t) => t.status === 'done'), 'обе команды выполнены (чтение сразу, запись после подтверждения)');

  // сообщение боту от чужого чата → запоминается для «Использовать этот чат»
  push({ message: { chat: { id: 777, first_name: 'Чужой' }, text: '/start' } });
  await sleep(600);
  check((await (await fetch(B + '/api/state')).json()).integrations.telegram.seen?.id === '777', 'незнакомый чат определён, но доступа не получил');

  // свободный текст боту от владельца → агент отвечает
  const before = sent.length;
  push({ message: { chat: { id: 42 }, text: 'что с диском?' } });
  let reply; for (let i = 0; i < 80 && !reply; i++) { await sleep(100); reply = sent.slice(before).find((m) => !m.edit && !m.reply_markup && /Готово|Привет|Ошибка/.test(m.text || '')); if (!reply) { const a = sent.slice(before).find((m) => m.reply_markup); if (a && !a.done) { a.done = 1; push({ callback_query: { id: 'q2', data: a.reply_markup.inline_keyboard[0][1].callback_data, message: { chat: { id: 42 } } } }); } } }
  check(!!reply, 'агент ответил на вопрос из Telegram');

  // Coolify через тот же код, что у инструмента
  process.env.DATA_DIR = '/tmp/radar-int-2';
  const store = await import('../src/store.js'); await store.load();
  process.env.COOLIFY_URL = 'http://127.0.0.1:9931'; process.env.COOLIFY_TOKEN = 'cf-token';
  const { coolifyAction } = await import('../src/coolify.js');
  check(/duty-admin \[exited:unhealthy\]/.test(await coolifyAction({ action: 'list' })), 'Coolify: список приложений');
  check(/Restart request queued/.test(await coolifyAction({ action: 'restart', app: 'duty' })), 'Coolify: рестарт по части имени, POST→405→GET');
} catch (e) { fails++; console.log("✗ исключение:", e.stack); } finally {
  srv.kill(); mock.kill();
  console.log(fails ? `\nПровалено: ${fails}` : '\nВсё прошло');
  process.exit(fails ? 1 : 0);
}
