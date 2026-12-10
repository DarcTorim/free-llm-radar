import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SYS, buildSpawn, run } from '../src/exec.js';
import { classify } from '../src/tools.js';

test('SSH к Linux-хосту: bash -c с экранированием и ключом', async () => {
  SYS.ssh = '/usr/bin/ssh';
  const [bin, args] = await buildSpawn({ host: { id: 't1', name: 'prod', host: '10.0.0.5', port: 2222, user: 'deploy', shell: 'bash', auth: 'agent' }, command: "echo 'hi' && df -h" });
  assert.equal(bin, '/usr/bin/ssh');
  assert.ok(args.includes('BatchMode=yes'));
  assert.deepEqual(args.slice(0, 2), ['-p', '2222']);
  assert.equal(args.at(-2), 'deploy@10.0.0.5');
  assert.equal(args.at(-1), `bash -c 'echo '\\''hi'\\'' && df -h'`);
});

test('SSH к Windows: PowerShell через -EncodedCommand (UTF-16LE base64)', async () => {
  SYS.ssh = '/usr/bin/ssh';
  const cmd = 'Get-Service | Where-Object Status -eq "Running"';
  const [, args] = await buildSpawn({ host: { id: 't2', name: 'win', host: 'w', user: 'admin', shell: 'powershell', auth: 'agent' }, command: cmd });
  const enc = args.at(-1).split(' ').at(-1);
  assert.match(args.at(-1), /^powershell -NoProfile -NonInteractive -EncodedCommand /);
  assert.equal(Buffer.from(enc, 'base64').toString('utf16le'), cmd);
});

test('Пароль без sshpass — понятная ошибка', async () => {
  SYS.ssh = '/usr/bin/ssh'; SYS.sshpass = null;
  await assert.rejects(buildSpawn({ host: { id: 't3', host: 'h', user: 'u', auth: 'password', password: 'x' }, command: 'ls' }), /sshpass/);
});

test('Локальный bash: вывод, код выхода, таймаут', async () => {
  const r = await run({ bin: 'bash', args: ['-c', 'echo out; echo err >&2; exit 3'] });
  assert.equal(r.code, 3); assert.match(r.output, /out/); assert.match(r.output, /err/);
  const t = await run({ bin: 'bash', args: ['-c', 'sleep 5'], timeoutSec: 1 });
  assert.equal(t.timedOut, true);
});

test('Классификация риска', () => {
  assert.equal(classify('run_command', { command: 'journalctl -u nginx --no-pager -n 50' }), 'read');
  assert.equal(classify('run_command', { command: 'sed -i s/a/b/ f' }), 'write');
  assert.equal(classify('run_command', { command: 'docker system prune -af' }), 'danger');
  assert.equal(classify('run_command', { command: 'Remove-Item C:\\temp -Recurse -Force', shell: 'powershell' }), 'danger');
  assert.equal(classify('http_request', { url: 'https://x', method: 'POST' }), 'write');
});
