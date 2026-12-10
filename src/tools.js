// Инструменты, которые получает модель в агентном режиме (OpenAI function calling).
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { getState, settings } from './store.js';
import { coolifyAction } from './coolify.js';
import { netCheck } from './netcheck.js';
import { SYS, runOn, shq, psq, audit } from './exec.js';

const fn = (name, description, properties, required = []) => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, required } },
});
const TARGET = { type: 'string', description: '"local" — сервер, где запущено приложение; иначе имя сохранённого хоста (выполняется по SSH). По умолчанию local.' };

const BASE_DEFS = [
  fn('run_command',
    'Выполнить команду в оболочке и получить вывод (stdout+stderr) и код выхода. Локально или на удалённом хосте по SSH. Для Windows-хостов используй shell=powershell.',
    {
      target: TARGET,
      shell: { type: 'string', enum: ['bash', 'powershell', 'cmd'], description: 'Оболочка. По умолчанию: для local — bash, для хоста — его оболочка из настроек.' },
      command: { type: 'string', description: 'Команда целиком. Неинтерактивная: без редакторов, пейджеров и запросов ввода.' },
      timeout_sec: { type: 'integer', description: 'Таймаут в секундах, по умолчанию 120' },
    }, ['command']),
  fn('read_file', 'Прочитать текстовый файл локально или на хосте.', {
    target: TARGET, path: { type: 'string' }, max_bytes: { type: 'integer', description: 'По умолчанию 60000' },
  }, ['path']),
  fn('write_file', 'Создать или перезаписать текстовый файл локально или на хосте. Каталоги создаются автоматически.', {
    target: TARGET, path: { type: 'string' }, content: { type: 'string' },
  }, ['path', 'content']),
  fn('list_hosts', 'Список сохранённых SSH-хостов с их ОС/оболочкой и заметками пользователя.', {}),
  fn('http_request', 'HTTP-запрос с сервера приложения (проверка сайтов, API, вебхуков).', {
    method: { type: 'string', description: 'GET, POST, PUT, DELETE…' }, url: { type: 'string' },
    headers: { type: 'object', additionalProperties: { type: 'string' } }, body: { type: 'string' },
  }, ['url']),
  fn('docker', 'Docker и docker compose на сервере или хосте: контейнеры, логи, перезапуск, обновление.', {
    target: TARGET,
    action: { type: 'string', enum: ['ps', 'logs', 'stats', 'inspect', 'df', 'restart', 'start', 'stop', 'compose_ps', 'compose_logs', 'compose_pull', 'compose_up', 'compose_restart', 'compose_down'] },
    container: { type: 'string', description: 'Имя или id контейнера (для logs/inspect/restart/start/stop)' },
    project_dir: { type: 'string', description: 'Каталог с docker-compose.yml (для compose_*)' },
    service: { type: 'string', description: 'Сервис compose (необязательно)' },
    tail: { type: 'integer', description: 'Сколько строк логов, по умолчанию 200' },
    since: { type: 'string', description: 'Логи начиная с: 10m, 2h, 2026-11-23T10:00' },
    volumes: { type: 'boolean', description: 'compose_down: удалить и тома (опасно)' },
  }, ['action']),
  fn('net_check', 'Сетевые проверки с сервера: SSL-сертификаты (срок, доверие), DNS-записи, открыт ли порт. Можно сразу несколько хостов.', {
    action: { type: 'string', enum: ['ssl', 'dns', 'port'] },
    hosts: { type: 'string', description: 'Домены/IP через запятую; можно host:port' },
    port: { type: 'integer' },
  }, ['action', 'hosts']),
];
const COOLIFY_DEF = fn('coolify', 'Управление приложениями в Coolify: список, статус, логи, деплой, рестарт, история деплоев, переменные окружения.', {
  action: { type: 'string', enum: ['list', 'servers', 'info', 'logs', 'deployments', 'envs', 'deploy', 'restart', 'start', 'stop'] },
  app: { type: 'string', description: 'Имя или uuid приложения' },
  lines: { type: 'integer' }, force: { type: 'boolean', description: 'deploy без кеша' },
  show_values: { type: 'boolean', description: 'envs: показать значения (по умолчанию скрыты)' },
}, ['action']);
const NOTIFY_DEF = fn('notify', 'Отправить сообщение владельцу в Telegram (итог задачи, алерт).', { text: { type: 'string' } }, ['text']);

export function getToolDefs() {
  const st = settings();
  return [...BASE_DEFS, ...(st.coolify.url && st.coolify.token ? [COOLIFY_DEF] : []), ...(st.telegram.token && st.telegram.chatId ? [NOTIFY_DEF] : [])];
}
export const TOOL_DEFS = BASE_DEFS;

const DOCKER_READ = new Set(['ps', 'logs', 'stats', 'inspect', 'df', 'compose_ps', 'compose_logs']);
export function dockerCommand(a, host) {
  const ps = host?.shell === 'powershell';
  const q = ps ? psq : shq;
  const and = ps ? '; ' : ' && ';
  const need = (v, what) => { if (!v) throw new Error(`docker ${a.action}: укажите ${what}`); return q(v); };
  const dir = a.project_dir ? `cd ${q(a.project_dir)}${and}` : '';
  const svc = a.service ? ' ' + q(a.service) : '';
  const tail = Math.min(Number(a.tail) || 200, 5000);
  switch (a.action) {
    case 'ps': return 'docker ps -a --format "table {{.Names}}\\t{{.Image}}\\t{{.Status}}\\t{{.Ports}}"';
    case 'stats': return 'docker stats --no-stream --format "table {{.Name}}\\t{{.CPUPerc}}\\t{{.MemUsage}}\\t{{.NetIO}}"';
    case 'df': return 'docker system df';
    case 'logs': return `docker logs --tail ${tail}${a.since ? ' --since ' + q(a.since) : ''} --timestamps ${need(a.container, 'container')} 2>&1`;
    case 'inspect': return `docker inspect ${need(a.container, 'container')}`;
    case 'restart': case 'start': case 'stop': return `docker ${a.action} ${need(a.container, 'container')}`;
    case 'compose_ps': return `${dir}docker compose ps`;
    case 'compose_logs': return `${dir}docker compose logs --tail ${tail}${a.since ? ' --since ' + q(a.since) : ''}${svc} 2>&1`;
    case 'compose_pull': return `${dir}docker compose pull${svc}`;
    case 'compose_up': return `${dir}docker compose up -d${svc}`;
    case 'compose_restart': return `${dir}docker compose restart${svc}`;
    case 'compose_down': return `${dir}docker compose down${a.volumes ? ' -v' : ''}`;
    default: throw new Error(`Неизвестное действие docker: ${a.action}`);
  }
}

// ---------- оценка риска ----------
const DANGER = /(\brm\s+(-\w*\s+)*-\w*[rR]\w*\s+(-\w+\s+)*\/(\s|$|\*)|\brm\s+-\w*(rf|fr)\w*\b|\bmkfs|\bdd\s+if=|\b(shutdown|reboot|poweroff|halt)\b|\binit\s+[06]\b|:\(\)\s*\{|>\s*\/dev\/(sd|nvme|vd)|\bwipefs|\bfdisk|\bparted|chmod\s+-R\s+777\s+\/\s|\buserdel|\bpasswd\b|iptables\s+-F|systemctl\s+(stop|disable|mask)\s+(ssh|sshd|networking|network)|Remove-Item\b[^|;]*-Recurse|Format-Volume|Clear-Disk|Stop-Computer|Restart-Computer|\bdiskpart|\bformat\s+[a-z]:|drop\s+(database|table)|truncate\s+table|docker\s+(system\s+prune|volume\s+rm|rm\s+-f)|kubectl\s+delete)/i;

const SAFE_BASH = new Set(['ls', 'll', 'cat', 'head', 'tail', 'grep', 'egrep', 'rg', 'find', 'df', 'du', 'free', 'uptime', 'whoami', 'id', 'hostname', 'hostnamectl', 'uname', 'ps', 'pwd', 'echo', 'which', 'whereis', 'date', 'env', 'printenv', 'ip', 'ss', 'netstat', 'lsblk', 'lscpu', 'lsusb', 'lspci', 'lsof', 'wc', 'sort', 'uniq', 'stat', 'file', 'nproc', 'ping', 'dig', 'nslookup', 'host', 'traceroute', 'tracepath', 'awk', 'sed', 'cut', 'tr', 'less', 'jq', 'md5sum', 'sha256sum', 'last', 'w', 'who', 'getent', 'timedatectl', 'sensors', 'vmstat', 'iostat', 'mount', 'findmnt', 'tree', 'basename', 'dirname', 'readlink', 'realpath', 'test', 'true', 'type', 'nvidia-smi', 'curl', 'wget']);
const SAFE_SUB = {
  docker: /^docker\s+(ps|images|logs|inspect|stats\s+--no-stream|version|info|compose\s+(ps|logs|config))\b/,
  systemctl: /^systemctl\s+(status|list-units|list-unit-files|is-active|is-enabled|show|cat)\b/,
  journalctl: /^journalctl\b(?!.*--(vacuum|rotate|flush))/,
  git: /^git\s+(status|log|diff|show|branch|remote|rev-parse|ls-files)\b/,
  apt: /^apt\s+(list|show|search|policy)\b/,
  kubectl: /^kubectl\s+(get|describe|logs|top|version|config\s+view)\b/,
  ufw: /^ufw\s+status\b/, nginx: /^nginx\s+-[tTv]\b/, crontab: /^crontab\s+-l\b/,
};
const PS_SAFE = /^(Get-|Test-|Select-|Where-|Format-|Measure-|Sort-|Out-String|Resolve-|ConvertTo-Json|hostname|whoami|ipconfig|systeminfo|dir\b|ls\b|cat\b|type\b|echo\b|Write-Output|\$PSVersionTable|\$env:)/i;

function isReadOnlyCommand(cmd, shell) {
  if (/(^|[^>])>(?!&)|\btee\b|\bsudo\b|`|\$\((?!\s*(date|hostname|whoami|uname|pwd))/.test(cmd) && shell !== 'powershell') return false;
  const segs = cmd.split(/\s*(?:\|\||&&|;|\||\n)\s*/).map((s) => s.trim()).filter(Boolean);
  if (!segs.length) return false;
  if (shell === 'powershell') return segs.every((s) => PS_SAFE.test(s)) && !/Set-|Remove-|New-|Stop-|Start-|Restart-|Invoke-Expression|>/i.test(cmd);
  return segs.every((s) => {
    const w = s.split(/\s+/)[0].replace(/^.*\//, '');
    if (w === 'curl' && /\s-(X|d|F|T|-data|-upload|o\b|O\b)/.test(s)) return false;
    if (w === 'wget' && !/\s(-q?O-|--spider|-S)/.test(s)) return false;
    if (w === 'sed' && /\s-i/.test(s)) return false;
    if (w === 'find' && /-(delete|exec)/.test(s)) return false;
    if (SAFE_BASH.has(w)) return true;
    return SAFE_SUB[w]?.test(s) ?? false;
  });
}

export function findHost(name) {
  if (!name || /^(local|localhost|this|сервер)$/i.test(name)) return null;
  const n = String(name).toLowerCase();
  const h = getState().hosts.find((x) => x.id === name || x.name.toLowerCase() === n || x.host.toLowerCase() === n);
  if (!h) throw new Error(`Хост «${name}» не найден. Доступны: local${getState().hosts.map((x) => ', ' + x.name).join('')}`);
  return h;
}

const shellFor = (args, host) => args.shell || host?.shell || 'bash';

// read | write | danger
export function classify(name, args) {
  if (name === 'list_hosts' || name === 'read_file') return 'read';
  if (name === 'http_request') return !args.method || /^(GET|HEAD|OPTIONS)$/i.test(args.method) ? 'read' : 'write';
  if (name === 'write_file') return 'write';
  if (name === 'net_check' || name === 'notify') return 'read';
  if (name === 'docker') return args.action === 'compose_down' && args.volumes ? 'danger' : DOCKER_READ.has(args.action) ? 'read' : 'write';
  if (name === 'coolify') return ['list', 'servers', 'info', 'logs', 'deployments'].includes(args.action) || (args.action === 'envs' && !args.show_values) ? 'read' : 'write';
  if (name === 'run_command') {
    const cmd = String(args.command || '');
    if (DANGER.test(cmd)) return 'danger';
    let host = null; try { host = findHost(args.target); } catch {}
    return isReadOnlyCommand(cmd, shellFor(args, host)) ? 'read' : 'write';
  }
  return 'write';
}

export function describe(name, args) {
  let host = null; try { host = findHost(args.target); } catch {}
  const where = host ? `${host.name} (${host.user}@${host.host})` : `локально (${SYS.hostname})`;
  switch (name) {
    case 'run_command': return { where, shell: shellFor(args, host), text: args.command };
    case 'read_file': return { where, text: args.path };
    case 'write_file': return { where, text: `${args.path}\n──────────\n${String(args.content || '').slice(0, 4000)}` };
    case 'http_request': return { where: 'с сервера приложения', text: `${(args.method || 'GET').toUpperCase()} ${args.url}${args.body ? '\n\n' + String(args.body).slice(0, 2000) : ''}` };
    case 'list_hosts': return { where: 'настройки', text: 'список хостов' };
    case 'docker': { let t; try { t = dockerCommand(args, host); } catch (e) { t = `docker ${args.action} (${e.message})`; } return { where, shell: host?.shell || 'bash', text: t }; }
    case 'net_check': return { where: 'с сервера приложения', text: `${args.action.toUpperCase()} ${args.hosts}${args.port ? ':' + args.port : ''}` };
    case 'coolify': return { where: 'Coolify', text: `${args.action}${args.app ? ' · ' + args.app : ''}${args.force ? ' (force)' : ''}` };
    case 'notify': return { where: 'Telegram', text: args.text };
    default: return { where: '', text: JSON.stringify(args) };
  }
}

const clip = (s, n = 9000) => (s.length <= n ? s : `${s.slice(0, n * 0.4)}\n\n…[вырезано ${s.length - n} символов]…\n\n${s.slice(-n * 0.6)}`);

export function publicHost(h) {
  return { id: h.id, name: h.name, host: h.host, port: h.port, user: h.user, shell: h.shell, auth: h.auth, notes: h.notes, mode: h.mode || 'inherit', keyFile: h.keyFile, hasKey: !!h.privateKey, hasPassword: !!h.password, lastTest: h.lastTest };
}

// Выполняет инструмент; onData получает живой вывод. Возвращает { text (для модели), code }.
export async function executeTool(name, args, { onData, signal } = {}) {
  const host = ['list_hosts', 'http_request', 'net_check', 'coolify', 'notify'].includes(name) ? null : findHost(args.target);
  const label = host ? host.name : 'local';

  if (name === 'list_hosts') {
    const hs = getState().hosts.map((h) => `- ${h.name}: ${h.user}@${h.host}:${h.port || 22}, оболочка ${h.shell}${h.notes ? ` — ${h.notes}` : ''}`);
    return { code: 0, text: `local: ${SYS.hostname} (${SYS.platform}), оболочки: ${[SYS.bash && 'bash', SYS.pwsh && 'powershell'].filter(Boolean).join(', ')}\n${hs.join('\n') || 'Сохранённых хостов нет.'}` };
  }

  if (name === 'http_request') {
    const t0 = Date.now();
    const r = await fetch(args.url, { method: (args.method || 'GET').toUpperCase(), headers: args.headers, body: args.body, signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]), redirect: 'follow' });
    const body = await r.text();
    const head = `HTTP ${r.status} ${r.statusText} · ${Date.now() - t0} мс\n${['content-type', 'server', 'location', 'content-length'].map((k) => r.headers.get(k) && `${k}: ${r.headers.get(k)}`).filter(Boolean).join('\n')}\n\n`;
    onData?.(head + body.slice(0, 20000));
    audit({ tool: name, url: args.url, method: args.method || 'GET', status: r.status });
    return { code: r.ok ? 0 : r.status, text: clip(head + body, 12000) };
  }

  if (name === 'read_file') {
    const max = Math.min(args.max_bytes || 60000, 500000);
    if (!host) {
      const buf = await readFile(path.resolve(SYS.cwd, args.path));
      const s = buf.subarray(0, max).toString('utf8');
      onData?.(s);
      return { code: 0, text: clip(s + (buf.length > max ? `\n…[файл обрезан: ${buf.length} байт]` : ''), 20000) };
    }
    const sh = host.shell === 'powershell'
      ? `$c = Get-Content -Raw -LiteralPath ${psq(args.path)}; if ($c.Length -gt ${max}) { $c.Substring(0, ${max}) } else { $c }`
      : `head -c ${max} ${shq(args.path)}`;
    const r = await runOn({ host, command: sh, signal, onData });
    return { code: r.code, text: clip(`exit ${r.code}\n${r.output}`, 20000) };
  }

  if (name === 'write_file') {
    const content = String(args.content ?? '');
    if (!host) {
      const p = path.resolve(SYS.cwd, args.path);
      await mkdir(path.dirname(p), { recursive: true });
      await writeFile(p, content);
      const msg = `Записано ${Buffer.byteLength(content)} байт в ${p}`;
      onData?.(msg); audit({ tool: name, target: label, path: p });
      return { code: 0, text: msg };
    }
    const cmd = host.shell === 'powershell'
      ? `$c = [Console]::In.ReadToEnd(); $d = Split-Path -Parent ${psq(args.path)}; if ($d) { New-Item -ItemType Directory -Force -Path $d | Out-Null }; Set-Content -LiteralPath ${psq(args.path)} -Value $c -NoNewline; "Записано $($c.Length) символов"`
      : `mkdir -p "$(dirname ${shq(args.path)})" && cat > ${shq(args.path)} && echo "Записано $(wc -c < ${shq(args.path)}) байт в ${args.path.replace(/["`$\\]/g, '')}"`;
    const r = await runOn({ host, command: cmd, stdin: content, signal, onData });
    audit({ tool: name, target: label, path: args.path, code: r.code });
    return { code: r.code, text: `exit ${r.code}\n${clip(r.output, 4000)}` };
  }

  if (name === 'run_command') {
    const shell = shellFor(args, host);
    const r = await runOn({ host, shell, command: String(args.command), timeoutSec: args.timeout_sec || 120, signal, onData });
    audit({ tool: name, target: label, shell, command: args.command, code: r.code, ms: r.ms });
    const note = r.timedOut ? '\n[прервано по таймауту]' : '';
    return { code: r.code, ms: r.ms, text: `exit ${r.code}${note}\n${clip(r.output || '(пустой вывод)')}` };
  }

  if (name === 'docker') {
    const cmd = dockerCommand(args, host);
    const r = await runOn({ host, shell: host?.shell, command: cmd, timeoutSec: /pull|up/.test(args.action) ? 900 : 120, signal, onData });
    audit({ tool: name, target: label, command: cmd, code: r.code });
    return { code: r.code, ms: r.ms, text: `exit ${r.code}\n${clip(r.output || '(пустой вывод)')}` };
  }
  if (name === 'net_check') { const t = await netCheck(args); onData?.(t); return { code: 0, text: t }; }
  if (name === 'coolify') {
    const t = await coolifyAction(args); onData?.(t);
    if (!['list', 'servers', 'info', 'logs', 'deployments', 'envs'].includes(args.action)) audit({ tool: name, action: args.action, app: args.app });
    return { code: 0, text: clip(t, 12000) };
  }
  if (name === 'notify') {
    const { notifyText } = await import('./telegram.js');
    await notifyText(args.text); onData?.('Отправлено в Telegram');
    return { code: 0, text: 'Сообщение отправлено' };
  }
  throw new Error(`Неизвестный инструмент: ${name}`);
}

export function agentSystemPrompt() {
  const hosts = getState().hosts;
  return `Ты — автономный ИТ-агент с доступом к инструментам на инфраструктуре пользователя. Сегодня ${new Date().toLocaleDateString('ru-RU')}.

Окружение:
- local: ${SYS.hostname}, ${SYS.platform} ${SYS.release}, пользователь ${SYS.user}, рабочий каталог ${SYS.cwd}; оболочки: ${[SYS.bash && 'bash', SYS.pwsh && 'PowerShell'].filter(Boolean).join(', ') || 'нет'}.
- SSH-хосты: ${hosts.length ? hosts.map((h) => `\n  • ${h.name} — ${h.user}@${h.host}, оболочка ${h.shell}${h.mode === 'readonly' ? ', ТОЛЬКО ЧТЕНИЕ' : ''}${h.notes ? `; заметка: ${h.notes}` : ''}`).join('') : 'не настроены'}
- Интеграции: ${[settings().coolify.url && settings().coolify.token && 'Coolify (инструмент coolify)', settings().telegram.chatId && 'Telegram (инструмент notify)'].filter(Boolean).join(', ') || 'нет'}. Для Docker используй инструмент docker, для сертификатов/DNS/портов — net_check.

Как работать:
1. Делай задачу сам через инструменты, а не объясняй пользователю, какие команды ему запустить.
2. Сначала собери факты безопасными командами (чтение, статус), потом меняй. Перед изменением конфигов — сделай копию.
3. Команды неинтерактивные: без sudo-пароля, редакторов, пейджеров (используй --no-pager, -y и т.п.).
4. Для Windows-хостов пиши на PowerShell; для Linux — bash.
5. Пользователь может отклонить или отредактировать команду — тогда учти это и предложи другой путь.
6. Разрушительные действия (удаление данных, остановка сервисов, перезагрузка) — только если пользователь явно просил.
7. В конце коротко на русском: что сделано, что нашёл, что осталось.`;
}
