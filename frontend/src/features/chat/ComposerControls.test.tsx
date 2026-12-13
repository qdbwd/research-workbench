import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { KnowledgeMount } from './KnowledgeMount';
import { ComposerControls } from './ComposerControls';

const noop = () => {};
const props = {
  conversationId: 'conversation',
  composerReady: true,
  permission: 'ask',
  reasoning: 'default',
  settingBusy: false,
  changeSetting: noop,
  mode: 'ask' as const,
  setMode: noop,
  knowledgeOnly: false,
  setKnowledgeOnly: noop,
  delegation: false,
  setDelegation: noop,
  materials: [],
  selected: [],
  setSelected: noop,
  disabled: false,
  busy: false,
  context: null,
  onManageMaterials: noop,
  onOrganizeKnowledge: noop,
  researchMode: false,
};
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function openSettings() {
  await userEvent.click(screen.getByRole('button', { name: '更多设置与材料' }));
  await userEvent.click(screen.getByRole('menuitem', { name: '本次任务设置' }));
  return within(screen.getByRole('dialog', { name: '本次任务设置' }));
}

it('refreshes the conversation memory snapshot from task settings', async () => {
  let refreshed = false;
  const calls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, options?: RequestInit) => {
      calls.push(url);
      if (options?.method === 'POST') {
        refreshed = true;
        return Response.json({ snapshot_hash: 'after', entry_count: 2 });
      }
      return Response.json({
        frozen: true,
        entry_count: refreshed ? 2 : 1,
        snapshot_hash: refreshed ? 'after' : 'before',
        frozen_at: '2026-11-25T05:00:00Z',
      });
    }),
  );
  render(
    <MemoryRouter>
      <ComposerControls {...props} />
    </MemoryRouter>,
  );
  expect(screen.queryByRole('button', { name: '刷新本会话记忆快照' })).not.toBeInTheDocument();
  const settings = await openSettings();
  expect(await settings.findByText('before')).toBeVisible();
  await userEvent.click(settings.getByRole('button', { name: '刷新本会话记忆快照' }));
  expect(await settings.findByText('快照已更新，共载入 2 条生效记忆')).toBeVisible();
  expect(await settings.findByText('after')).toBeVisible();
  expect(calls).toEqual([
    '/api/conversations/conversation/memory-snapshot',
    '/api/conversations/conversation/memory-snapshot/refresh',
    '/api/conversations/conversation/memory-snapshot',
  ]);
});

it.each([{ snapshotEligible: false }])(
  'disables refresh when %j',
  async (overrides) => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    render(
      <MemoryRouter>
        <ComposerControls {...props} {...overrides} />
      </MemoryRouter>,
    );
    const settings = await openSettings();
    expect(settings.getByRole('button', { name: '刷新本会话记忆快照' })).toBeDisabled();
    expect(fetch).not.toHaveBeenCalled();
  },
);


it('mounts the library or selected collections and disables mounting when disabled', async () => {
  const onChange = vi.fn();
  const group = { id: 'ops', name: '运维规范', description: '', revision: 1, asset_count: 2,
    knowledge_count: 1, source_count: 1, chunks_total: 8, chunks_embedded: 8, updated_at: '' };
  const mount = { scope: 'auto' as const, ids: [], groups: [group], onChange };
  const { rerender } = render(<MemoryRouter><ComposerControls {...props} toolbarAddon={<KnowledgeMount {...mount} />} /></MemoryRouter>);
  await userEvent.click(screen.getByRole('button', { name: '挂载知识库' }));
  const auto = screen.getByRole('button', { name: /按需检索/, pressed: true });
  expect(auto).toHaveClass('bg-[#e3f1e8]', 'text-brand');
  expect(auto).toHaveTextContent('✓');
  expect(screen.getByRole('button', { name: /一键挂载全库/, pressed: false })).not.toHaveTextContent('✓');
  await userEvent.click(screen.getByRole('button', { name: /一键挂载全库/ }));
  expect(onChange).toHaveBeenLastCalledWith('all', []);
  rerender(<MemoryRouter><ComposerControls {...props} toolbarAddon={<KnowledgeMount {...mount} scope="all" />} /></MemoryRouter>);
  await userEvent.click(screen.getByRole('button', { name: '挂载知识库' }));
  const all = screen.getByRole('button', { name: /一键挂载全库/, pressed: true });
  expect(all).toHaveClass('bg-[#e3f1e8]', 'text-brand');
  expect(all).toHaveTextContent('✓');
  expect(screen.getByRole('button', { name: /按需检索/, pressed: false })).not.toHaveTextContent('✓');
  await userEvent.click(screen.getByRole('button', { name: /按向量知识库多选…/ }));
  expect(screen.getByRole('dialog', { name: '按向量知识库多选挂载' })).toBeVisible();
  await userEvent.type(screen.getByRole('searchbox', { name: '搜索向量知识库名称' }), '不存在');
  expect(screen.queryByRole('checkbox', { name: /运维规范/ })).not.toBeInTheDocument();
  await userEvent.clear(screen.getByRole('searchbox', { name: '搜索向量知识库名称' }));
  await userEvent.click(screen.getByRole('checkbox', { name: /运维规范/ }));
  expect(onChange).toHaveBeenLastCalledWith('all', []);
  await userEvent.click(screen.getByRole('button', { name: '应用所选向量知识库' }));
  expect(onChange).toHaveBeenLastCalledWith('collections', ['ops']);
  rerender(<MemoryRouter><ComposerControls {...props} toolbarAddon={<KnowledgeMount {...mount} disabled />} /></MemoryRouter>);
  expect(screen.getByRole('button', { name: '挂载知识库' })).toBeDisabled();
});


it('formats model display name, renders dynamic effort slider stops, and allows model picker view', async () => {
  const onChange = vi.fn();
  render(
    <MemoryRouter>
      <ComposerControls
        {...props}
        model="deepseek-flash"
        modelEnabled
        reasoning="default"
        changeSetting={onChange}
        capabilities={{
          levels: ['low', 'high'],
          default_level: 'high',
          can_disable: true,
          note: '按模型真实档位调节',
        }}
      />
    </MemoryRouter>,
  );

  const trigger = screen.getByRole('button', { name: '模型与思考强度' });
  expect(trigger).toHaveTextContent('DeepSeek Flash');
  expect(trigger).toHaveTextContent('默认·高');

  await userEvent.click(trigger);
  // 仅渲染后端实际支持的 3 档（关闭 / 低 / 高），不虚造「中 / 最高」
  expect(screen.getByRole('radio', { name: '思考强度：关闭' })).toBeInTheDocument();
  expect(screen.getByRole('radio', { name: '思考强度：低' })).toBeInTheDocument();
  expect(screen.getByRole('radio', { name: '思考强度：高' })).toBeChecked();
  expect(screen.queryByRole('radio', { name: '思考强度：中' })).not.toBeInTheDocument();

  await userEvent.click(screen.getByRole('radio', { name: '思考强度：低' }));
  expect(onChange).toHaveBeenCalledWith('reasoning_effort', 'low');

  // 点击模型名切入模型选择列表
  await userEvent.click(screen.getByRole('button', { name: 'DeepSeek Flash' }));
  expect(screen.getByText('选择模型')).toBeVisible();
  expect(screen.getByText(/deepseek-flash/)).toBeVisible();
});

it('imports text material in-place inside the material picker dialog without leaving chat', async () => {
  const setSelected = vi.fn();
  const requests: { url: string; body: Record<string, unknown> }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, options?: RequestInit) => {
      if (url === '/api/sources/text' && options?.method === 'POST') {
        requests.push({ url, body: JSON.parse(String(options.body)) });
        return Response.json({
          id: 'src-new-1',
          title: '压测摘录',
          kind: 'text',
          origin: null,
        });
      }
      return Response.json({});
    }),
  );

  render(
    <MemoryRouter initialEntries={['/chat/conversation']}>
      <ComposerControls {...props} setSelected={setSelected} />
    </MemoryRouter>,
  );

  await userEvent.click(screen.getByRole('button', { name: '更多设置与材料' }));
  await userEvent.click(screen.getByRole('menuitem', { name: '文件和文件夹' }));
  const dialog = within(screen.getByRole('dialog', { name: '文件和文件夹' }));

  await userEvent.click(dialog.getByRole('button', { name: '导入材料' }));
  const importDialog = within(screen.getByRole('dialog', { name: '导入材料' }));
  await userEvent.click(importDialog.getByRole('button', { name: '粘贴文本' }));
  await userEvent.type(importDialog.getByLabelText('新材料标题'), '压测摘录');
  await userEvent.type(importDialog.getByLabelText('新材料内容'), '3500 QPS 压测结果');
  await userEvent.click(importDialog.getByRole('button', { name: '保存到材料库' }));

  expect(requests).toHaveLength(1);
  expect(requests[0].body).toEqual({
    title: '压测摘录',
    content: '3500 QPS 压测结果',
  });

  // 自动回到选择列表并勾选新材料
  const picker = within(await screen.findByRole('dialog', { name: '文件和文件夹' }));
  expect(picker.getByRole('checkbox', { name: /压测摘录/ })).toBeChecked();
  await userEvent.click(picker.getByRole('button', { name: '确定（1）' }));
  expect(setSelected).toHaveBeenCalledWith(['src-new-1']);
});

it('uses flex-wrap on composer toolbar and left control group to prevent split-pane overlap', () => {
  const { container } = render(
    <MemoryRouter>
      <ComposerControls {...props} />
    </MemoryRouter>,
  );
  const toolbar = container.querySelector('.composer-toolbar');
  const left = container.querySelector('.composer-toolbar-left');
  expect(toolbar).toHaveClass('flex-wrap');
  expect(toolbar).not.toHaveClass('flex-nowrap');
  expect(left).toHaveClass('flex-wrap');
});

it('omits redundant 添加 heading inside the plus popover menu', async () => {
  render(
    <MemoryRouter>
      <ComposerControls {...props} />
    </MemoryRouter>,
  );

  await userEvent.click(screen.getByRole('button', { name: '更多设置与材料' }));
  const menu = screen.getByRole('menu', { name: '更多设置与材料' });
  expect(within(menu).getByRole('menuitem', { name: '文件和文件夹' })).toBeVisible();
  expect(within(menu).getByRole('menuitem', { name: '本次任务设置' })).toBeVisible();
  expect(within(menu).queryByText('添加')).not.toBeInTheDocument();
});
