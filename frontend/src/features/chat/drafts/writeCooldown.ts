import { useSyncExternalStore } from 'react';

// 新建会话成功、首条消息被限流时路由会切换。按同一浏览器实例共享写入冷却，不保存正文。
let until = 0;
let remaining = 0;
let timer: number | undefined;
const listeners = new Set<() => void>();
function tick() {
  remaining = Math.max(0, Math.ceil((until - Date.now()) / 1000));
  for (const listener of listeners) listener();
  if (!remaining) {
    window.clearInterval(timer);
    timer = undefined;
  }
}
export function limitWrites(delay = 60) {
  until = Math.max(until, Date.now() + Math.max(1, Math.ceil(delay)) * 1000);
  if (timer === undefined) timer = window.setInterval(tick, 1000);
  tick();
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export function useWriteCooldown() {
  return useSyncExternalStore(subscribe, () => remaining);
}
