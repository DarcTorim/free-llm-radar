// Запуск команд: локально (bash / PowerShell) и удалённо по SSH (bash / PowerShell / cmd).
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, writeFile, appendFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DATA_DIR } from './store.js';

const isWin = process.platform === 'win32';

function which(bin) {
  const r = isWin ? spawnSync('where', [bin], { encoding: 'utf8' }) : spawnSync('sh', ['-c', `command -v ${bin}`], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.split(/\r?\n/)[0].trim() : null;
}

export const SYS = {
  platform: process.platform,
  release: os.release(),
  hostname: os.hostname(),
  user: (() => { try { return os.userInfo().username; } catch { return 'unknown'; } })(),
  home: os.homedir(),
  cwd: process.env.WORKDIR || os.homedir(),
  bash: which('bash'),
  pwsh: which('pwsh') || (isWin ? which('powershell') : null),
  ssh: which('ssh'),
  sshpass: which('sshpass'),
};

export const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
export const psq = (s) => `'${String(s).replace(/'/g, "''")}'`;
const psEncoded = (cmd) => Buffer.from(cmd, 'utf16le').toString('base64');

async function keyPathFor(h) {
  if (h.auth === 'key' && h.privateKey) {
    const dir = path.join(DATA_DIR, 'ssh');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const p = path.join(dir, h.id);
    await writeFile(p, h.privateKey.trim() + '\n', { mode: 0o600 });
    return p;
  }
  if (h.auth === 'keyfile' && h.keyFile) return h.keyFile;
  return null;
}

// Возвращает [бинарник, аргументы, доп. env] для запуска команды на цели.
export async function buildSpawn({ host, shell, command }) {
  if (!host) {
    if (shell === 'powershell') {
      if (!SYS.pwsh) throw new Error('PowerShell (pwsh) не установлен на сервере приложения. Используйте bash или удалённый Windows-хост.');
      return [SYS.pwsh, ['-NoProfile', '-NonInteractive', '-Command', command], {}];
    }
    if (shell === 'cmd') {
      if (!isWin) throw new Error('cmd доступен только на Windows');
      return ['cmd.exe', ['/d', '/s', '/c', command], {}];
    }
    if (!SYS.bash) throw new Error('bash не найден на сервере приложения');
    return [SYS.bash, ['-c', command], {}];
  }
  if (!SYS.ssh) throw new Error('На сервере приложения нет ssh-клиента (установите openssh-client)');
  const sh = shell || host.shell || 'bash';
  const remote = sh === 'powershell'
    ? `powershell -NoProfile -NonInteractive -EncodedCommand ${psEncoded(command)}`
    : sh === 'cmd' ? command : `bash -c ${shq(command)}`;
  const args = [
    '-p', String(host.port || 22),
    '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=15',
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', `UserKnownHostsFile=${path.join(DATA_DIR, 'known_hosts')}`,
  ];
  const key = await keyPathFor(host);
  if (key) args.push('-i', key, '-o', 'IdentitiesOnly=yes');
  const target = `${host.user}@${host.host}`;
  if (host.auth === 'password') {
    if (!SYS.sshpass) throw new Error('Для входа по паролю нужен sshpass на сервере приложения (или используйте ключ)');
    args.push('-o', 'PreferredAuthentications=password,keyboard-interactive', '-o', 'PubkeyAuthentication=no', '-o', 'NumberOfPasswordPrompts=1');
    return [SYS.sshpass, ['-e', SYS.ssh, ...args, target, remote], { SSHPASS: host.password || '' }];
  }
  args.push('-o', 'BatchMode=yes');
  return [SYS.ssh, [...args, target, remote], {}];
}

const MAX_KEEP = 200_000;

export function run({ bin, args, env = {}, stdin, timeoutSec = 120, signal, onData }) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let out = '', truncated = false, timedOut = false, done = false;
    let child;
    try {
      child = spawn(bin, args, { env: { ...process.env, ...env }, cwd: SYS.cwd, windowsHide: true });
    } catch (e) {
      return resolve({ code: -1, output: e.message, ms: 0 });
    }
    const add = (b) => {
      const s = b.toString();
      if (out.length < MAX_KEEP) out += s; else truncated = true;
      onData?.(s);
    };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    const kill = () => { try { child.kill('SIGKILL'); } catch {} };
    const timer = setTimeout(() => { timedOut = true; kill(); }, Math.min(Math.max(timeoutSec, 1), 1800) * 1000);
    signal?.addEventListener('abort', kill, { once: true });
    child.on('error', (e) => add(`\n[ошибка запуска: ${e.message}]\n`));
    child.on('close', (code) => {
      if (done) return; done = true;
      clearTimeout(timer);
      resolve({ code: timedOut ? 124 : code ?? -1, output: out, truncated, timedOut, ms: Date.now() - t0 });
    });
    if (stdin != null) child.stdin.end(stdin); else child.stdin.end();
  });
}

export async function runOn({ host, shell, command, stdin, timeoutSec, signal, onData }) {
  const [bin, args, env] = await buildSpawn({ host, shell, command });
  return run({ bin, args, env, stdin, timeoutSec, signal, onData });
}

export function audit(entry) {
  appendFile(path.join(DATA_DIR, 'audit.log'), JSON.stringify({ t: new Date().toISOString(), ...entry }) + '\n').catch(() => {});
}
