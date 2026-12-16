export type Session = {
  auth_enabled: boolean;
  authenticated: boolean;
  username: string | null;
  session_expires_at: string | null;
};
export const unauthorized = 'auth_required';
export function notifyUnauthorized() {
  window.dispatchEvent(new Event(unauthorized));
}

export function safeNext(value: string | null) {
  if (!value?.startsWith('/') || value.startsWith('//') || /[\\\s]|:\/\//.test(value)) return '/';
  if (
    Array.from(value).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) ||
    /%(?:0[0-9a-f]|1[0-9a-f]|7f)/i.test(value)
  )
    return '/';
  try {
    const url = new URL(value, window.location.origin);
    const path = decodeURIComponent(url.pathname);
    if (
      url.origin !== window.location.origin ||
      path.startsWith('//') ||
      path.includes('\\') ||
      /^\/login\/*$/i.test(path)
    )
      return '/';
    return url.pathname + url.search + url.hash;
  } catch {
    return '/';
  }
}

let protectedSession = false;
let epoch = 0;
export function setProtected(value: boolean) {
  protectedSession = value;
  epoch++;
}

let probe: { epoch: number; result: Promise<boolean> } | undefined;

// 免登时同步返回，原生重连与聊天退避不等待网络或微任务。
export function probeSessionOnStreamError(stream: EventSource) {
  if (!protectedSession) return;
  const current = epoch;
  // 同一会话只发一次探活和失效通知，各调用方仍需分别关闭自己的流。
  if (probe?.epoch !== current) {
    const result = fetch('/api/auth/session', {
      cache: 'no-store',
      signal: AbortSignal.timeout(5000),
    })
      .then(async (response) => {
        if (!response.ok) return false;
        const session: Session = await response.json();
        if (current !== epoch || !session.auth_enabled || session.authenticated !== false)
          return false;
        notifyUnauthorized();
        return true;
      })
      .catch(() => false)
      .finally(() => {
        if (probe?.epoch === current) probe = undefined;
      });
    probe = { epoch: current, result };
  }
  return probe.result.then((expired) => {
    if (expired) stream.close();
    return expired;
  });
}

export async function request(path: string, options?: RequestInit) {
  const current = epoch;
  const response = await fetch(path, options);
  if (current === epoch && response.status === 401 && !path.startsWith('/api/auth/'))
    notifyUnauthorized();
  return response;
}
