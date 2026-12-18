export const COMPANION_CHANNEL = 'rw-companion-v1' as const;
export const COMPANION_NAME_PREFIX = 'rw-companion:';
export type CompanionSpace = 'research' | 'knowledge' | 'sources';
export type CompanionDirectory = { conversationId?: string; projectId?: string };
type Identity = { tabId: string; token: string };
type Envelope = Identity & { channel: typeof COMPANION_CHANNEL };
type ChildPayload =
  | { type: 'ready' | 'route-changed'; path: string }
  | { type: 'chat-route'; conversationId: string; search: string; hash: string }
  | { type: 'navigate-top'; to: string }
  | { type: 'open-preview'; href: string; label: string }
  | { type: 'workspace-changed'; domain?: CompanionSpace; directory?: CompanionDirectory }
  | { type: 'unauthorized' };
type ParentPayload =
  | { type: 'navigate'; to: string; replace?: boolean }
  | { type: 'refresh'; experimentEvent?: Record<string, unknown> };
export type CompanionToHostMessage = Envelope & ChildPayload;
export type HostToCompanionMessage = Envelope & ParentPayload;

export function parseCompanionWindowName(name: string): Identity | null {
  if (!name.startsWith(COMPANION_NAME_PREFIX)) return null;
  const match = /^(companion:(?:research|knowledge|sources)):([a-zA-Z0-9_-]+)$/.exec(name.slice(COMPANION_NAME_PREFIX.length));
  return match ? { tabId: match[1], token: match[2] } : null;
}

export function isCompanionWindow() {
  try {
    return window.self !== window.top && window.parent.location.origin === window.location.origin
      && !!parseCompanionWindowName(window.name);
  } catch { return false; }
}

export function postToHost(msg: ChildPayload) {
  const identity = parseCompanionWindowName(window.name);
  if (identity && isCompanionWindow())
    window.parent.postMessage({ ...msg, ...identity, channel: COMPANION_CHANNEL }, window.location.origin);
}

export function postToCompanion(win: Window, msg: Identity & ParentPayload) {
  win.postMessage({ ...msg, channel: COMPANION_CHANNEL }, window.location.origin);
}

// URL 会自动消除点段，必须在解析之前识别。中文路径、查询、锚点在校验后统一编码。
export function normalizeBridgePath(path: unknown): string | null {
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//') ||
    /[\\\s]|:\/\/|%(?:0[\da-f]|1[\da-f]|7f)/i.test(path) ||
    Array.from(path).some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)) return null;
  const raw = path.split(/[?#]/, 1)[0];
  if (/(^|\/)(?:\.|%2e){1,2}(\/|$)/i.test(raw)) return null;
  try {
    const url = new URL(path, window.location.origin);
    const decoded = decodeURIComponent(url.pathname);
    if (url.origin !== window.location.origin || decoded.startsWith('//') || decoded.includes('\\') ||
      /^\/login(\/|$)/i.test(decoded) || /(^|\/)\.{1,2}(\/|$)/.test(decoded)) return null;
    return url.pathname + url.search + url.hash;
  } catch { return null; }
}
export function safeBridgePath(path: unknown): path is string {
  return normalizeBridgePath(path) !== null;
}
export function isCompanionAllowedPath(pathname: string) {
  return /^\/(research|knowledge|sources|files|workspace|deliveries|runs)(\/|$)/.test(pathname);
}
export function validCompanionTarget(path: unknown): path is string {
  const normalized = normalizeBridgePath(path);
  return normalized !== null && isCompanionAllowedPath(new URL(normalized, window.location.origin).pathname);
}
// 聊天只能走 chat-route，以保留同会话追问和跨会话清理逻辑。
function nonChatPath(value: unknown) {
  const path = normalizeBridgePath(value);
  return path !== null && !/^\/chat(\/|$)/i.test(decodeURIComponent(new URL(path, window.location.origin).pathname));
}
function validDirectory(value: unknown): value is CompanionDirectory {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return false;
  return Object.entries(value).every(([key, id]) =>
    (key === 'conversationId' || key === 'projectId') && typeof id === 'string' && /^[\w-]{1,128}$/.test(id));
}
function matches(event: MessageEvent, source: Window, tabId: string, token: string) {
  const data = event.data;
  return !!source && event.origin === window.location.origin && event.source === source &&
    data?.channel === COMPANION_CHANNEL && data.tabId === tabId && data.token === token;
}
export function isValidHostMessage(event: MessageEvent, tabId: string, token: string): event is MessageEvent<HostToCompanionMessage> {
  if (!matches(event, window.parent, tabId, token)) return false;
  const data = event.data;
  return data.type === 'refresh' || (data.type === 'navigate' && validCompanionTarget(data.to)
    && (data.replace === undefined || typeof data.replace === 'boolean'));
}
export function isValidCompanionMessage(event: MessageEvent, source: Window, tabId: string, token: string): event is MessageEvent<CompanionToHostMessage> {
  if (!matches(event, source, tabId, token)) return false;
  const data = event.data;
  switch (data.type) {
    case 'ready':
    case 'route-changed': return validCompanionTarget(data.path);
    case 'navigate-top': return nonChatPath(data.to);
    case 'open-preview': return nonChatPath(data.href) && typeof data.label === 'string';
    case 'chat-route':
      return typeof data.conversationId === 'string' && /^[\w-]+$/.test(data.conversationId)
        && typeof data.search === 'string' && (!data.search || data.search.startsWith('?'))
        && typeof data.hash === 'string' && (!data.hash || data.hash.startsWith('#'))
        && safeBridgePath('/chat/' + data.conversationId + data.search + data.hash);
    case 'workspace-changed': return data.directory === undefined || validDirectory(data.directory);
    case 'unauthorized': return true;
    default: return false;
  }
}
