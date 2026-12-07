import '@testing-library/jest-dom/vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
  render(<MemoryRouter><TurnView anchor={null} onOpenEvidence={() => {}} onFork={async () => {}}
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
  render(<MemoryRouter><TurnView anchor={null} onOpenEvidence={() => {}} onFork={async () => {}}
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
    render(<MemoryRouter><TurnView anchor={null} onOpenEvidence={() => {}} onFork={async () => {}}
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
