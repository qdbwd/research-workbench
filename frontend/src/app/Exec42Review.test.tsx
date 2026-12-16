import '@testing-library/jest-dom/vitest';
import { readFileSync } from 'node:fs';
import { createRef } from 'react';
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  within,
} from '@testing-library/react';
import { MemoryRouter, Link, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { AccountBar, AuthProvider } from './AuthProvider';
import { Composer } from '../features/chat/Composer';
import { ModelHealth } from '../features/system/ModelHealth';
import { api } from '../shared/api/api';
import { useCooldown } from '../shared/api/useCooldown';
import { limitWrites, useWriteCooldown } from '../features/chat/drafts/writeCooldown';
import {
  notifyUnauthorized,
  probeSessionOnStreamError,
  safeNext,
  setProtected,
  unauthorized,
} from '../shared/auth/auth';

afterEach(() => {
  cleanup();
  setProtected(false);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it.each([
  'auth/LoginPage',
  'system/ModelHealth',
  'runs/RunsPage',
  'chat/Composer',
  'chat/thread/TurnView',
])('uses approved warning and error tokens in %s', (path) => {
  const source = readFileSync('src/features/' + path + '.tsx', 'utf8');
  expect(source.match(/(?:border|text|bg)-(?:red|amber)-\d+/g)).toBeNull();
  if (path.includes('LoginPage')) {
    expect(source).toContain('aria-invalid:border-danger');
    expect(source).toContain('border border-[#efd1c6] bg-[#fff1ec]');
    expect(source).toContain('border border-[#cde0d8] bg-[#eef5f2] p-3');
  }
  if (/LoginPage|Composer|TurnView/.test(path)) {
    for (const token of ['border-[#fde68a]', 'bg-[#fef3c7]', 'text-[#b45309]'])
      expect(source).toContain(token);
  }
});

it('keeps channel numbers aligned without wrapping at narrow widths', async () => {
  vi.spyOn(window, 'fetch').mockImplementation(async (url) =>
    Response.json(
      String(url).includes('settings')
        ? { fallback_configured: true, fallback_model: null }
        : {
            channels: [
              { channel: 'primary', model: 'deepseek-flash', total_requests: 200, succeeded: 180 },
            ],
            recent_failures: [],
          },
    ),
  );
  render(
    <MemoryRouter>
      <ModelHealth refresh={0} />
    </MemoryRouter>,
  );
  const table = await screen.findByRole('table');
  expect(table).not.toHaveClass('table-fixed');
  expect(table).toHaveClass('w-full', 'min-w-[430px]');
  for (const role of ['columnheader', 'cell'])
    for (const cell of within(table).getAllByRole(role).slice(1))
      expect(cell).toHaveClass('text-right', 'whitespace-nowrap');
  expect(screen.getByText('deepseek-flash')).toHaveClass('font-mono');
  expect(screen.getByText('90.0%')).toHaveClass('justify-end', 'whitespace-nowrap');
  expect(screen.getByText(/未配置（仅主渠道重试）/)).toBeVisible();
});

it('keeps a visible reason and draft when dismissing the write warning', () => {
  render(
    <Composer
      input={createRef()}
      value="草稿"
      cooldown={9}
      readOnly={false}
      submitDisabled
      withBanner={false}
      queueEditPosition={-1}
      editing={false}
      placeholder=""
      onCancelEdit={vi.fn()}
      onEdit={vi.fn()}
      onSubmit={vi.fn()}
    />,
  );
  const id = screen.getByRole('alert').id;
  fireEvent.click(screen.getByText('知道了'));
  const reason = screen.getByText('限流冷却中，剩余 9 秒后可重新发送（草稿已完整保留）。');
  expect(reason).toHaveAttribute('id', id);
  expect(reason).not.toHaveClass('sr-only');
  expect(screen.getByRole('textbox')).toHaveValue('草稿');
});

function Destination() {
  const { search, state } = useLocation();
  return (
    <>
      <output>{state?.exited ? '退出成功' : new URLSearchParams(search).get('next')}</output>
      <Link to="/runs/revisit">重访</Link>
      <AccountBar />
    </>
  );
}

async function beginLogout() {
  let finish!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  vi.spyOn(window, 'fetch')
    .mockResolvedValueOnce(
      Response.json({ auth_enabled: true, authenticated: true, username: 'admin' }),
    )
    .mockReturnValueOnce(pending);
  render(
    <MemoryRouter initialEntries={['/system']}>
      <Routes>
        <Route element={<AuthProvider />}>
          <Route path="/login" element={<Destination />} />
          <Route path="*" element={<AccountBar />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
  fireEvent.click(await screen.findByRole('button', { name: '退出' }));
  fireEvent.click(screen.getByRole('button', { name: '确认退出' }));
  return (status: number) =>
    act(async () => {
      finish(Response.json({ detail: '退出失败' }, { status }));
    });
}

it('consumes exited once and preserves next on revisiting protected pages', async () => {
  const finish = await beginLogout();
  await finish(200);
  expect(await screen.findByText('退出成功')).toBeVisible();
  fireEvent.click(screen.getByText('重访'));
  expect(await screen.findByText('/runs/revisit')).toBeVisible();
  expect(screen.queryByText('退出成功')).toBeNull();
});

it('ignores polling 401 during logout and restores handling after failure', async () => {
  const finish = await beginLogout();
  act(notifyUnauthorized);
  expect(screen.getByRole('dialog')).toBeVisible();
  await finish(500);
  expect(await screen.findByText('退出失败')).toBeVisible();
  act(notifyUnauthorized);
  expect(await screen.findByText('/system')).toBeVisible();
});

it('never displays the account bar after logout', async () => {
  const finish = await beginLogout();
  await finish(200);
  await screen.findByText('退出成功');
  expect(screen.queryByText('访问保护已开启')).toBeNull();
});

it.each([
  [0, '3', 3],
  [0, '0', undefined],
  [-1, '0', undefined],
] as const)('ignores invalid 429 seconds %s and header %s', async (seconds, header, expected) => {
  vi.spyOn(window, 'fetch').mockResolvedValue(
    Response.json(
      { meta: { retry_after_seconds: seconds } },
      { status: 429, headers: { 'Retry-After': header } },
    ),
  );
  await expect(api('/test')).rejects.toMatchObject({ retryAfterSeconds: expected });
});

it('clamps both zero-length cooldowns to one second', () => {
  vi.useFakeTimers();
  const { result } = renderHook(() => ({ login: useCooldown(), write: useWriteCooldown() }));
  act(() => {
    result.current.login.start(0);
    limitWrites(0);
  });
  try {
    expect([result.current.login.seconds, result.current.write]).toEqual([1, 1]);
  } finally {
    act(() => {
      vi.advanceTimersByTime(1000);
    });
  }
  expect([result.current.login.seconds, result.current.write]).toEqual([0, 0]);
});

it('rejects raw and escaped control characters in next', () => {
  for (const url of ['/runs/\x01x', '/runs/\x7f', '/runs/%00', '/runs?x=%0D'])
    expect(safeNext(url)).toBe('/');
});

it('shares one pending probe per session and closes every expired stream once', async () => {
  const fetcher = vi
    .spyOn(window, 'fetch')
    .mockImplementation(async () => Response.json({ auth_enabled: true, authenticated: false }));
  const listener = vi.fn();
  window.addEventListener(unauthorized, listener);
  const streams = Array.from({ length: 3 }, () => ({ close: vi.fn() }) as unknown as EventSource);
  try {
    setProtected(true);
    const stale = probeSessionOnStreamError(streams[0]);
    setProtected(true);
    const results = await Promise.all([stale, ...streams.slice(1).map(probeSessionOnStreamError)]);
    expect(results).toEqual([false, true, true]);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(listener).toHaveBeenCalledOnce();
    expect(streams[0].close).not.toHaveBeenCalled();
    for (const s of streams.slice(1)) expect(s.close).toHaveBeenCalledOnce();
  } finally {
    window.removeEventListener(unauthorized, listener);
  }
});
