import '@testing-library/jest-dom/vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { ChangeSet } from '../../shared/types/types';
import { KnowledgeChangeSetCard } from '../knowledge/chatPlugin';
import { TurnView } from './thread/TurnView';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('keeps ChatShell and ThreadStore free from domain imports', () => {
  for (const name of ['ChatShell.tsx', 'thread/threadStore.ts']) {
    const path = resolve('src/features/chat', name);
    const source = ts.preProcessFile(readFileSync(path, 'utf8'), true, true);
    for (const imported of source.importedFiles) {
      expect(imported.fileName).not.toMatch(/(?:^|\/)(?:research|learning|knowledge)(?:\/|$)/);
    }
  }
});

it('groups consecutive process steps and splits them at an applied steer', () => {
  render(<MemoryRouter><TurnView anchor={null} onFork={async () => {}}
    forkBusy={false} turn={{ id: 'turn', status: 'completed', created_at: '', finished_at: null,
      outcome: {}, cancel_requested: false, stop_reason: null, items: [
      { id: 'one', kind: 'reasoning', content: '开始检查' },
      { id: 'two', kind: 'tool_call', name: 'ls', status: 'failed', result: '读取失败', capture: { image_url: '/api/runs/turn/captures/png' } },
      { id: 'steer', kind: 'steer', content: '换个目录' },
      { id: 'three', kind: 'reasoning', content: '检查新目录' },
    ] }} /></MemoryRouter>);
  fireEvent.click(screen.getByRole('button', { name: /1 个步骤.*1 项失败/ }));
  expect(screen.getByText('开始检查')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: /浏览工作区.*失败/ }));
  expect(screen.getByText('ls')).toBeVisible();
  expect(screen.getByText('读取失败')).toBeVisible();
  expect(screen.getByRole('link', { name: /查看浏览器截图/ })).toHaveAttribute('href', '/api/runs/turn/captures/png');
  expect(screen.getByText('换个目录')).toBeVisible();
  expect(screen.queryByText('检查新目录')).not.toBeInTheDocument();
  expect(screen.getByRole('link', { name: '任务详情' })).toHaveClass('border-transparent', 'h-7');
});

it('keeps the historical research goal and hides its empty assistant turn', () => {
  render(<MemoryRouter><TurnView anchor={null} onFork={async () => {}}
    forkBusy={false} turn={{ id: 'legacy', kind: 'research_start', status: 'completed', created_at: '', finished_at: null,
      outcome: {}, cancel_requested: false, stop_reason: null, items: [],
      user_message: { id: 'goal', run_id: 'legacy', role: 'user', content: '历史研发目标', created_at: '' },
    }} /></MemoryRouter>);
  expect(screen.getByText('历史研发目标')).toBeVisible();
  expect(screen.queryByText('研发助手')).not.toBeInTheDocument();
  expect(screen.queryByRole('link', { name: '任务详情' })).not.toBeInTheDocument();
});

it('shows pending tool output and resets copy feedback after 1.5 seconds', async () => {
  vi.useFakeTimers();
  const clipboard = vi.fn().mockResolvedValue(undefined);
  const previous = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: clipboard }, configurable: true });
  try {
    render(<MemoryRouter><TurnView anchor={null} onFork={async () => {}}
      forkBusy={false} turn={{ id: 'turn', status: 'running', created_at: '', finished_at: null,
        outcome: {}, cancel_requested: false, stop_reason: null, items: [
          { id: 'one', kind: 'tool_call', name: '核对参数', status: 'running' },
          { id: 'two', kind: 'tool_call', name: '读取日志', status: 'completed', result: '已读取日志' },
        ] }} /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: /思考中/ }));
    fireEvent.click(screen.getByRole('button', { name: /核对参数.*运行中/ }));
    expect(screen.getByText('等待工具返回…')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: /读取日志.*完成/ }));
    const copy = screen.getByRole('button', { name: '复制工具结果' });
    await act(async () => fireEvent.click(copy));
    expect(clipboard).toHaveBeenCalledWith('已读取日志');
    expect(copy.querySelector('.lucide-check')).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(1500));
    expect(copy.querySelector('.lucide-copy')).toBeInTheDocument();
    await act(async () => fireEvent.click(copy));
    cleanup();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
    if (previous) Object.defineProperty(navigator, 'clipboard', previous);
    else Reflect.deleteProperty(navigator, 'clipboard');
  }
});

it('routes drafts with structural impact through review and publishes only the non-impact revision', async () => {
  const fetch = vi.fn(async () => Response.json({ status: 'published' }));
  vi.stubGlobal('fetch', fetch);
  const draft: ChangeSet = {
    id: 'draft-18', root_id: 'turn', revision: 5, status: 'draft', operations: [],
    before: {}, differences: [], proactive: false, requires_impact_confirmation: true, impact_confirmed: false,
  };
  const published = vi.fn();
  const card = (value: ChangeSet) => <MemoryRouter><KnowledgeChangeSetCard draft={value} onPublished={published} /></MemoryRouter>;
  const { rerender } = render(card(draft));
  expect(screen.getByRole('link', { name: /前往审阅并确认影响/ })).toHaveAttribute('href', '/knowledge/reviews/draft-18');
  expect(screen.queryByRole('button', { name: '直接发布' })).not.toBeInTheDocument();
  expect(fetch).not.toHaveBeenCalled();
  rerender(card({ ...draft, requires_impact_confirmation: false }));
  fireEvent.click(screen.getByRole('button', { name: '直接发布' }));
  await waitFor(() => expect(published).toHaveBeenCalledWith('draft-18'));
  expect(fetch).toHaveBeenCalledWith('/api/changesets/draft-18/publish', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ expected_revision: 5 }),
  }));
});

it('formats same-year and cross-year timestamps and applies hover-reveal metadata classes', () => {
  const currentYear = new Date().getFullYear();
  const sameYearIso = new Date(currentYear, 9, 28, 15, 6).toISOString();
  const crossYearIso = new Date(currentYear - 1, 9, 28, 9, 5).toISOString();

  const { container } = render(<MemoryRouter><TurnView anchor={null} onFork={async () => {}} onEdit={async () => {}}
    forkBusy={false} turn={{
      id: 'turn-meta', status: 'completed', created_at: sameYearIso, finished_at: crossYearIso,
      outcome: {}, cancel_requested: false, stop_reason: null,
      user_message: { id: 'msg-u1', run_id: 'turn-meta', role: 'user', content: '用户提问', created_at: sameYearIso },
      items: [
        { id: 'steer-pending', kind: 'steer', status: 'pending', content: '排队追问', created_at: sameYearIso },
        { id: 'ans-1', kind: 'assistant_text', message_id: 'msg-a1', content: '助手正式回复' },
      ],
    }} /></MemoryRouter>);

  const userArticle = container.querySelector<HTMLElement>('article[data-message-id="msg-u1"]');
  expect(userArticle).not.toBeNull();
  expect(userArticle).toHaveClass('group');
  const userScope = within(userArticle!);
  const userTime = userScope.getByText('10月28日 15:06');
  expect(userTime).toHaveAttribute('datetime', sameYearIso);
  const userCopy = userScope.getByRole('button', { name: '复制消息' });
  const userEdit = userScope.getByRole('button', { name: '编辑并从此重发' });
  const userHoverWrap = userTime.parentElement;
  expect(userHoverWrap).not.toBeNull();
  expect(userHoverWrap).toContainElement(userCopy);
  expect(userHoverWrap).toContainElement(userEdit);
  expect(userHoverWrap).toHaveClass('opacity-0', 'group-hover:opacity-100', 'group-focus-within:opacity-100', 'max-md:opacity-100');
  expect(userHoverWrap).not.toHaveClass('pointer-events-none');

  const pendingArticle = container.querySelector<HTMLElement>('article[data-message-id="steer-pending"]');
  expect(pendingArticle).not.toBeNull();
  const pendingScope = within(pendingArticle!);
  const pendingNotice = pendingScope.getByText('等待当前步骤完成…');
  expect(pendingNotice).toBeVisible();
  expect(pendingNotice.closest('.opacity-0')).toBeNull();
  const pendingTime = pendingScope.getByText('10月28日 15:06');
  expect(pendingTime.parentElement).toHaveClass('opacity-0', 'group-hover:opacity-100', 'group-focus-within:opacity-100', 'max-md:opacity-100');

  const replyActions = screen.getByLabelText('回复操作');
  expect(replyActions.parentElement).toHaveClass('group/reply');
  const footerScope = within(replyActions);
  for (const control of [
    footerScope.getByRole('button', { name: '复制回复' }),
    footerScope.getByRole('button', { name: '分支到新聊天' }),
    footerScope.getByRole('link', { name: '任务详情' }),
  ]) {
    expect(control).not.toHaveClass('opacity-0');
    expect(control.closest('.opacity-0')).toBeNull();
  }
  const assistantTime = footerScope.getByText(`${currentYear - 1}年10月28日 09:05`);
  expect(assistantTime).toHaveAttribute('datetime', crossYearIso);
  expect(assistantTime).toHaveClass('opacity-0', 'group-hover/reply:opacity-100', 'group-focus-within/reply:opacity-100', 'max-md:opacity-100');
});
