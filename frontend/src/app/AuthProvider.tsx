import { isCompanionWindow, postToHost } from '../shared/companion/bridge';
import { useEffect, useRef, useState } from 'react';
import { Navigate, Outlet, useLocation, useOutletContext, useMatch } from 'react-router-dom';
import { LogOut } from 'lucide-react';
import { api, send, messageOf } from '../shared/api/api';
import { safeNext, setProtected, unauthorized, type Session } from '../shared/auth/auth';
import { Button } from '../shared/ui/Button';
import { Dialog } from '../shared/ui/Dialog';

export type AuthContext = {
  session: Session;
  accept: (value: Session) => void;
  logout: () => Promise<void>;
  next: string;
};

export function AuthProvider() {
  const [session, setSession] = useState<Session>();
  const [error, setError] = useState('');
  const [version, retry] = useState(0);
  const [exited, setExited] = useState(false);
  const loggingOut = useRef(false);
  const location = useLocation();
  const login = useMatch('/login');
  const next = safeNext(new URLSearchParams(location.search).get('next'));
  function accept(value: Session) {
    setProtected(value.auth_enabled && value.authenticated);
    setSession(value);
    setExited(false);
  }
  async function logout() {
    loggingOut.current = true;
    try {
      await send('/api/auth/logout');
      accept({ auth_enabled: true, authenticated: false, username: null, session_expires_at: null });
      setExited(true);
    } finally {
      loggingOut.current = false;
    }
  }
  // 登录页已从 location.state 接手退出提示，后退到受保护页面时应重新计算 next。
  useEffect(() => {
    if (login && exited) setExited(false);
  }, [login, exited]);
  useEffect(() => {
    const controller = new AbortController();
    const expired = () => {
      if (loggingOut.current) return;
      accept({
        auth_enabled: true,
        authenticated: false,
        username: null,
        session_expires_at: null,
      });
    };
    window.addEventListener(unauthorized, expired);
    void api<Session>('/api/auth/session', { signal: controller.signal, cache: 'no-store' })
      .then((value) => {
        if (controller.signal.aborted) return;
        if (typeof value.auth_enabled !== 'boolean' || typeof value.authenticated !== 'boolean')
          throw new Error('无法确认访问保护状态');
        accept(value);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(messageOf(e));
      });
    return () => {
      controller.abort();
      window.removeEventListener(unauthorized, expired);
      setProtected(false);
    };
  }, [version]);
  const expiredFrame = Boolean(isCompanionWindow() && (login || (session?.auth_enabled && !session.authenticated)));
  useEffect(() => {
    if (expiredFrame) postToHost({ type: 'unauthorized' });
  }, [expiredFrame]);
  if (expiredFrame) return <p role="status">登录已过期，正在返回登录页…</p>;
  if (!session)
    return (
      <main className="grid min-h-dvh place-content-center gap-3 text-sm text-muted">
        {error ? (
          <>
            <span role="alert">{error}</span>
            <Button
              variant="secondary"
              onClick={() => {
                setError('');
                retry((v) => v + 1);
              }}
            >
              重试
            </Button>
          </>
        ) : (
          <div role="status" className="h-10 w-64 animate-pulse rounded-lg bg-canvas text-center">
            正在检查登录状态…
          </div>
        )}
      </main>
    );
  if (login && (!session.auth_enabled || session.authenticated))
    return <Navigate replace to={session.auth_enabled ? next : '/'} />;
  if (!login && session.auth_enabled && !session.authenticated) {
    const target = safeNext(location.pathname + location.search + location.hash);
    return (
      <Navigate
        replace
        to={exited ? '/login' : '/login?next=' + encodeURIComponent(target)}
        state={{ exited }}
      />
    );
  }
  return <Outlet context={{ session, accept, logout, next } satisfies AuthContext} />;
}

export function AccountBar({ onLogoutRequest, className = "" }: { onLogoutRequest?: () => void; className?: string } = {}) {
  const { session } = useOutletContext<AuthContext>();
  const [open, show] = useState(false);
  if (!session.auth_enabled || !session.authenticated) return null;
  return (
    <div className={"flex min-w-0 items-center gap-2 border-t border-line pt-3 max-md:col-span-2 max-md:pt-2 "+className}>
      <span className="grid size-8 shrink-0 place-items-center rounded-full bg-[#eef5f2] text-sm font-semibold text-brand">
        {session.username?.[0]?.toUpperCase()}
      </span>
      <div className="min-w-0 flex-1 leading-tight">
        <strong className="block truncate text-[13px]">{session.username}</strong>
        <span className="text-[11px] text-muted">访问保护已开启</span>
      </div>
      <Button
        className="button-quiet text-xs max-md:min-h-9"
        onClick={() => {
          if (onLogoutRequest) onLogoutRequest(); else show(true);
        }}
      >
        <LogOut size={14} />
        退出
      </Button>
      {open && <LogoutConfirmation onClose={() => show(false)} />}
    </div>
  );
}

export function LogoutConfirmation({ onClose, returnFocusRef }: { onClose: () => void; returnFocusRef?: import("react").RefObject<HTMLElement | null> }) {
  const { logout } = useOutletContext<AuthContext>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function exit() {
    setBusy(true);
    try {
      await logout();
    } catch (e) {
      setError(messageOf(e));
      setBusy(false);
    }
  }
  return (
        <Dialog
          busy={busy}
          title="确认退出登录？"
          returnFocusRef={returnFocusRef}
          onClose={() => !busy && onClose()}
          footer={
            <>
              <Button variant="secondary" disabled={busy} onClick={() => onClose()}>
                取消
              </Button>
              <Button variant="danger" disabled={busy} onClick={exit}>
                确认退出
              </Button>
            </>
          }
        >
          退出后需要重新登录才能访问工作台，后台任务将继续执行。
          {error && <p role="alert">{error}</p>}
        </Dialog>
  );
}
