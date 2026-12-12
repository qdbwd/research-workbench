import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { WebSearchSettingsTab } from './WebSearchSettingsTab';

const defaults = {
  ddgs_enabled: true,
  ddgs_backends: ['auto'],
  region: 'auto',
  safesearch: 'moderate',
  arxiv_enabled: true,
  openalex_enabled: true,
  github_enabled: true,
  searxng_enabled: false,
  tavily_enabled: false,
  brave_api_enabled: false,
  provider_priority: ['ddgs', 'brave_api', 'searxng', 'tavily'],
  default_focus: 'docs',
  preferred_domains: [],
  blocked_domains: [],
  pdf_read_enabled: true,
  pdf_max_bytes: 524289,
  pdf_max_pages: 40,
  dynamic_fallback_enabled: true,
  dynamic_fallback_max_pages: 3,
  plan_confirmation_mode: 'confirm',
  allow_business_auto_deep_search: true,
  max_read_pages: 12,
  max_reflection_rounds: 2,
  subagent_fanout_enabled: true,
  snapshot_ttl_hours: 24,
  max_results: 6,
  timeout_seconds: 15,
};
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
it('checks 27 writable keys, limits, domains, engine choices, conflict and reset', async () => {
  const patches: Record<string, unknown>[] = [];
  let revision = 1;
  vi.stubGlobal('fetch', async (_: string, o: RequestInit) => {
    if (o.method === 'PATCH') {
      patches.push(JSON.parse(String(o.body)));
      if (revision === 1) {
        revision++;
        return Response.json({ detail: '冲突' }, { status: 409 });
      }
    }
    return Response.json({
      ...defaults,
      max_read_pages: 13,
      defaults,
      revision,
      updated_at: null,
      deployment: { tavily_configured: false },
    });
  });
  render(<WebSearchSettingsTab />);
  expect(await screen.findByRole('switch', { name: /Tavily/ })).toBeDisabled();
  const advanced = screen.getByRole('button', { name: /高级检索/ });
  fireEvent.click(advanced);
  expect(screen.getAllByRole('spinbutton')).toHaveLength(8);
  expect(screen.getByLabelText('上限 MB')).toHaveValue(0.5);
  const click = (text: string) => fireEvent.click(screen.getByText(text));
  click('自动选择');
  expect(screen.getByText('保存配置')).toBeDisabled();
  const save = () => click('保存配置');
  for (const value of ['', '1.5', '11']) {
    fireEvent.change(screen.getByLabelText('单次条数'), { target: { value } });
    fireEvent.click(advanced);
    save();
    expect(advanced).toHaveAttribute('aria-expanded', 'true');
    expect(patches).toHaveLength(0);
  }
  fireEvent.change(screen.getByLabelText('单次条数'), { target: { value: '7' } });
  click('全部引擎');
  click('Google');
  expect(screen.getByText('全部引擎')).toHaveAttribute('aria-pressed', 'false');
  click('Google');
  expect(screen.getByText('Google')).toHaveAttribute('aria-pressed', 'true');
  const input = screen.getByLabelText('添加优先域名');
  const add = (value: string) => {
    fireEvent.change(input, { target: { value } });
    fireEvent.keyDown(input, { key: 'Enter' });
  };
  add('127.0.0.1');
  expect(screen.getByText(/不支持 IP/)).toBeVisible();
  add('https://*.Example.org:443/path');
  add('example.org');
  expect(screen.getByText(/已存在/)).toBeVisible();
  save();
  const reload = await screen.findByText('刷新最新配置');
  expect(patches[0]).toEqual({
    ...defaults,
    expected_revision: 1,
    max_read_pages: 13,
    max_results: 7,
    ddgs_backends: ['google'],
    preferred_domains: ['example.org'],
  });
  expect(screen.getByText('保存配置')).toBeDisabled();
  fireEvent.click(reload);
  await waitFor(() => expect(screen.queryByText('刷新最新配置')).toBeNull());
  click('恢复内置默认');
  save();
  expect(patches[1]).toEqual({ ...defaults, expected_revision: 2 });
});

it('allows turning off residual unconfigured provider and shows clear 422 details', async () => {
  const patches: Record<string, unknown>[] = [];
  let patchCount = 0;
  const deployment = {
    external_enabled: false,
    github_token_configured: false,
    searxng_configured: false,
    tavily_configured: false,
    brave_api_configured: false,
    browser_env_enabled: false,
    browser_settings_enabled: false,
    browser_runtime_available: false,
  };
  vi.stubGlobal('fetch', async (_: string, o: RequestInit) => {
    if (o.method === 'PATCH') {
      const body = JSON.parse(String(o.body));
      patches.push(body);
      patchCount++;
      if (patchCount === 1) {
        return Response.json(
          { detail: '未在 .env 中配置 TAVILY_API_KEY，无法启用 Tavily 搜索' },
          { status: 422 },
        );
      }
      if (patchCount === 2) {
        return Response.json(
          { detail: [{ loc: ['body', 'tavily_enabled'], msg: 'invalid' }] },
          { status: 422 },
        );
      }
      return Response.json({
        ...defaults,
        ...body,
        defaults,
        revision: 2,
        updated_at: null,
        deployment,
      });
    }
    return Response.json({
      ...defaults,
      tavily_enabled: true,
      defaults,
      revision: 1,
      updated_at: null,
      deployment,
    });
  });
  render(<WebSearchSettingsTab />);
  const tavily = await screen.findByRole('switch', { name: /Tavily/ });
  expect(tavily).toBeChecked();
  expect(tavily).toBeEnabled();

  fireEvent.click(screen.getByRole('switch', { name: 'arXiv' }));
  fireEvent.click(screen.getByText('保存配置'));
  expect(
    await screen.findByText('未在 .env 中配置 TAVILY_API_KEY，无法启用 Tavily 搜索'),
  ).toBeVisible();

  fireEvent.click(screen.getByText('保存配置'));
  expect(
    await screen.findByText('配置未通过校验，请检查来源、域名与数字范围。'),
  ).toBeVisible();

  fireEvent.click(tavily);
  expect(tavily).not.toBeChecked();
  expect(tavily).toBeDisabled();

  fireEvent.click(screen.getByText('保存配置'));
  expect(await screen.findByText(/已保存在线与深度搜索设置/)).toBeVisible();
  expect(patches.at(-1)).toMatchObject({ tavily_enabled: false, arxiv_enabled: false });
});

it('converts edited pdf_max_bytes to bytes and links dynamic fallback controls to browser deployment', async () => {
  const patches: Record<string, unknown>[] = [];
  let browserReady = false;
  vi.stubGlobal('fetch', async (_: string, o: RequestInit) => {
    const deployment = {
      external_enabled: true,
      github_token_configured: false,
      searxng_configured: false,
      tavily_configured: false,
      brave_api_configured: false,
      browser_env_enabled: true,
      browser_settings_enabled: true,
      browser_runtime_available: browserReady,
    };
    if (o.method === 'PATCH') {
      const body = JSON.parse(String(o.body));
      patches.push(body);
      return Response.json({
        ...defaults,
        ...body,
        defaults,
        revision: 2,
        updated_at: null,
        deployment,
      });
    }
    return Response.json({
      ...defaults,
      defaults,
      revision: 1,
      updated_at: null,
      deployment,
    });
  });

  const { unmount } = render(<WebSearchSettingsTab />);
  fireEvent.click(await screen.findByRole('button', { name: /高级检索/ }));
  expect(screen.getByRole('switch', { name: '动态补抓' })).toBeDisabled();
  expect(screen.getByLabelText('单次任务上限页')).toBeDisabled();
  unmount();

  browserReady = true;
  render(<WebSearchSettingsTab />);
  fireEvent.click(await screen.findByRole('button', { name: /高级检索/ }));
  const fallbackSwitch = screen.getByRole('switch', { name: '动态补抓' });
  const fallbackPages = screen.getByLabelText('单次任务上限页');
  expect(fallbackSwitch).toBeEnabled();
  expect(fallbackPages).toBeEnabled();
  fireEvent.click(fallbackSwitch);
  expect(fallbackPages).toBeDisabled();

  fireEvent.change(screen.getByLabelText('上限 MB'), { target: { value: '1.5' } });
  fireEvent.click(screen.getByText('保存配置'));
  expect(await screen.findByText(/已保存在线与深度搜索设置/)).toBeVisible();
  expect(patches[0]).toMatchObject({
    pdf_max_bytes: 1572864,
    dynamic_fallback_enabled: false,
  });
});
