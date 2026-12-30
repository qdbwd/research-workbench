import '@testing-library/jest-dom/vitest';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter } from 'react-router-dom';
import { PreferencesPage } from './PreferencesPage';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('opens memory editing on demand and requires a topic before saving display metadata', async () => {
  const row = {
    id: 'edit-on-demand', revision: 4, content: '数据库先讲事务', scope: 'global', topic: '',
    memory_slot: 'user', status: 'active', category: 'cognitive', source: { kind: 'manual' },
  };
  const writes: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (options?.method === 'PATCH') {
      const body = JSON.parse(String(options.body));
      writes.push(body);
      return Response.json({ ...row, ...body, revision: 5 });
    }
    if (url === '/api/memory-categories') return Response.json([{ id: 'coding', name: '编程' }]);
    return Response.json(url.startsWith('/api/memories?') ? [row] : []);
  }));
  render(<MemoryRouter><PreferencesPage /></MemoryRouter>);
  await screen.findByText(row.content);
  expect(screen.queryByRole('textbox', { name: /记忆正文|记忆内容 edit-on-demand/ })).not.toBeInTheDocument();
  const card = within(screen.getByRole('article'));
  await userEvent.click(card.getByRole('button', { name: '编辑' }));
  await userEvent.click(card.getByRole('combobox', { name: '展示类别' }));
  await userEvent.click(screen.getByRole('option', { name: '编程' }));
  await userEvent.click(card.getByRole('combobox', { name: '记忆槽位' }));
  await userEvent.click(screen.getByRole('option', { name: '环境与系统知识' }));
  await userEvent.click(card.getByRole('combobox', { name: '适用范围' }));
  await userEvent.click(screen.getByRole('option', { name: '指定主题' }));
  expect(card.getByRole('button', { name: '保存修改' })).toBeDisabled();
  await userEvent.type(card.getByRole('textbox', { name: /指定主题名称/ }), '数据库');
  await userEvent.click(card.getByRole('button', { name: '保存修改' }));
  expect(writes).toEqual([{
    expected_revision: 4, display_category_id: 'coding', memory_slot: 'system',
    scope: 'topic', topic: '数据库',
  }]);
});

it('confirms an inferred preference against its exact displayed revision', async () => {
  const calls: { url: string; body: unknown }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, options?: RequestInit) => {
      if (url === '/api/memory-categories') return Response.json([]);
      const row = {
        id: 'p1',
        revision: 2,
        content: '先给例子',
        scope: 'global',
        topic: '',
        status: 'pending',
        source: { kind: 'inferred' },
      };
      if (options?.method === 'PATCH') {
        calls.push({ url, body: JSON.parse(String(options.body)) });
        return Response.json({ ...row, revision: 3, status: 'active' });
      }
      return Response.json([row]);
    }),
  );
  render(
    <MemoryRouter>
      <PreferencesPage />
    </MemoryRouter>,
  );
  await userEvent.click(await screen.findByRole('button', { name: '确认生效' }));
  expect(calls).toEqual([
    { url: '/api/memories/p1', body: { expected_revision: 2, status: 'active' } },
  ]);
});

it('shows eligible reader links and preserves pending replace, merge, undo and reclassification', async () => {
  const base = { revision: 2, status: 'active', category: 'correction', memory_slot: 'user',
    scope: 'global', topic: '', source: { kind: 'manual' } };
  const rows = [
    { ...base, id: 'global', content: '全球用户纠偏' },
    { ...base, id: 'topic', content: '数据库用户纠偏', scope: 'topic', topic: '数据库' },
    { ...base, id: 'system', content: '系统纠偏', memory_slot: 'system' },
    { ...base, id: 'goal', content: '用户目标', category: 'goal' },
    { ...base, id: 'pending', content: '待确认纠偏', status: 'pending' },
    { ...base, id: 'merged', content: '合并过的记忆', source: { kind: 'manual', merged_from: [{ id: 'old', before_revision: 1 }] } },
    { ...base, id: 'failed', content: '分类失败的记忆', display_category_id: null,
      classification: { status: 'failed', error: 'model_disabled' } },
  ];
  const writes: { url: string; body: unknown }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (options?.method && options.method !== 'GET') {
      const body = JSON.parse(String(options.body));
      writes.push({ url, body });
      return Response.json(url.endsWith('/pending')
        ? { ...rows[4], status: 'active', revision: 3 } : {});
    }
    return Response.json(url.startsWith('/api/memories?') ? rows : []);
  }));
  render(<MemoryRouter><PreferencesPage /></MemoryRouter>);
  const card = (text: string) => within(screen.getByText(text).closest('article')!);
  await screen.findByText('全球用户纠偏');
  expect(screen.getByRole('link', { name: /学习风格与偏好/ })).toHaveAttribute('href', '/learning?tab=profiles');
  expect(card('全球用户纠偏').getByRole('link', { name: /自动注入读者画像/ })).toHaveAttribute('href', '/learning?tab=profiles');
  expect(card('数据库用户纠偏').getByRole('link', { name: /按主题注入读者画像/ })).toBeVisible();
  for (const text of ['系统纠偏', '用户目标', '待确认纠偏']) {
    expect(card(text).queryByRole('link', { name: /注入读者画像/ })).not.toBeInTheDocument();
  }
  await userEvent.click(screen.getByRole('checkbox', { name: '选择合并 global' }));
  expect(screen.getByRole('checkbox', { name: '选择合并 system' })).toBeDisabled();
  expect(screen.getByRole('checkbox', { name: '选择合并 topic' })).toBeDisabled();
  await userEvent.click(screen.getByRole('checkbox', { name: '选择合并 merged' }));
  expect(screen.getByText('已选 2 条兼容记忆准备合并')).toBeVisible();
  await userEvent.type(screen.getByRole('textbox', { name: '合并后的内容' }), '合并后的新正文');
  await userEvent.click(screen.getByRole('button', { name: '确认合并' }));
  await userEvent.click(card('待确认纠偏').getByRole('combobox', { name: '确认时取代' }));
  await userEvent.click(screen.getByRole('option', { name: '全球用户纠偏' }));
  await userEvent.click(card('待确认纠偏').getByRole('button', { name: '确认生效' }));
  await openMore(card('合并过的记忆'));
  await userEvent.click(card('合并过的记忆').getByRole('button', { name: '撤销合并' }));
  await userEvent.click(card('分类失败的记忆').getByRole('button', { name: '重新分类' }));
  expect(writes).toEqual([
    { url: '/api/memories/merge', body: { revisions: { global: 2, merged: 2 }, content: '合并后的新正文' } },
    { url: '/api/memories/pending', body: { expected_revision: 2, status: 'active', supersedes_id: 'global' } },
    { url: '/api/memories/merged/undo-merge', body: { expected_revision: 2 } },
    { url: '/api/memories/failed/classify', body: { expected_revision: 2, request_key: expect.any(String) } },
  ]);
});

it('shows genuine evidence and restores the chosen immutable revision', async () => {
  const writes: { url: string; body: unknown }[] = [];
  const row = {
    id: 'm1',
    revision: 3,
    content: '现在偏好例子',
    category: 'cognitive',
    scope: 'global',
    topic: '',
    status: 'active',
    source: { kind: 'manual' },
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, options?: RequestInit) => {
      if (url === '/api/memory-categories') return Response.json([]);
      if (options?.method === 'POST') {
        writes.push({ url, body: JSON.parse(String(options.body)) });
        return Response.json(row);
      }
      if (url.endsWith('/history'))
        return Response.json([{ ...row, revision: 1, content: '以前先讲原理' }, row]);
      if (url === '/api/memories/m1')
        return Response.json({
          ...row,
          evidence: [
            {
              id: 'e1',
              quote: '我的习惯是先看例子',
              kind: 'explicit',
              context_key: 'conversation:c1',
            },
          ],
        });
      return Response.json([row]);
    }),
  );
  render(
    <MemoryRouter>
      <PreferencesPage />
    </MemoryRouter>,
  );
  await userEvent.click(await screen.findByRole('button', { name: '来源与修订' }));
  expect(await screen.findByText(/^我的习惯是先看例子/)).toBeInTheDocument();
  expect(screen.getByRole('link', { name: /来源对话/ })).toHaveAttribute('href', '/chat/c1');
  await userEvent.click(await screen.findByRole('button', { name: '恢复 r1' }));
  expect(writes).toEqual([
    { url: '/api/memories/m1/rollback', body: { expected_revision: 3, target_revision: 1 } },
  ]);
});

it('preserves the current form and displays a conflicting revision error', async () => {
  const row = {
    id: 'm2',
    revision: 4,
    content: '我是后端开发者',
    category: 'background',
    scope: 'global',
    topic: '',
    status: 'active',
    source: { kind: 'manual' },
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, options?: RequestInit) =>
      url === '/api/memory-categories'
        ? Response.json([])
        : options?.method === 'PATCH'
          ? Response.json({ detail: '修订已变化，请刷新后重试' }, { status: 409 })
          : Response.json([row]),
    ),
  );
  render(
    <MemoryRouter>
      <PreferencesPage />
    </MemoryRouter>,
  );
  await userEvent.click(await screen.findByRole('button', { name: '编辑' }));
  const input = screen.getByRole('textbox', { name: '记忆正文 m2' });
  await userEvent.clear(input);
  await userEvent.type(input, '我现在做产品开发');
  await openMore(screen);
  for (const name of ['停用', '固定', '锁定', '移入回收站']) {
    expect(screen.getByRole('button', { name })).toBeDisabled();
  }
  await userEvent.click(screen.getByRole('button', { name: '保存修改' }));
  expect(await screen.findByText('修订已变化，请刷新后重试')).toBeInTheDocument();
  expect(input).toHaveValue('我现在做产品开发');
  expect(screen.getByRole('button', { name: '放弃本地修改并重新加载' })).toBeEnabled();
});

it('keeps a collapsed dirty card recoverable when another card opens', async () => {
  const base = {
    revision: 1, scope: 'global', topic: '', status: 'active', source: { kind: 'manual' },
  };
  const second = { ...base, id: 'b', content: '第二条记忆' };
  let first = { ...base, id: 'a', content: '第一条记忆' };
  const mock = vi.fn(async (url: string) => {
    if (url === '/api/memories/a') return Response.json(first);
    if (url.startsWith('/api/memories?')) return Response.json([first, second]);
    return Response.json([]);
  });
  vi.stubGlobal('fetch', mock);
  render(<MemoryRouter><PreferencesPage /></MemoryRouter>);
  const a = within((await screen.findByText(first.content)).closest('article')!);
  const b = within(screen.getByText(second.content).closest('article')!);
  await userEvent.click(a.getByRole('button', { name: '编辑' }));
  await userEvent.type(a.getByRole('textbox', { name: '记忆正文 a' }), '的本地草稿');
  await userEvent.click(b.getByRole('button', { name: '编辑' }));
  expect(a.queryByRole('textbox')).not.toBeInTheDocument();
  expect(a.getByText(/未保存的修改/)).toBeVisible();
  expect(a.getByRole('button', { name: '放弃本地修改并重新加载' })).toBeEnabled();
  await openMore(a);
  expect(a.getByRole('button', { name: '停用' })).toBeDisabled();

  first = { ...first, revision: 2, content: '服务器更新的第一条记忆' };
  await userEvent.click(a.getByRole('button', { name: '继续编辑' }));
  expect(a.getByRole('textbox', { name: '记忆正文 a' })).toHaveValue('第一条记忆的本地草稿');
  await userEvent.click(b.getByRole('button', { name: '编辑' }));
  await userEvent.click(a.getByRole('button', { name: '放弃本地修改并重新加载' }));
  expect(await a.findByText(first.content)).toBeVisible();
  expect(a.queryByRole('button', { name: '继续编辑' })).not.toBeInTheDocument();
  await openMore(a);
  for (const name of ['停用', '固定', '锁定', '移入回收站']) {
    expect(a.getByRole('button', { name })).toBeEnabled();
  }
  expect(a.getByRole('checkbox', { name: '选择合并 a' })).toBeEnabled();
});

it('offers a revision refresh without a discard action after a quick write conflicts', async () => {
  const row = {
    id: 'quick', revision: 1, content: '快捷操作的原文', scope: 'global', topic: '',
    status: 'active', source: { kind: 'manual' },
  };
  const latest = { ...row, revision: 2, content: '最新记忆正文' };
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (options?.method === 'PATCH') return Response.json({ detail: '记忆修订已变化' }, { status: 409 });
    if (url === '/api/memories/quick') return Response.json(latest);
    if (url.startsWith('/api/memories?')) return Response.json([row]);
    return Response.json([]);
  }));
  render(<MemoryRouter><PreferencesPage /></MemoryRouter>);
  const card = within((await screen.findByText(row.content)).closest('article')!);
  await openMore(card);
  await userEvent.click(card.getByRole('button', { name: '停用' }));
  expect(await card.findByText('服务器已有新修订，请刷新后再操作')).toBeVisible();
  expect(card.queryByRole('button', { name: '放弃本地修改并重新加载' })).not.toBeInTheDocument();
  await userEvent.click(card.getByRole('button', { name: '重新加载最新修订' }));
  expect(await card.findByText(latest.content)).toBeVisible();
  await openMore(card);
  expect(card.getByRole('button', { name: '停用' })).toBeEnabled();
});

it('saves text with automatic classification by default and permits an explicit category', async () => {
  const calls: unknown[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, options?: RequestInit) => {
      if (url === '/api/memory-categories')
        return Response.json([{ id: 'coding', name: '编程', revision: 1, memory_count: 0 }]);
      if (options?.method === 'POST') {
        calls.push(JSON.parse(String(options.body)));
        return Response.json({ id: 'saved' });
      }
      return Response.json([]);
    }),
  );
  render(
    <MemoryRouter>
      <PreferencesPage />
    </MemoryRouter>,
  );
  expect(screen.queryByRole('textbox', { name: '记忆内容' })).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: '新增记忆' }));
  const dialog = within(screen.getByRole('dialog', { name: '新增长期记忆' }));
  const content = dialog.getByLabelText('记忆内容');
  const choice = dialog.getByLabelText('展示类别（留空可自动分类）');
  expect(choice).toHaveTextContent('自动分类');
  await userEvent.type(content, '请用 Python 举例');
  await userEvent.click(dialog.getByRole('button', { name: '保存新增' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  await userEvent.click(screen.getByRole('button', { name: '新增记忆' }));
  const reopened = within(screen.getByRole('dialog', { name: '新增长期记忆' }));
  expect(reopened.getByLabelText('记忆内容')).toHaveValue('');
  await userEvent.type(reopened.getByLabelText('记忆内容'), '说明示例的输入输出');
  await userEvent.click(reopened.getByLabelText('展示类别（留空可自动分类）'));
  await userEvent.click(screen.getByRole('option', { name: '编程' }));
  await userEvent.click(reopened.getByRole('button', { name: '保存新增' }));
  expect(calls).toEqual([
    {
      content: '请用 Python 举例',
      display_category_id: null,
      memory_slot: 'user',
      scope: 'global',
      topic: '',
    },
    {
      content: '说明示例的输入输出',
      display_category_id: 'coding',
      memory_slot: 'user',
      scope: 'global',
      topic: '',
    },
  ]);
});

it('changes only the display category and never sends confirmation or semantic fields', async () => {
  let row = {
    id: 'm3',
    revision: 3,
    content: '后台任务应保持进度',
    scope: 'global',
    topic: '',
    status: 'active',
    category: 'goal',
    display_category_id: null as string | null,
    classification: { status: 'unclassified', source: 'model', error: 'model_disabled' },
    source: { kind: 'manual' },
  };
  const writes: unknown[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, options?: RequestInit) => {
      if (url === '/api/memory-categories')
        return Response.json([{ id: 'coding', name: '编程', revision: 1, memory_count: 0 }]);
      if (options?.method === 'PATCH') {
        const body = JSON.parse(String(options.body));
        writes.push(body);
        row = { ...row, display_category_id: body.display_category_id, revision: 4 };
        return Response.json(row);
      }
      return Response.json([row]);
    }),
  );
  render(
    <MemoryRouter>
      <PreferencesPage />
    </MemoryRouter>,
  );
  await userEvent.click(await screen.findByRole('button', { name: '编辑' }));
  const card = within(screen.getByRole('article'));
  expect(card.getByRole('button', { name: '保存修改' })).toBeDisabled();
  expect(card.getByText(/模型调用已关闭/)).toBeInTheDocument();
  await userEvent.click(card.getByLabelText('展示类别'));
  await userEvent.click(screen.getByRole('option', { name: '编程' }));
  await openMore(card);
  expect(card.getByRole('button', { name: '停用' })).toBeDisabled();
  await userEvent.click(card.getByRole('button', { name: '保存修改' }));
  expect(writes).toEqual([{ expected_revision: 3, display_category_id: 'coding' }]);
  await waitFor(() => expect(card.queryByRole('button', { name: '保存修改' })).not.toBeInTheDocument());
});

it('preserves a local draft when category management refreshes a newer memory revision', async () => {
  let row = {
    id: 'm4',
    revision: 1,
    content: '保留原文',
    scope: 'global',
    topic: '',
    status: 'active',
    display_category_id: null as string | null,
    source: { kind: 'manual' },
  };
  const writes: unknown[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, options?: RequestInit) => {
      if (url === '/api/memory-categories') {
        if (options?.method === 'POST') {
          row = { ...row, revision: 2, display_category_id: 'coding' };
          return Response.json({ id: 'coding' });
        }
        return Response.json([{ id: 'coding', name: '编程', revision: 1, memory_count: 1 }]);
      }
      if (options?.method === 'PATCH') {
        writes.push(JSON.parse(String(options.body)));
        return Response.json({ detail: '记忆修订已变化' }, { status: 409 });
      }
      return Response.json(url === '/api/memories/m4' ? row : [row]);
    }),
  );
  render(
    <MemoryRouter>
      <PreferencesPage />
    </MemoryRouter>,
  );
  await userEvent.click(await screen.findByRole('button', { name: '编辑' }));
  const field = screen.getByLabelText('记忆正文 m4');
  await userEvent.clear(field);
  await userEvent.type(field, '尚未保存的原文修改');
  await userEvent.click(screen.getByRole('button', { name: '管理类别' }));
  const manager = within(await screen.findByRole('dialog', { name: '管理记忆类别' }));
  await userEvent.type(manager.getByLabelText('新类别名称'), '新类别');
  await userEvent.click(manager.getByRole('button', { name: '新增类别' }));
  await waitFor(() => expect(manager.getByLabelText('新类别名称')).toHaveValue(''));
  await userEvent.click(manager.getByRole('button', { name: '关闭管理记忆类别' }));
  expect(field).toHaveValue('尚未保存的原文修改');
  expect(await screen.findByText(/服务器已有新修订/)).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: '保存修改' }));
  expect(writes).toEqual([{ expected_revision: 1, content: '尚未保存的原文修改' }]);
  expect(await screen.findByText('记忆修订已变化')).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: '放弃本地修改并重新加载' }));
  await waitFor(() => expect(field).toHaveValue('保留原文'));
});

async function openMore(container: Pick<typeof screen,'getByRole'>) {
  const more=container.getByRole('button',{name:'更多操作'});
  if(more.getAttribute('aria-expanded')!=='true') await userEvent.click(more);
}
const evolutionSettings = {
  revision: 2,
  auto_review_enabled: true,
  memory_auto_write: true,
  user_slot_char_limit: 2400,
  system_slot_char_limit: 3600,
  daily_used: 2,
  daily_budget_requests: 20,
  daily_remaining: 18,
  slots: {
    user: { character_count: 420, entry_count: 1, char_limit: 2400 },
    system: { character_count: 117, entry_count: 1, char_limit: 3600 },
  },
};

it('filters the two slots, shows capacity and applies protection against displayed revisions', async () => {
  const userRow = {
    id: 'user-row',
    content: '先给示例',
    revision: 1,
    scope: 'global',
    topic: '',
    status: 'active',
    source: { kind: 'manual' },
    memory_slot: 'user',
  };
  let systemRow = {
    ...userRow,
    id: 'system-row',
    content: '测试使用隔离库',
    memory_slot: 'system',
    protection_level: 'locked',
  };
  const writes: unknown[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, options?: RequestInit) => {
      if (url === '/api/evolution/settings') return Response.json(evolutionSettings);
      if (url === '/api/memory-categories') return Response.json([]);
      if (options?.method === 'PATCH') {
        const body = JSON.parse(String(options.body));
        writes.push(body);
        systemRow = {
          ...systemRow,
          protection_level: body.protection_level,
          revision: systemRow.revision + 1,
        };
        return Response.json(systemRow);
      }
      return Response.json(url.startsWith('/api/memories?') ? [userRow, systemRow] : []);
    }),
  );
  render(
    <MemoryRouter>
      <PreferencesPage />
    </MemoryRouter>,
  );
  expect(await screen.findByText(/420 \/ 2400 字/)).toBeInTheDocument();
  expect(screen.getByRole('progressbar', { name: '环境与系统知识容量' })).toHaveAttribute(
    'aria-valuenow',
    '117',
  );
  expect(screen.getByRole('progressbar', { name: '环境与系统知识容量' }).closest('button')).toBeNull();
  await userEvent.click(screen.getByRole('button', { name: '环境与系统知识（system）' }));
  expect(screen.queryByText('先给示例')).not.toBeInTheDocument();
  expect(screen.getByText('测试使用隔离库')).toBeVisible();
  expect(screen.getByRole('button', { name: '编辑' })).toBeDisabled();
  await openMore(screen);
  expect(screen.getByRole('button', { name: '移入回收站' })).toBeDisabled();
  expect(screen.getByText(/请先解锁/)).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: '解锁记忆' }));
  await waitFor(() => expect(screen.getByRole('button', { name: '编辑' })).toBeEnabled());
  await openMore(screen);
  await userEvent.click(screen.getByRole('button', { name: '固定' }));
  expect(await screen.findByText(/已固定/)).toBeInTheDocument();
  expect(writes).toEqual([
    { expected_revision: 1, protection_level: 'normal' },
    { expected_revision: 2, protection_level: 'pinned' },
  ]);
});

it('keeps settings input on a conflict and sends the optimistic revision', async () => {
  const writes: unknown[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, options?: RequestInit) => {
      if (options?.method === 'PATCH') {
        writes.push(JSON.parse(String(options.body)));
        return Response.json({ detail: '自进化设置已变化，请刷新后再保存' }, { status: 409 });
      }
      return Response.json(url === '/api/evolution/settings' ? evolutionSettings : []);
    }),
  );
  render(
    <MemoryRouter>
      <PreferencesPage />
    </MemoryRouter>,
  );
  expect(await screen.findByText(/剩余 18 次/)).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: '自进化设置' }));
  const toggle = screen.getByRole('switch', { name: '自动后台复盘' });
  await userEvent.click(toggle);
  await userEvent.click(screen.getByRole('button', { name: '保存自进化设置' }));
  expect(await screen.findByText(/自进化设置已变化/)).toBeInTheDocument();
  expect(toggle).toHaveAttribute('aria-checked', 'false');
  expect(writes).toEqual([
    {
      expected_revision: 2,
      auto_review_enabled: false,
      memory_auto_write: true,
      skill_auto_write: true,
      user_slot_char_limit: 2400,
      system_slot_char_limit: 3600,
      review_turn_threshold: 6,
      skill_tool_threshold: 8,
      curator_stale_days: 30,
      daily_budget_requests: 20,
    },
  ]);
});

it('approves, rejects and rolls back individual Journey changes and renders a conflict', async () => {
  const base = {
    action: 'update',
    conversation_id: 'review-chat',
    review_state: 'pending_review',
    created_at: '2026-11-25T02:00:00Z',
    evidence_refs: { quote: '用户原话' },
    security_scan_result: { reasons: [] },
  };
  let changes = [
    {
      ...base,
      id: 'accept',
      diff_summary: {
        before: { content: '先讲定义' },
        after: { content: '先举例', category: 'preference' },
      },
    },
    { ...base, id: 'decline', diff_summary: { before: {}, after: { content: '不接受的草稿' } } },
    {
      ...base,
      id: 'conflict',
      review_state: 'applied',
      diff_summary: { before: {}, after: { content: '已经再次编辑' } },
    },
  ];
  const writes: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, options?: RequestInit) => {
      if (url === '/api/evolution/settings') return Response.json(evolutionSettings);
      if (options?.method === 'POST') {
        writes.push(url);
        const [, id, action] = url.match(/changes\/([^/]+)\/([^/]+)$/)!;
        if (id === 'conflict')
          return Response.json({ detail: '目标记忆修订已变化，请刷新后再回滚' }, { status: 409 });
        const resolved: Record<string, string> = {
          approve: 'approved',
          reject: 'rejected',
          rollback: 'rolled_back',
        };
        const next = resolved[action];
        changes = changes.map((change) =>
          change.id === id ? { ...change, review_state: next } : change,
        );
        return Response.json({});
      }
      return Response.json(url.startsWith('/api/evolution/changes') ? changes : []);
    }),
  );
  render(
    <MemoryRouter>
      <PreferencesPage />
    </MemoryRouter>,
  );
  await userEvent.click(screen.getByRole('button', { name: /复盘中心/ }));
  const approved = within((await screen.findByText('先举例')).closest('article')!);
  const rejected = within(screen.getByText('不接受的草稿').closest('article')!);
  const conflict = within(screen.getByText('已经再次编辑').closest('article')!);
  expect(approved.getByRole('link', { name: '来源会话' })).toHaveAttribute(
    'href',
    '/chat/review-chat',
  );
  expect(approved.getByText('先讲定义')).toBeInTheDocument();
  expect(approved.getByText('表达偏好')).toBeInTheDocument();
  await userEvent.click(approved.getByRole('button', { name: '批准并应用' }));
  await userEvent.click(await approved.findByRole('button', { name: '单项回滚' }));
  expect(await approved.findByText('已回滚')).toBeInTheDocument();
  await userEvent.click(rejected.getByRole('button', { name: '驳回建议' }));
  expect(await rejected.findByText('已驳回')).toBeInTheDocument();
  await userEvent.click(conflict.getByRole('button', { name: '单项回滚' }));
  expect(await conflict.findByText(/目标记忆修订已变化/)).toBeInTheDocument();
  expect(writes).toEqual([
    '/api/evolution/changes/accept/approve',
    '/api/evolution/changes/accept/rollback',
    '/api/evolution/changes/decline/reject',
    '/api/evolution/changes/conflict/rollback',
  ]);
});

it('starts a manual review for the selected conversation and opens its activity', async () => {
  const writes: unknown[] = [];
  const job = { id: 'job', run_id: 'run', status: 'pending', conversation_id: 'c1' };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, options?: RequestInit) => {
      if (url === '/api/evolution/settings') return Response.json(evolutionSettings);
      if (url === '/api/conversations')
        return Response.json([{ id: 'c1', title: '已有会话' }]);
      if (url === '/api/evolution/reviews') {
        writes.push(JSON.parse(String(options?.body)));
        return Response.json(job, { status: 202 });
      }
      return Response.json(url.startsWith('/api/evolution/jobs?') ? [job] : []);
    }),
  );
  render(
    <MemoryRouter>
      <PreferencesPage />
    </MemoryRouter>,
  );
  await userEvent.click(screen.getByRole('button', { name: '立即复盘' }));
  await userEvent.click(await screen.findByRole('combobox', { name: '复盘会话' }));
  await userEvent.click(await screen.findByRole('option', { name: '已有会话' }));
  await userEvent.type(screen.getByLabelText('关注点（可选）'), '只看长期设置');
  await userEvent.click(screen.getByRole('button', { name: '发起复盘' }));
  expect(await screen.findByText('排队中')).toBeInTheDocument();
  expect(writes).toEqual([
    {
      conversation_id: 'c1',
      focus_hint: '只看长期设置',
      job_type: 'memory_review',
      request_key: expect.any(String),
    },
  ]);
});

it('keeps Journey cards and actions usable when audit metadata is empty or missing', async () => {
  const base = {
    action: 'update',
    conversation_id: null,
    review_state: 'pending_review',
    created_at: '2026-11-25T02:00:00Z',
  };
  const changes = [
    { ...base, id: 'empty', diff_summary: {}, evidence_refs: {}, security_scan_result: {} },
    { ...base, id: 'missing' },
    { ...base, id: 'null', diff_summary: null, evidence_refs: null, security_scan_result: null },
    { ...base, id: 'unchanged', diff_summary: { before: { content: '相同正文' }, after: { content: '相同正文' } } },
    { ...base, id: 'unrenderable', diff_summary: { after: { audit: '只有审计元数据' } } },
  ];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      Response.json(url.startsWith('/api/evolution/changes') ? changes : []),
    ),
  );
  render(
    <MemoryRouter>
      <PreferencesPage />
    </MemoryRouter>,
  );
  await userEvent.click(screen.getByRole('button', { name: /复盘中心/ }));
  const cards = await screen.findAllByRole('article');
  expect(cards).toHaveLength(5);
  for (const card of cards) expect(within(card).getByText('待审核')).toBeInTheDocument();
  expect(screen.getAllByRole('button', { name: '批准并应用' })).toHaveLength(5);
  expect(screen.queryByText('修改前')).not.toBeInTheDocument();
  expect(screen.queryByRole('heading', { name: /改动内容对比/ })).not.toBeInTheDocument();
});

it('clears a mismatched selected job when the review deep link changes kind', async () => {
  const job = {
    id: 'memory-job', job_type: 'memory_review', status: 'completed',
    conversation_title: '记忆复盘样例', run_id: 'memory-run',
  };
  vi.stubGlobal('fetch', vi.fn(async (url: string) =>
    Response.json(url.startsWith('/api/evolution/jobs?') ? [job] : [])));
  render(<MemoryRouter initialEntries={['/memories?tab=review&kind=memory']}>
    <Link to="/memories?tab=review&kind=skill">从技能页查看复盘</Link>
    <Link to="/memories?tab=review&kind=memory">从记忆页查看复盘</Link>
    <PreferencesPage />
  </MemoryRouter>);
  await userEvent.click(await screen.findByRole('button', { name: '记忆复盘样例' }));
  expect(screen.getByRole('button', { name: '查看全部变更' })).toBeVisible();
  await userEvent.click(screen.getByRole('link', { name: '从技能页查看复盘' }));
  expect(await screen.findByText('暂无近期复盘任务')).toBeVisible();
  expect(screen.getByRole('combobox', { name: '变更状态' })).toBeDisabled();
  expect(screen.queryByText(/可切换上方状态筛选/)).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole('link', { name: '从记忆页查看复盘' }));
  expect(await screen.findByRole('button', { name: '记忆复盘样例' })).toHaveAttribute('aria-pressed', 'false');
  expect(screen.queryByRole('button', { name: '查看全部变更' })).not.toBeInTheDocument();
});

it('scopes review jobs and status filters while keeping curator history and actions independent', async () => {
  const base = { target_kind: 'memory', action: 'update', conversation_id: null,
    created_at: '2026-12-02T00:00:00Z', review_state: 'pending_review' };
  let items = [
    { ...base, id: 'normal', job_id: 'review', job_type: 'memory_review',
      diff_summary: { reason: '一次复盘建议' } },
    { ...base, id: 'security', job_id: 'review', job_type: 'memory_review', review_state: 'rejected',
      security_scan_result: { reasons: ['安全扫描已拦截'] } },
    { ...base, id: 'curator-new', job_id: 'curator-now', job_type: 'curator', run_id: 'curator-run',
      diff_summary: { reason: '本次整理建议' } },
    { ...base, id: 'curator-old', job_id: 'curator-old', job_type: 'curator',
      diff_summary: { reason: '较早整理待审' } },
    { ...base, id: 'curator-history', job_id: '', job_type: 'curator', review_state: 'approved',
      diff_summary: { reason: '已清理任务的整理历史' } },
  ];
  const jobs = [
    { id: 'review', job_type: 'memory_review', conversation_title: '数据库复盘', status: 'running', run_id: 'review-run' },
    { id: 'failed-review', job_type: 'skill_review', conversation_title: '工具复盘', status: 'failed',
      run_id: 'failed-run', error_message: '复盘结构校验失败' },
    { id: 'curator-now', job_type: 'curator', conversation_title: '整理任务标题', status: 'completed', run_id: 'curator-run' },
  ];
  const requests: string[] = [];
  const writes: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    requests.push(url);
    if (options?.method === 'POST') {
      writes.push(url);
      if (url === '/api/runs/review-run/cancel') {
        jobs[0].status = 'cancelled';
      } else {
        const [, id, action] = url.match(/changes\/([^/]+)\/([^/]+)$/)!;
        const resolved: Record<string, string> = { approve: 'approved', reject: 'rejected', rollback: 'rolled_back' };
        items = items.map(item => item.id === id ? { ...item, review_state: resolved[action] } : item);
      }
      return Response.json({});
    }
    const { pathname, searchParams } = new URL(url, 'http://test.local');
    if (pathname === '/api/evolution/jobs') return Response.json(jobs);
    if (pathname === '/api/evolution/curator/preview') return Response.json({ items: [], due: true });
    if (pathname !== '/api/evolution/changes') return Response.json([]);
    return Response.json(items.filter(item =>
      (!searchParams.has('job_id') || searchParams.get('job_id') === item.job_id)
      && (!searchParams.has('review_state') || searchParams.get('review_state') === item.review_state)));
  }));
  const { container } = render(<MemoryRouter><PreferencesPage /></MemoryRouter>);
  const review = screen.getByRole('button', { name: '复盘中心' });
  const curator = screen.getByRole('button', { name: '周期整理' });
  await waitFor(() => {
    expect(review.querySelector('[data-pending-count]')).toHaveTextContent('1');
    expect(curator.querySelector('[data-pending-count]')).toHaveTextContent('2');
  });
  const selectState = async (name: RegExp) => {
    await userEvent.click(screen.getByRole('combobox', { name: '变更状态' }));
    expect(screen.getAllByRole('option')).toHaveLength(5);
    await userEvent.click(screen.getByRole('option', { name }));
  };
  await userEvent.click(review);
  await userEvent.click(await screen.findByRole('button', { name: '数据库复盘' }));
  await screen.findByText(/正在查看/);
  expect(screen.getByText('一次复盘建议')).toBeVisible();
  expect(screen.queryByText(/本次整理建议|整理任务标题/)).not.toBeInTheDocument();
  expect(screen.getByText('复盘结构校验失败')).toBeVisible();
  await selectState(/^已驳回/);
  expect(screen.getByText('安全扫描已拦截')).toBeVisible();
  await userEvent.click(screen.getByRole('button', { name: '取消复盘' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: '取消复盘' })).not.toBeInTheDocument());
  await userEvent.click(screen.getByRole('button', { name: '技能补丁' }));
  expect(screen.queryByRole('button', { name: '查看全部变更' })).not.toBeInTheDocument();
  expect(requests.some(url => url.includes('exclude_job_type=curator') && url.includes('job_id=review'))).toBe(true);
  expect(requests.some(url => url.startsWith('/api/evolution/jobs?exclude_job_type=curator'))).toBe(true);

  await userEvent.click(curator);
  expect(await screen.findByText('较早整理待审')).toBeVisible();
  expect(screen.getByRole('combobox', { name: '变更状态' })).toHaveTextContent('状态：待审核 (2)');
  expect(screen.queryByText('一次复盘建议')).not.toBeInTheDocument();
  expect(screen.getByRole('link', { name: '所属整理任务' })).toHaveAttribute('href', '/runs/curator-run');
  const newCard = within(screen.getByText('本次整理建议').closest('article')!);
  await userEvent.click(newCard.getByRole('button', { name: '批准并应用' }));
  await userEvent.click(within(screen.getByText('较早整理待审').closest('article')!).getByRole('button', { name: '驳回建议' }));
  await waitFor(() => expect(curator.querySelector('[data-pending-count]')).toBeNull());
  expect(review.querySelector('[data-pending-count]')).toHaveTextContent('1');
  await selectState(/^已应用/);
  expect(screen.getByText('已清理任务的整理历史')).toBeVisible();
  await userEvent.click(within(screen.getByText('本次整理建议').closest('article')!).getByRole('button', { name: '单项回滚' }));
  await selectState(/^已回滚/);
  expect(await screen.findByText('本次整理建议')).toBeVisible();
  await selectState(/^已驳回/);
  expect(screen.getByText('较早整理待审')).toBeVisible();
  await selectState(/^全部/);
  expect(screen.getByText('已清理任务的整理历史')).toBeVisible();
  expect(writes).toEqual([
    '/api/runs/review-run/cancel', '/api/evolution/changes/curator-new/approve',
    '/api/evolution/changes/curator-old/reject', '/api/evolution/changes/curator-new/rollback',
  ]);
  expect(container.querySelector('select, details, button [role="progressbar"]')).toBeNull();
});

it('defaults to memory list, deep-links to skill review, and runs zero-model Curator in the unified center', async () => {
  let reviewState = 'pending_review';
  const curatorWrites: unknown[] = [];
  const requestedUrls: string[] = [];
  const skillChange = {
    id: 'skill-change-1',
    target_kind: 'skill',
    target_id: 'deep-research',
    action: 'patch',
    conversation_id: 'source-chat',
    created_at: '2026-11-28T05:00:00Z',
    diff_summary: { unified_diff: '--- SKILL.md\n+++ SKILL.md\n-原方法\n+新的方法' },
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, options?: RequestInit) => {
      requestedUrls.push(url);
      if (url === '/api/evolution/settings') return Response.json(evolutionSettings);
      if (url.endsWith('/approve')) {
        reviewState = 'approved';
        return Response.json({});
      }
      if (url.endsWith('/rollback'))
        return Response.json({ detail: '技能修订已变化，请刷新后再操作' }, { status: 409 });
      if (url === '/api/evolution/curator/preview')
        return Response.json({
          items: [
            {
              target_kind: 'skill',
              target_id: 'example',
              label: '可复查方法',
              action: 'archive',
              reason_code: 'skill_stale',
              telemetry: {
                load_count: 5,
                success_run_count: 4,
                failed_run_count: 1,
                correction_count: 1,
                last_used_at: '2026-11-24T12:00:00Z',
              },
            },
          ],
          due: true,
        });
      if (url === '/api/evolution/curator') {
        curatorWrites.push(JSON.parse(String(options?.body)));
        return Response.json({ id: 'curator-job', status: 'pending' }, { status: 202 });
      }
      if (url.includes('/api/evolution/jobs'))
        return Response.json([
          {
            id: 'curator-job',
            run_id: 'run-curator',
            job_type: 'skill_review',
            conversation_id: 'source-chat',
            status: 'completed',
          },
        ]);
      if (url.startsWith('/api/evolution/changes'))
        return Response.json([{ ...skillChange, review_state: reviewState }]);
      return Response.json([]);
    }),
  );

  // 默认进入记忆清单
  const { unmount } = render(
    <MemoryRouter initialEntries={['/memories']}>
      <PreferencesPage />
    </MemoryRouter>,
  );
  expect(screen.getByRole('button', { name: '记忆清单' })).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByRole('button', { name: '新增记忆' })).toBeVisible();
  unmount();

  // 从技能页轻入口直达 ?tab=review&kind=skill
  render(
    <MemoryRouter initialEntries={['/memories?tab=review&kind=skill']}>
      <PreferencesPage />
    </MemoryRouter>,
  );
  expect(screen.getByRole('button', { name: /复盘中心/ })).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByRole('button', { name: '技能补丁' })).toHaveAttribute('aria-pressed', 'true');
  expect(await screen.findByText('+新的方法')).toHaveClass('bg-[#eef5f2]');
  expect(screen.getByText('-原方法')).toHaveClass('bg-[#fbeae8]');
  expect(screen.getByRole('link', { name: '任务详情' })).toHaveAttribute(
    'href',
    '/runs/run-curator',
  );
  await userEvent.click(screen.getByRole('button', { name: '批准并应用' }));
  await userEvent.click(await screen.findByRole('button', { name: '单项回滚' }));
  expect(await screen.findByText(/技能修订已变化/)).toBeInTheDocument();

  // 切换到平级「周期整理」Tab
  await userEvent.click(screen.getByRole('button', { name: '周期整理' }));
  expect(await screen.findByText(/长期未使用且有整理依据/)).toBeInTheDocument();
  expect(screen.getByRole('switch', { name: /启用模型生成语义合并草稿/ })).not.toBeChecked();
  await userEvent.click(screen.getByRole('button', { name: '运行整理扫描' }));
  expect(await screen.findByText(/整理完成/)).toBeVisible();
  expect(curatorWrites).toEqual([{ request_key: expect.any(String), use_model_merge: false }]);
  expect(requestedUrls.some(url => url.startsWith('/api/evolution/changes?exclude_job_type=curator'))).toBe(true);
  expect(requestedUrls.some(url => url.startsWith('/api/evolution/changes?job_type=curator'))).toBe(true);
});
