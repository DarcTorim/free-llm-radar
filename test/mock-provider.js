// Фейковый OpenAI-совместимый провайдер для локальной проверки: node test/mock-provider.js
// Поддерживает стриминг и вызовы инструментов (tool calls), ключ — test-key.
import http from 'node:http';
const PORT = Number(process.env.MOCK_PORT || 9911);
// MOCK_MODE: groq (заголовки лимитов, по умолчанию) | exhausted (429) | silent (без заголовков)
const MODE = process.env.MOCK_MODE || 'groq';
let left = 1000 - 163;
const rl = () => MODE === 'silent' ? {} : MODE === 'exhausted'
  ? { 'x-ratelimit-limit-requests-day': '14400', 'x-ratelimit-remaining-requests-day': '0', 'x-ratelimit-reset-requests-day': '5400', 'retry-after': '5400' }
  : { 'x-ratelimit-limit-requests': '1000', 'x-ratelimit-remaining-requests': String(--left), 'x-ratelimit-reset-requests': '7h12m30s', 'x-ratelimit-limit-tokens': '6000', 'x-ratelimit-remaining-tokens': '4180', 'x-ratelimit-reset-tokens': '21.5s' };
const sse = (res, obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

http.createServer(async (req, res) => {
  if (req.headers.authorization !== 'Bearer test-key') { res.writeHead(401, { 'Content-Type': 'application/json' }); return res.end('{"error":"bad key"}'); }
  if (req.url === '/v1/models') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ data: [{ id: 'mock-large', context_window: 131072 }, { id: 'mock-small', context_length: 8192 }, { id: 'text-embedding-3' }] })); }
  if (req.url !== '/v1/chat/completions') { res.writeHead(404); return res.end(); }
  let b = ''; for await (const c of req) b += c; const j = JSON.parse(b);
  if (MODE === 'exhausted') { res.writeHead(429, { 'Content-Type': 'application/json', ...rl() }); return res.end('{"error":{"message":"Rate limit reached for requests per day"}}'); }
  for (const [k, v] of Object.entries(rl())) res.setHeader(k, v);
  if (!j.stream) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ choices: [{ message: { content: 'pong' } }] })); }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const last = j.messages.at(-1);

  if (j.tools && last.role === 'user') {
    // шаг 1: текст + два вызова инструментов, аргументы приходят кусками
    sse(res, { choices: [{ delta: { content: 'Сначала посмотрю систему, потом запишу файл.' } }] });
    const calls = [
      { id: 'call_a1', name: 'run_command', args: JSON.stringify({ command: 'uname -s && df -h / | tail -1' }) },
      { id: 'call_b2', name: 'run_command', args: JSON.stringify({ command: 'echo radar-ok > /tmp/radar-test.txt && cat /tmp/radar-test.txt' }) },
    ];
    for (const [i, c] of calls.entries()) {
      sse(res, { choices: [{ delta: { tool_calls: [{ index: i, id: c.id, type: 'function', function: { name: c.name, arguments: '' } }] } }] });
      for (const part of c.args.match(/.{1,10}/g)) { sse(res, { choices: [{ delta: { tool_calls: [{ index: i, function: { arguments: part } }] } }] }); await sleep(5); }
    }
    sse(res, { choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
    res.write('data: [DONE]\n\n'); return res.end();
  }

  const toolResults = j.messages.filter((m) => m.role === 'tool');
  const text = toolResults.length
    ? `Готово. Получил ${toolResults.length} результата:\n\n${toolResults.map((t, i) => `${i + 1}. \`${t.content.split('\n').slice(0, 2).join(' | ')}\``).join('\n')}`
    : `Привет! Это **${j.model}**.\n\n\`\`\`js\nconsole.log("ok")\n\`\`\`\n\n- пункт один\n- пункт два`;
  sse(res, { choices: [{ delta: { reasoning: 'Думаю над ответом… ' } }] });
  for (const ch of text.match(/[\s\S]{1,6}/g)) { sse(res, { choices: [{ delta: { content: ch } }] }); await sleep(10); }
  sse(res, { choices: [], usage: { prompt_tokens: 1840, completion_tokens: 96 } });
  res.write('data: [DONE]\n\n'); res.end();
}).listen(PORT, () => console.log('mock on', PORT));
