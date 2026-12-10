// Мини-клиент Coolify v4 API (Keys & Tokens → API token).
import { settings } from './store.js';

async function api(path, { method = 'GET', body } = {}) {
  const c = settings().coolify;
  if (!c.url || !c.token) throw new Error('Coolify не настроен: укажите URL и API-токен в «Интеграциях»');
  const base = c.url.replace(/\/+$/, '').replace(/\/api\/v1$/, '');
  const r = await fetch(`${base}/api/v1${path}`, {
    method,
    headers: { Authorization: `Bearer ${c.token}`, Accept: 'application/json', ...(body && { 'Content-Type': 'application/json' }) },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await r.text();
  let j; try { j = JSON.parse(text); } catch { j = text; }
  if (!r.ok) {
    const e = new Error(`Coolify HTTP ${r.status}: ${typeof j === 'string' ? j.slice(0, 200) : j.message || JSON.stringify(j).slice(0, 200)}`);
    e.status = r.status;
    throw e;
  }
  return j;
}

// Новые версии Coolify ждут POST для start/stop/restart, старые — GET.
async function act(path) {
  try { return await api(path, { method: 'POST' }); }
  catch (e) { if (e.status === 405) return api(path); throw e; }
}

export async function listApps() {
  const apps = await api('/applications');
  return (Array.isArray(apps) ? apps : apps.data || []).map((a) => ({ uuid: a.uuid, name: a.name, status: a.status, fqdn: a.fqdn, branch: a.git_branch, repo: a.git_repository }));
}

async function findApp(ref) {
  if (!ref) throw new Error('Укажите приложение (имя или uuid)');
  const apps = await listApps();
  const n = String(ref).toLowerCase();
  const a = apps.find((x) => x.uuid === ref) || apps.find((x) => x.name?.toLowerCase() === n)
    || apps.find((x) => x.name?.toLowerCase().includes(n) || x.fqdn?.toLowerCase().includes(n));
  if (!a) throw new Error(`Приложение «${ref}» не найдено. Есть: ${apps.map((x) => x.name).join(', ') || 'ничего'}`);
  return a;
}

const fmtApps = (apps) => apps.map((a) => `- ${a.name} [${a.status || '?'}] uuid=${a.uuid}${a.fqdn ? ' ' + a.fqdn : ''}`).join('\n') || 'Приложений нет';

export async function coolifyAction(args) {
  const { action } = args;
  if (action === 'list') return fmtApps(await listApps());
  if (action === 'servers') {
    const s = await api('/servers');
    return (s || []).map((x) => `- ${x.name} ${x.ip} reachable=${x.settings?.is_reachable ?? x.is_reachable ?? '?'} uuid=${x.uuid}`).join('\n');
  }
  const app = await findApp(args.app);
  switch (action) {
    case 'info': {
      const a = await api(`/applications/${app.uuid}`);
      return JSON.stringify({ name: a.name, status: a.status, fqdn: a.fqdn, repo: a.git_repository, branch: a.git_branch, build_pack: a.build_pack, ports: a.ports_exposes, health_check: a.health_check_enabled, updated_at: a.updated_at }, null, 2);
    }
    case 'logs': {
      const j = await api(`/applications/${app.uuid}/logs?lines=${Math.min(args.lines || 150, 2000)}`);
      return j.logs || JSON.stringify(j);
    }
    case 'deployments': {
      const j = await api(`/deployments/applications/${app.uuid}?take=${args.lines || 5}`);
      const list = j.deployments || j.data || j || [];
      return (Array.isArray(list) ? list : []).map((d) => `- ${d.created_at} ${d.status} commit=${(d.commit || '').slice(0, 8)} uuid=${d.deployment_uuid}`).join('\n') || JSON.stringify(j).slice(0, 2000);
    }
    case 'envs': {
      const list = await api(`/applications/${app.uuid}/envs`);
      return (list || []).map((e) => `${e.key}=${args.show_values ? e.value : e.value ? '•••' + String(e.value).slice(-2) : ''}${e.is_build_time ? ' (build)' : ''}`).join('\n') || 'Переменных нет';
    }
    case 'deploy': {
      const j = await api(`/deploy?uuid=${app.uuid}&force=${args.force ? 'true' : 'false'}`);
      return `Деплой «${app.name}» поставлен в очередь. ${JSON.stringify(j).slice(0, 500)}\nПроверить статус: action=deployments.`;
    }
    case 'restart': case 'start': case 'stop': {
      const j = await act(`/applications/${app.uuid}/${action}`);
      return `${action} «${app.name}»: ${j.message || JSON.stringify(j).slice(0, 300)}`;
    }
    default: throw new Error(`Неизвестное действие Coolify: ${action}`);
  }
}
