import { expect, it, vi } from 'vitest';
import { safeNext, setProtected, probeSessionOnStreamError, unauthorized } from './auth';
import { api } from '../api/api';

it('rejects authority, protocol, normalization and login loops', () => {
  for (const path of [
    '//evil.com',
    'https://evil.com',
    '/login',
    '/LoGin/?x',
    '/\\evil',
    '/%2fexample',
    '/a/../login',
    '/a/..//evil',
    '/https://evil.com',
  ])
    expect(safeNext(path)).toBe('/');
  expect(safeNext('/system?q=1#status')).toBe('/system?q=1#status');
});
it('honours cooldown metadata before Retry-After and scopes 401', async () => {
  const listener = vi.fn();
  window.addEventListener(unauthorized, listener);
  const fetcher = vi.spyOn(window, 'fetch');
  try {
    for (const seconds of [4, undefined]) {
      fetcher.mockResolvedValueOnce(
        Response.json(
          { meta: { retry_after_seconds: seconds } },
          { status: 429, headers: { 'Retry-After': '12' } },
        ),
      );
      await expect(api('/api/test')).rejects.toMatchObject({ retryAfterSeconds: seconds ?? 12 });
    }
    for (const path of ['/api/auth/login', '/api/settings']) {
      fetcher.mockResolvedValueOnce(Response.json({}, { status: 401 }));
      await expect(api(path)).rejects.toMatchObject({ status: 401 });
      expect(listener).toHaveBeenCalledTimes(path.endsWith('login') ? 0 : 1);
    }
    const stream = { close: vi.fn() } as unknown as EventSource;
    setProtected(false);
    await probeSessionOnStreamError(stream);
    expect(fetcher).toHaveBeenCalledTimes(4);
    setProtected(true);
    fetcher.mockResolvedValueOnce(Response.json({ auth_enabled: true, authenticated: false }));
    expect(await probeSessionOnStreamError(stream)).toBe(true);
    expect(stream.close).toHaveBeenCalledOnce();
    expect(listener).toHaveBeenCalledTimes(2);
  } finally {
    setProtected(false);
    window.removeEventListener(unauthorized, listener);
    fetcher.mockRestore();
  }
});
