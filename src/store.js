import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROVIDERS } from './providers.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA_DIR = process.env.DATA_DIR || path.join(root, 'data');
const FILE = path.join(DATA_DIR, 'state.json');

const empty = () => ({
  connections: {},     // providerId -> { apiKey, accountId, enabled, ok, error, models[], defaultModel, latency, checkedAt }
  custom: [],          // провайдеры, добавленные из находок агента или вручную
  candidates: [],      // новые источники, найденные агентом
  leads: [],           // свежие репозитории/списки, где могут быть новые API
  discovered: {},      // providerId -> { models[], notes, source, seenAt } — что агент узнал об известных
  openrouterFree: [],  // актуальный список бесплатных моделей OpenRouter
  hosts: [],           // SSH-хосты: { id, name, host, port, user, shell, auth, privateKey|keyFile|password, notes, lastTest }
  tasks: [],           // задачи по расписанию
  settings: {},        // интеграции: telegram, coolify
  sourceModels: {},    // sourceId -> [ids] прошлого сканирования (для разницы)
  scanStats: null,     // сводка последнего сканирования по источникам
  lastScan: null,
  log: [],
});

let state = empty();
let timer = null;

export async function load() {
  await mkdir(DATA_DIR, { recursive: true });
  try {
    state = { ...empty(), ...JSON.parse(await readFile(FILE, 'utf8')) };
  } catch { state = empty(); }
  return state;
}

export function save() {
  clearTimeout(timer);
  timer = setTimeout(async () => {
    const tmp = FILE + '.tmp';
    await writeFile(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    await rename(tmp, FILE);
  }, 300);
}

export const getState = () => state;

export const allProviders = () => [...PROVIDERS, ...state.custom];
export const getProvider = (id) => allProviders().find((p) => p.id === id);

export function resolveBase(p, conn = {}) {
  return p.baseUrl.replace('{accountId}', encodeURIComponent(conn.accountId || '')).replace(/\/+$/, '');
}

export function authHeaders(p, conn = {}) {
  const h = { 'Content-Type': 'application/json', ...(p.extraHeaders || {}) };
  if (conn.apiKey) h.Authorization = `Bearer ${conn.apiKey}`;
  else if (p.dummyKey) h.Authorization = `Bearer ${p.dummyKey}`;
  return h;
}

export const mask = (k) => (k ? `${k.slice(0, 4)}…${k.slice(-4)}` : '');

// Настройки интеграций: UI имеет приоритет, переменные окружения — значения по умолчанию.
export function settings() {
  const s = state.settings || (state.settings = {});
  const tg = s.telegram || {}, cf = s.coolify || {};
  return {
    telegram: {
      token: tg.token || process.env.TELEGRAM_BOT_TOKEN || '',
      chatId: tg.chatId || process.env.TELEGRAM_CHAT_ID || '',
      apiBase: tg.apiBase || process.env.TELEGRAM_API_BASE || 'https://api.telegram.org',
    },
    coolify: { url: cf.url || process.env.COOLIFY_URL || '', token: cf.token || process.env.COOLIFY_TOKEN || '' },
  };
}
