import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { LearningPage, type LearningTask } from './LearningPage';

const task: LearningTask = {
  id: 'one',
  conversation_id: 'chat',
  conversation_available: true,
  revision: 1,
  requirements_revision: 1,
  title: '事务隔离',
  goal: '掌握快照读取',
  scope: '',
  topic: '',
  mode: 'interactive',
  status: 'partial',
  auto_publish: false,
  units: [],
};

function show(path: string) {
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/learning/:taskId?" element={<LearningPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('allows resuming a partial task from its list card', async () => {
  let current = task;
  vi.stubGlobal('fetch', async (url: string, options?: RequestInit) => {
    if (url === '/api/learning-tasks/one/resume' && options?.method === 'POST') {
      if (JSON.parse(String(options.body)).expected_revision !== 1)
        return Response.json({}, { status: 409 });
      current = { ...task, status: 'active', revision: 2 };
      return Response.json(current);
    }
    return Response.json(url === '/api/learning-tasks' ? [current] : []);
  });
  show('/learning');
  fireEvent.click(await screen.findByRole('button',{name:'更多操作'}));
  fireEvent.click(await screen.findByRole('button', { name: '恢复' }));
  expect(await screen.findByRole('button', { name: '暂停' })).toBeVisible();
});

it('keeps the task editor available for a partial task', async () => {
  vi.stubGlobal('fetch', async (url: string) =>
    Response.json(url === '/api/learning-tasks/one' ? task : []),
  );
  show('/learning/one');
  expect(await screen.findByRole('button', { name: '继续任务' })).toBeEnabled();
  expect(screen.queryByText(/此任务已结束/)).not.toBeInTheDocument();
});

it('uses the refreshed revision after 409 and confines the deletion error to its dialog', async () => {
  let current: LearningTask | null = task;
  const revisions: number[] = [];
  vi.stubGlobal('fetch', async (url: string, options?: RequestInit) => {
    if (url === '/api/learning-tasks/one' && options?.method === 'DELETE') {
      const { expected_revision } = JSON.parse(String(options.body));
      revisions.push(expected_revision);
      if (expected_revision === 1) {
        current = { ...task, revision: 2, title: '更新后的事务任务' };
        return Response.json({ detail: '修订已变化' }, { status: 409 });
      }
      if (expected_revision !== 2) return Response.json({}, { status: 409 });
      current = null;
      return Response.json({ deleted: true });
    }
    return Response.json(url === '/api/learning-tasks' && current ? [current] : []);
  });
  show('/learning');
  fireEvent.click(await screen.findByRole('button',{name:'更多操作'}));
  fireEvent.click(await screen.findByRole('button', { name: '删除' }));
  const dialog = await screen.findByRole('dialog', { name: '删除学习任务' });
  fireEvent.click(within(dialog).getByRole('button', { name: '确认删除任务' }));
  expect(await within(dialog).findByText('修订已变化')).toBeVisible();
  expect(screen.getAllByText('修订已变化')).toHaveLength(1);
  expect(await within(dialog).findByText('更新后的事务任务')).toBeVisible();
  fireEvent.click(within(dialog).getByRole('button', { name: '确认删除任务' }));
  await waitFor(() => expect(dialog).not.toBeInTheDocument());
  expect(revisions).toEqual([1, 2]);
});

it('closes the detail deletion dialog if the refreshed task is gone', async () => {
  let removed = false;
  vi.stubGlobal('fetch', async (url: string, options?: RequestInit) => {
    if (url !== '/api/learning-tasks/one') return Response.json([]);
    if (options?.method === 'DELETE') {
      removed = true;
      return Response.json({ detail: '修订已变化' }, { status: 409 });
    }
    if (removed) return Response.json({ detail: '任务已删除' }, { status: 404 });
    return Response.json(task);
  });
  show('/learning/one');
  fireEvent.click(await screen.findByRole('button', { name: '删除' }));
  const dialog = await screen.findByRole('dialog', { name: '删除学习任务' });
  fireEvent.click(within(dialog).getByRole('button', { name: '确认删除任务' }));
  await waitFor(() => expect(dialog).not.toBeInTheDocument());
  expect(screen.queryByText('修订已变化')).not.toBeInTheDocument();
});

it.each([null, 'removed'])('已结束任务仍可查看要求，原对话 %s 已删除时不生成坏链', async (id) => {
  vi.stubGlobal('fetch', async (url: string) =>
    Response.json(
      url.endsWith('/one')
        ? {
            ...task,
            status: 'completed',
            conversation_id: id,
            conversation_available: false,
            configuration: { purpose: { value: '练习', source: { message_id: 'm' } } },
          }
        : url.includes('effective')
          ? { profiles: [], automatic: [], default: '' }
          : url.includes('profiles')
            ? {
                id: 'profile',
                content: '',
                source: { kind: 'manual' },
                revision: 1,
                task_id: 'one',
              }
            : [],
    ),
  );
  show('/learning/one?tab=profiles');
  expect(await screen.findByRole('tab', { name: '风格与要求', selected: true })).toBeVisible();
  expect(await screen.findByText('原对话已删除')).toBeVisible();
  expect(screen.queryByRole('link', { name: '查看真实对话来源' })).toBeNull();
  expect(document.querySelector('a[href="/chat/null"]')).toBeNull();
});

it('偏好标签替换任务创建动作', async () => {
  vi.stubGlobal('fetch', () => new Promise(()=>{}));
  show('/learning?tab=profiles');
  expect(screen.getByRole('tab', { name: '风格与偏好', selected: true })).toBeVisible();
  expect(screen.getByRole('link', { name: /管理读者替身/ })).toBeVisible();
  expect(screen.queryByText('在对话中新建学习')).toBeNull();
});
