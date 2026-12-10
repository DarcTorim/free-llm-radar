// Общий реестр подтверждений: решить может веб-интерфейс или Telegram.
import { EventEmitter } from 'node:events';

export const approvalEvents = new EventEmitter();
const pending = new Map(); // id -> { resolve, info, timer }

export function requestApproval(id, info, timeoutMs = 15 * 60e3) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolveApproval(id, { approve: false, reason: 'нет ответа вовремя' }, 'timeout'), timeoutMs);
    pending.set(id, { resolve, info, timer });
    approvalEvents.emit('requested', id, info);
  });
}

export function resolveApproval(id, decision, from = 'web') {
  const p = pending.get(id);
  if (!p) return false;
  clearTimeout(p.timer);
  pending.delete(id);
  p.resolve(decision);
  approvalEvents.emit('resolved', id, decision, from, p.info);
  return true;
}

export const pendingInfo = (id) => pending.get(id)?.info;
