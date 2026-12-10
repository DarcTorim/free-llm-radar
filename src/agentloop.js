// Цикл агента: модель → вызовы инструментов → результаты → модель … до финального ответа.
import { randomUUID } from 'node:crypto';
import { openStream } from './llm.js';
import { recordUsage } from './limits.js';
import { getToolDefs, classify, describe, executeTool, agentSystemPrompt, findHost } from './tools.js';

const MAX_STEPS = Number(process.env.MAX_AGENT_STEPS || 20);

async function* readStream(res) {
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('application/json')) {
    const j = await res.json();
    const m = j.choices?.[0]?.message || {};
    yield { choices: [{ delta: { ...m, tool_calls: m.tool_calls?.map((t, i) => ({ index: i, ...t })) } }], error: j.error };
    return;
  }
  const dec = new TextDecoder();
  let buf = '';
  for await (const chunk of res.body) {
    buf += dec.decode(chunk, { stream: true });
    let m;
    while ((m = buf.match(/\r?\n\r?\n/))) {
      const block = buf.slice(0, m.index);
      buf = buf.slice(m.index + m[0].length);
      const data = block.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('');
      if (!data || data === '[DONE]') continue;
      try { yield JSON.parse(data); } catch { /* мусорная строка */ }
    }
  }
}

const shortId = () => randomUUID().replace(/-/g, '').slice(0, 9);

function mergeCalls(calls, deltas) {
  for (const tc of deltas) {
    let slot = tc.index != null ? calls[tc.index] : tc.id ? calls.find((c) => c?.id === tc.id) : null;
    if (!slot || (tc.id && slot.id && slot.id !== tc.id && tc.index == null)) {
      slot = { id: tc.id || shortId(), type: 'function', function: { name: '', arguments: '' } };
      if (tc.index != null) calls[tc.index] = slot; else calls.push(slot);
    }
    if (tc.id) slot.id = tc.id;
    const f = tc.function || {};
    if (f.name && !slot.function.name) slot.function.name = f.name;
    if (f.arguments != null) slot.function.arguments += typeof f.arguments === 'string' ? f.arguments : JSON.stringify(f.arguments);
  }
}

export async function runAgentChat({ body, send, signal, waitApproval, execAllowed, extraSystem }) {
  const { providerId = 'auto', model, temperature, max_tokens, tools: useTools = false, approval = 'read' } = body;
  let msgs = [...(body.messages || [])];
  if (useTools) {
    const sys = agentSystemPrompt() + (extraSystem ? '\n\n' + extraSystem : '');
    if (msgs[0]?.role === 'system') msgs[0] = { role: 'system', content: `${sys}\n\nДополнительно от пользователя:\n${msgs[0].content}` };
    else msgs.unshift({ role: 'system', content: sys });
  }
  const transcript = [];

  for (let step = 0; step < MAX_STEPS; step++) {
    const { res, provider, model: used, fallbacks } = await openStream({
      providerId, model, messages: msgs, temperature, max_tokens, signal,
      extra: useTools ? { tools: getToolDefs(), tool_choice: 'auto' } : {},
    });
    send('meta', { provider: provider.name, providerId: provider.id, color: provider.color, model: used, fallbacks, step });

    let text = '';
    const calls = [];
    let usage = null;
    for await (const j of readStream(res)) {
      if (j.error) throw new Error(j.error.message || JSON.stringify(j.error));
      if (j.usage || j.x_groq?.usage) usage = j.usage || j.x_groq.usage;
      const ch = j.choices?.[0];
      if (!ch) continue;
      const d = ch.delta || ch.message || {};
      if (d.content) { text += d.content; send('delta', { c: d.content }); }
      const rs = d.reasoning || d.reasoning_content;
      if (rs) send('delta', { r: rs });
      if (d.tool_calls?.length) mergeCalls(calls, d.tool_calls);
    }
    recordUsage(provider.id, usage);
    if (usage) send('usage', { prompt: usage.prompt_tokens, completion: usage.completion_tokens });
    const toolCalls = calls.filter((c) => c?.function?.name);
    const am = { role: 'assistant', content: text || null };
    if (toolCalls.length) am.tool_calls = toolCalls;
    else am.content = text;
    msgs.push(am); transcript.push(am);
    if (!toolCalls.length) break;

    for (const call of toolCalls) {
      const result = await handleCall(call, { send, signal, waitApproval, approval, execAllowed });
      const tm = { role: 'tool', tool_call_id: call.id, content: result };
      msgs.push(tm); transcript.push(tm);
    }
    if (step === MAX_STEPS - 1) send('delta', { c: '\n\n*Достигнут лимит шагов агента — напишите «продолжай», чтобы идти дальше.*' });
    if (text) send('delta', { c: '\n\n' });
  }
  send('transcript', { messages: transcript });
}

async function handleCall(call, { send, signal, waitApproval, approval, execAllowed }) {
  const id = randomUUID();
  const name = call.function.name;
  let args;
  try { args = JSON.parse(call.function.arguments || '{}'); } catch {
    send('tool', { id, name, args: {}, display: { where: '', text: call.function.arguments }, risk: 'write', needsApproval: false });
    send('tool_status', { id, status: 'error', exit: -1 });
    return 'Ошибка: аргументы вызова — некорректный JSON. Повтори вызов с правильным JSON.';
  }
  const risk = classify(name, args);
  let host = null; try { if (args.target) host = findHost(args.target); } catch {}
  let needsApproval = risk === 'danger' || approval === 'ask' || (approval === 'read' && risk !== 'read');
  if (host?.mode === 'ask') needsApproval = true;
  if (host?.mode === 'auto') needsApproval = risk === 'danger';
  if (host?.mode === 'readonly' && risk !== 'read') {
    send('tool', { id, name, args, display: describe(name, args), risk, needsApproval: false });
    send('tool_out', { id, chunk: `Хост ${host.name} помечен «только чтение» — изменения запрещены.` });
    send('tool_status', { id, status: 'denied' });
    return `Отказано: хост ${host.name} доступен только для чтения. Не пытайся менять его; опиши пользователю, что нужно сделать вручную.`;
  }
  send('tool', { id, name, args, display: describe(name, args), risk, needsApproval: needsApproval && execAllowed });

  if (!execAllowed && name !== 'list_hosts') {
    send('tool_status', { id, status: 'error', exit: -1 });
    send('tool_out', { id, chunk: 'Выполнение команд выключено: задайте APP_PASSWORD или откройте приложение с localhost.' });
    return 'Выполнение инструментов отключено администратором. Сообщи пользователю, что нужно включить его (APP_PASSWORD), и дай команды для ручного запуска.';
  }
  if (needsApproval) {
    const d = await waitApproval(id, { name, display: describe(name, args), risk });
    if (!d.approve) {
      send('tool_status', { id, status: 'denied' });
      return `Пользователь отклонил этот вызов.${d.reason ? ' Комментарий: ' + d.reason : ''} Не повторяй его без изменений: предложи другой путь или спроси, как действовать.`;
    }
    if (d.command && name === 'run_command' && d.command !== args.command) {
      args.command = d.command;
      send('tool', { id, name, args, display: describe(name, args), risk: classify(name, args), needsApproval: false, edited: true });
    }
  }
  send('tool_status', { id, status: 'running' });
  try {
    const r = await executeTool(name, args, { signal, onData: (chunk) => send('tool_out', { id, chunk }) });
    send('tool_status', { id, status: 'done', exit: r.code, ms: r.ms });
    return (args.command && args.command !== JSON.parse(call.function.arguments || '{}').command ? `[пользователь изменил команду на: ${args.command}]\n` : '') + r.text;
  } catch (e) {
    send('tool_out', { id, chunk: e.message });
    send('tool_status', { id, status: 'error', exit: -1 });
    return `Ошибка инструмента: ${e.message}`;
  }
}
