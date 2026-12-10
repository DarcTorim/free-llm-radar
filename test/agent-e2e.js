// Сквозная проверка цикла агента: запускать при работающих сервере (8787) и моке (9911).
const B = 'http://localhost:8787';
const post = (p, b) => fetch(B + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) });
const r = await post('/api/chat', { providerId: 'auto', tools: true, approval: 'read', messages: [{ role: 'user', content: 'проверь сервер' }] });
const dec = new TextDecoder(); let buf = '';
for await (const chunk of r.body) {
  buf += dec.decode(chunk, { stream: true });
  let i;
  while ((i = buf.indexOf('\n\n')) >= 0) {
    const block = buf.slice(0, i); buf = buf.slice(i + 2);
    const ev = block.match(/^event: (.+)$/m)?.[1]; const data = block.match(/^data: (.+)$/m)?.[1];
    if (!ev) continue;
    const j = JSON.parse(data);
    if (ev === 'delta') continue;
    console.log(ev.padEnd(12), JSON.stringify(ev === 'transcript' ? j.messages.map((m) => m.role + (m.tool_calls ? '+calls' : '')) : j).slice(0, 160));
    if (ev === 'tool' && j.needsApproval) { console.log('  → подтверждаю с правкой'); await post('/api/approve', { id: j.id, approve: true, command: 'echo radar-edited > /tmp/radar-test.txt && cat /tmp/radar-test.txt' }); }
  }
}
