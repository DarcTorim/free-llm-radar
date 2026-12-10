// Сетевые проверки: SSL-сертификаты, DNS, доступность портов.
import tls from 'node:tls';
import net from 'node:net';
import { promises as dns } from 'node:dns';

function sslOne(host, port = 443) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const sock = tls.connect({ host, port, servername: host, rejectUnauthorized: false, timeout: 8000 }, () => {
      const c = sock.getPeerCertificate();
      const days = c.valid_to ? Math.floor((new Date(c.valid_to) - Date.now()) / 86400e3) : null;
      const ok = sock.authorized;
      sock.end();
      resolve(`${host}:${port} — ${ok ? 'валиден' : 'НЕ ДОВЕРЕН (' + sock.authorizationError + ')'}, осталось ${days} дн. (до ${c.valid_to}), выдан: ${c.issuer?.O || c.issuer?.CN || '?'}, SAN: ${(c.subjectaltname || '').replace(/DNS:/g, '').slice(0, 200)}, ${Date.now() - t0} мс${days != null && days < 14 ? '  ⚠ скоро истекает' : ''}`);
    });
    sock.on('timeout', () => { sock.destroy(); resolve(`${host}:${port} — таймаут`); });
    sock.on('error', (e) => resolve(`${host}:${port} — ошибка: ${e.code || e.message}`));
  });
}

async function dnsOne(host) {
  const kinds = { A: dns.resolve4, AAAA: dns.resolve6, CNAME: dns.resolveCname, MX: dns.resolveMx, NS: dns.resolveNs, TXT: dns.resolveTxt };
  const res = await Promise.allSettled(Object.values(kinds).map((f) => f(host)));
  const lines = Object.keys(kinds).map((k, i) => {
    const r = res[i];
    if (r.status !== 'fulfilled' || !r.value.length) return null;
    const v = r.value.map((x) => (typeof x === 'string' ? x : Array.isArray(x) ? x.join('') : `${x.priority} ${x.exchange}`));
    return `  ${k}: ${v.join(', ').slice(0, 300)}`;
  }).filter(Boolean);
  return `${host}\n${lines.join('\n') || '  записей не найдено'}`;
}

function portOne(host, port) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const s = net.connect({ host, port, timeout: 5000 }, () => { s.destroy(); resolve(`${host}:${port} — открыт (${Date.now() - t0} мс)`); });
    s.on('timeout', () => { s.destroy(); resolve(`${host}:${port} — таймаут (фильтруется?)`); });
    s.on('error', (e) => resolve(`${host}:${port} — закрыт (${e.code})`));
  });
}

export async function netCheck({ action, hosts, port }) {
  const list = String(hosts || '').split(/[\s,;]+/).filter(Boolean).slice(0, 30);
  if (!list.length) throw new Error('Укажите hosts');
  const parse = (h) => { const m = h.replace(/^https?:\/\//, '').replace(/\/.*$/, '').match(/^(.+?)(?::(\d+))?$/); return [m[1], Number(m[2]) || port]; };
  const out = await Promise.all(list.map((h) => {
    const [host, p] = parse(h);
    if (action === 'ssl') return sslOne(host, p || 443);
    if (action === 'dns') return dnsOne(host);
    if (action === 'port') { if (!p) return `${host} — укажите порт`; return portOne(host, p); }
    return `неизвестное действие ${action}`;
  }));
  return out.join('\n');
}
