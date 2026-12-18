import '@testing-library/jest-dom/vitest';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ContextUsage } from './ContextUsage';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it.each([12, null])('keeps both real cache reports after compaction at %s percent', async (percentage) => {
  vi.stubGlobal('fetch', async () => Response.json({
    estimated: true, percentage, input_tokens: percentage === null ? null : 2400, working_window: 20000,
    basis: percentage === null ? 'manual_compaction_estimate' : 'after_turn_compaction_estimate',
    session_cache_requests: 3, session_cache_read_tokens: 15000, session_input_tokens: 20000,
    session_cache_hit_ratio: 75, last_input_tokens: 10000, last_cache_read_tokens: 9000,
    last_uncached_input_tokens: 1000, last_cache_hit_ratio: 90,
  }));
  render(<ContextUsage conversationId="compact" active={false} version={1} />);
  await userEvent.click(await screen.findByText(percentage === null ? '上下文 —' : '上下文 12%'));
  expect(await screen.findByText('本会话累计缓存命中')).toBeVisible();
  for (const label of ['75.0%', '15.0k / 20.0k · 3 次', '最近一次请求缓存复用', '90.0%', '9.0k',
    '最近一次新增输入', '1.0k', '当前窗口占用为压缩后估算，下轮请求后刷新。']) {
    expect(screen.getByText(label)).toBeVisible();
  }
  expect(screen.queryByText(/暂无缓存实报/)).not.toBeInTheDocument();
});

it('shows a session-only zero hit rate without claiming that usage is missing', async () => {
  vi.stubGlobal('fetch', async () => Response.json({
    estimated: false, input_tokens: 1000, working_window: 20000, percentage: 5,
    session_cache_read_tokens: 0, session_input_tokens: 3000, session_cache_requests: 1,
    session_cache_hit_ratio: 0,
  }));
  render(<ContextUsage conversationId="zero" active={false} version={1} />);
  await userEvent.click(await screen.findByText('上下文 5%'));
  expect(screen.getByText('0.0%')).toBeVisible();
  expect(screen.getByText('0 / 3.0k · 1 次')).toBeVisible();
  expect(screen.queryByText('模型未返回缓存复用用量。')).not.toBeInTheDocument();
});

it('distinguishes an unreported request from a reported zero hit rate', async () => {
  vi.stubGlobal('fetch', async () => Response.json({
    estimated: false, input_tokens: 1000, working_window: 20000, percentage: 5,
  }));
  render(<ContextUsage conversationId="none" active={false} version={1} />);
  await userEvent.click(await screen.findByText('上下文 5%'));
  expect(screen.getByText('模型未返回缓存复用用量。')).toBeVisible();
  expect(screen.queryByText('0.0%')).not.toBeInTheDocument();
});

it('shows percentage beside the ring, segmented breakdown with percentages, and reported cache usage with the compaction count', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    basis: 'last_model_input', input_tokens: 12000, working_window: 20000, model_window: 1048576,
    percentage: 60, estimated: false, cache_read_tokens: 10800, uncached_input_tokens: 1200, cache_hit_ratio: 90, compaction_count: 2, output_reserve: 1000, framing_reserve: 100,
    summary_trigger_tokens: 18000, summary_trigger_basis: 'input_tokens',
    components: { system_rules: 3000, required_background: 2000, optional_background: 1000,
      history: 5000, tool_schemas: 1000, protocol_base: 0 },
  })));
  render(<ContextUsage conversationId="one" active={false} version={1} />);
  // 触发按钮直接展示圆环与百分比数字
  expect(await screen.findByText('60%')).toBeVisible();
  await userEvent.click(screen.getByText('上下文 60%'));
  expect(screen.getByText('已使用 60%')).toBeVisible();
  expect(screen.getByText('12.0k / 20.0k')).toBeVisible();
  expect(screen.getByText('工作对话')).toBeVisible();
  expect(screen.getByText('必需任务背景')).toBeVisible();
  expect(screen.getByText('工具定义')).toBeVisible();
  expect(screen.getByText('剩余空间')).toBeVisible();
  expect(screen.getByText('40.0%')).toBeVisible();
  expect(screen.getByText('已压缩 2 次')).toBeVisible();
  expect(screen.getByText('缓存复用上下文')).toBeVisible();
  expect(screen.getByText('90.0%')).toBeVisible();
  expect(screen.getByText('本步新增输入')).toBeVisible();
  expect(screen.getByText(/达到 90.0%/)).toBeVisible();
});

it('submits a distinct compact operation and displays its completion without a chat message', async () => {
  const submissions: string[] = [];
  const changed = vi.fn();
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (options?.method === 'POST') {
      expect(url).toBe('/api/conversations/one/context-compaction');
      submissions.push(JSON.parse(String(options.body)).request_key);
      return Response.json({ id: 'compact', status: 'queued', outcome: {} });
    }
    if (url.endsWith('/context-compaction')) return Response.json({
      available: submissions.length === 0, reason: '', run: submissions.length ? {
        id: 'compact', status: 'completed', outcome: { message: '上下文已压缩，原聊天记录保留。' },
      } : null,
    });
    return Response.json({ percentage: 20, input_tokens: 4000, working_window: 20000, estimated: true });
  }));
  render(<ContextUsage conversationId="one" active={false} version={1} onChanged={changed} />);
  await userEvent.click(await screen.findByText('上下文 20%'));
  expect(screen.getByText('当前占用为估算，暂无缓存实报。')).toBeVisible();
  expect(screen.queryByText('0%')).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: '立即压缩上下文' }));
  expect(await screen.findByText('上下文已压缩，原聊天记录保留。')).toBeVisible();
  expect(submissions).toHaveLength(1);
  expect(submissions[0]).toBeTruthy();
  expect(changed).toHaveBeenCalled();
});

it('shows a neutral empty ring and disables compaction until measurements exist', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ percentage: null, available: true }));
  render(<ContextUsage conversationId="empty" active={false} version={0} />);
  await userEvent.click(await screen.findByText('上下文 —'));
  expect(screen.getByText('暂无上下文占用')).toBeVisible();
  expect(screen.getByRole('button', { name: '立即压缩上下文' })).toBeDisabled();
  expect(screen.queryByText('缓存复用上下文')).not.toBeInTheDocument();
});

it('uses local estimate note rather than compaction copy when basis is last_model_input', async () => {
  vi.stubGlobal('fetch', async () => Response.json({
    basis: 'last_model_input', estimated: true, percentage: 25, input_tokens: 5000, working_window: 20000,
    cache_read_tokens: null, uncached_input_tokens: null, cache_hit_ratio: null,
    session_cache_requests: 1, session_cache_read_tokens: 8000, session_input_tokens: 10000,
    session_cache_hit_ratio: 80, last_input_tokens: 10000, last_cache_read_tokens: 8000,
    last_uncached_input_tokens: 2000, last_cache_hit_ratio: 80,
  }));
  render(<ContextUsage conversationId="local-est" active={false} version={1} />);
  await userEvent.click(await screen.findByText('上下文 25%'));
  expect(screen.getByText('最近一次请求缓存复用')).toBeVisible();
  expect(screen.getByText('最近一次新增输入')).toBeVisible();
  expect(screen.getByText('当前窗口占用为本地估算，未含本步缓存实报。')).toBeVisible();
  expect(screen.queryByText(/压缩后估算/)).not.toBeInTheDocument();
});

it('labels historical cache rows as latest request when current step did not report cache', async () => {
  vi.stubGlobal('fetch', async () => Response.json({
    basis: 'last_model_input', estimated: false, percentage: 35, input_tokens: 7000, working_window: 20000,
    cache_read_tokens: null, uncached_input_tokens: null, cache_hit_ratio: null,
    session_cache_requests: 1, session_cache_read_tokens: 2400, session_input_tokens: 3000,
    session_cache_hit_ratio: 80, last_input_tokens: 3000, last_cache_read_tokens: 2400,
    last_uncached_input_tokens: 600, last_cache_hit_ratio: 80,
  }));
  render(<ContextUsage conversationId="hist-cache" active={false} version={1} />);
  await userEvent.click(await screen.findByText('上下文 35%'));
  expect(screen.getByText('最近一次请求缓存复用')).toBeVisible();
  expect(screen.getByText('最近一次新增输入')).toBeVisible();
  expect(screen.queryByText('缓存复用上下文')).not.toBeInTheDocument();
  expect(screen.queryByText('本步新增输入')).not.toBeInTheDocument();
  expect(screen.queryByText(/估算/)).not.toBeInTheDocument();
});
