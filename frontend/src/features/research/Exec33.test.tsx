import '@testing-library/jest-dom/vitest';
import { useState } from 'react';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceContext } from '../../shared/state/workspace';
import { ChangesPage } from '../changes/ChangesPage';
import { ArticlePage } from '../knowledge/KnowledgePage';
import type { ResearchTask } from './api';
import { ResearchDockLip } from './ResearchDockLip';
import { ResearchFocus } from './ResearchFocus';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function makeTask(overrides: Partial<ResearchTask> = {}): ResearchTask {
  return {
    id: 'task-exec33',
    title: '阶段提示词与结案核对',
    status: 'open',
    created_at: '2026-12-14T00:00:00Z',
    home_conversation_id: 'conv-1',
    control_version: 3,
    main_branch_id: 'branch-main',
    write_branch_id: 'branch-main',
    write_branch_name: 'main',
    viewed_branch_id: 'branch-main',
    viewed_branch_name: 'main',
    viewed_branch_archived: false,
    head: {
      id: 'rev-1',
      branch_id: 'branch-main',
      parent_revision_id: null,
      number: 1,
      reason: 'init',
      created_at: '2026-12-14T00:00:00Z',
      state: {
        phase: 'exploration',
        phase_pinned: false,
        custom_instructions: '',
        brief: {
          scope: '',
          goal: '核对研发结果',
          constraints: '',
          acceptance_criteria: '',
          key_decisions: '',
          blockers: '',
          next_action: '',
        },
        material_refs: [],
      },
    },
    workbench: {
      has_accepted_delivery: false,
      counts: {
        map_nodes: 0,
        map_required_total: 0,
        map_required_resolved: 0,
        deliveries_total: 0,
        deliveries_pending: 0,
        experiments_total: 0,
        experiments_pending: 0,
        commits_total: 0,
        branches_total: 1,
      },
      git: {
        branch_name: 'main',
        latest_commit_id: null,
        latest_commit_number: null,
        latest_commit_message: null,
        uncommitted_node_changes: 0,
        uncommitted_brief_changed: false,
        uncommitted_total: 0,
      },
      autonomy: null,
      latest_delivery: null,
      stage_prompts: {
        version: 2,
        exploration: '老任务冻结探索',
        investigation: '老任务冻结调研',
        validation: '老任务冻结验证',
        synthesis: '老任务冻结综合',
        common: '老任务冻结通用',
      },
      available_skills: [],
    },
    ...overrides,
  };
}

function WorkspaceHarness({ children }: { children: React.ReactNode }) {
  const [version, setVersion] = useState(0);
  return (
    <WorkspaceContext.Provider value={{ version, refresh: () => setVersion((v) => v + 1) }}>
      {children}
    </WorkspaceContext.Provider>
  );
}

describe('EXEC-33 Round 1 审查修补回归', () => {
  it('FE-P1-1: 第一步 /focus 成功后立即 onTaskSynced，第二步 409 支持弹窗内刷新全局 revision 并仅重试 PATCH', async () => {
    const user = userEvent.setup();
    const task = makeTask();
    const savedTask = makeTask({
      control_version: 4,
      head: { ...task.head, id: 'rev-2', number: 2 },
    });
    let settingsGetCount = 0;
    let focusPostCount = 0;
    const patchPayloads: Array<{ expected_revision: number; methods: Record<string, string> }> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        if (url === '/api/research-methods/settings' && method === 'GET') {
          settingsGetCount += 1;
          return Response.json({
            revision: settingsGetCount === 1 ? 1 : 2,
            methods: {
              exploration: '全局默认探索',
              investigation: settingsGetCount === 1 ? '全局默认调研v1' : '全局默认调研v2',
              validation: '全局默认验证',
              synthesis: '全局默认综合',
              common: '全局默认通用',
            },
            defaults: {
              exploration: '内置探索',
              investigation: '内置调研',
              validation: '内置验证',
              synthesis: '内置综合',
              common: '内置通用',
            },
            updated_at: '2026-12-14T01:00:00Z',
          });
        }
        if (url === '/api/research-tasks/task-exec33/focus' && method === 'POST') {
          focusPostCount += 1;
          return Response.json(savedTask);
        }
        if (url === '/api/research-methods/settings' && method === 'PATCH') {
          const parsed = JSON.parse(String(init?.body ?? '{}'));
          patchPayloads.push(parsed);
          if (parsed.expected_revision === 1) {
            return Response.json({ detail: '全局默认模板版本已更新，请刷新。' }, { status: 409 });
          }
          return Response.json({
            revision: 3,
            methods: { ...parsed.methods, common: '全局默认通用' },
            defaults: {
              exploration: '内置探索',
              investigation: '内置调研',
              validation: '内置验证',
              synthesis: '内置综合',
              common: '内置通用',
            },
            updated_at: '2026-12-14T02:00:00Z',
          });
        }
        return Response.json({});
      }),
    );

    const onClose = vi.fn();
    const onSaved = vi.fn();
    const onRefresh = vi.fn();
    const onTaskSynced = vi.fn();

    render(
      <ResearchFocus
        task={task}
        onClose={onClose}
        onSaved={onSaved}
        onRefresh={onRefresh}
        onTaskSynced={onTaskSynced}
      />,
    );

    await user.click(screen.getByRole('button', { name: /展开完整提示词/ }));
    const textarea = screen.getByRole('textbox', { name: '阶段提示词' });
    await user.clear(textarea);
    await user.type(textarea, '新编辑的探索阶段提示词');

    const syncCheckbox = screen.getByLabelText('同时保存为新建研发任务的全局默认');
    await user.click(syncCheckbox);
    await waitFor(() => expect(settingsGetCount).toBe(1));

    await user.click(screen.getByRole('button', { name: '保存设置' }));

    // 第一步成功必须立即同步父状态，第二步 409 不关闭弹窗、不丢失草稿
    await waitFor(() => expect(onTaskSynced).toHaveBeenCalledTimes(1));
    expect(onTaskSynced).toHaveBeenCalledWith(savedTask);
    expect(onSaved).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByText(/本任务阶段设置已保存，但全局默认模板同步失败/)).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: '阶段提示词' })).toHaveValue('新编辑的探索阶段提示词');

    // 原地刷新最新全局版本后，仅重试 PATCH，不再重复发 /focus
    await user.click(screen.getByRole('button', { name: '刷新最新全局版本' }));
    await waitFor(() => expect(settingsGetCount).toBe(2));

    await user.click(screen.getByRole('button', { name: '仅重试同步全局默认' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(savedTask));

    expect(focusPostCount).toBe(1);
    expect(patchPayloads).toHaveLength(2);
    expect(patchPayloads[0].expected_revision).toBe(1);
    expect(patchPayloads[1].expected_revision).toBe(2);
    expect(patchPayloads[1].methods.exploration).toBe('新编辑的探索阶段提示词');
    expect(patchPayloads[1].methods.investigation).toBe('全局默认调研v2');
  });

  it('FE-P1-2: 老任务 v2 仅编辑 exploration 同步全局默认时，其余三阶段保留全局模板而非老任务冻结文案', async () => {
    const user = userEvent.setup();
    const task = makeTask();
    let patchBody: { expected_revision: number; methods: Record<string, string> } | null = null;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        if (url === '/api/research-methods/settings' && method === 'GET') {
          return Response.json({
            revision: 5,
            methods: {
              exploration: '最新全局探索',
              investigation: '最新全局调研',
              validation: '最新全局验证',
              synthesis: '最新全局综合',
              common: '最新全局通用',
            },
            defaults: {
              exploration: '内置探索',
              investigation: '内置调研',
              validation: '内置验证',
              synthesis: '内置综合',
              common: '内置通用',
            },
            updated_at: '2026-12-14T01:00:00Z',
          });
        }
        if (url === '/api/research-tasks/task-exec33/focus' && method === 'POST') {
          return Response.json(makeTask({ control_version: 4 }));
        }
        if (url === '/api/research-methods/settings' && method === 'PATCH') {
          patchBody = JSON.parse(String(init?.body ?? '{}'));
          return Response.json({
            revision: 6,
            methods: { ...patchBody!.methods, common: '最新全局通用' },
            defaults: {
              exploration: '内置探索',
              investigation: '内置调研',
              validation: '内置验证',
              synthesis: '内置综合',
              common: '内置通用',
            },
            updated_at: '2026-12-14T02:00:00Z',
          });
        }
        return Response.json({});
      }),
    );

    const onSaved = vi.fn();
    render(
      <ResearchFocus
        task={task}
        onClose={vi.fn()}
        onSaved={onSaved}
        onRefresh={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('button', { name: /展开完整提示词/ }));
    // 未修改任何阶段正文前，同步复选框禁用并提示原因
    const syncCheckbox = screen.getByLabelText('同时保存为新建研发任务的全局默认');
    expect(syncCheckbox).toBeDisabled();

    const textarea = screen.getByRole('textbox', { name: '阶段提示词' });
    await user.clear(textarea);
    await user.type(textarea, '仅改探索阶段');

    expect(syncCheckbox).toBeEnabled();
    await user.click(syncCheckbox);
    await waitFor(() => expect(screen.getByRole('button', { name: '保存设置' })).toBeEnabled());

    await user.click(screen.getByRole('button', { name: '保存设置' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));

    expect(patchBody).not.toBeNull();
    expect(patchBody!.methods).toEqual({
      exploration: '仅改探索阶段',
      investigation: '最新全局调研',
      validation: '最新全局验证',
      synthesis: '最新全局综合',
    });
  });

  it('FE-P2-2: ResearchDockLip 结案菜单项与同菜单风格一致，且 409 冲突时展示错误并回刷状态', async () => {
    const user = userEvent.setup();
    const task = makeTask({
      status: 'open',
      workbench: {
        ...makeTask().workbench!,
        has_accepted_delivery: true,
      },
    });
    const refreshedTask = makeTask({ control_version: 5 });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        if (url === '/api/research-tasks/task-exec33/control' && method === 'POST') {
          return Response.json({ detail: '请先处理待审成果。' }, { status: 409 });
        }
        if (url === '/api/research-tasks/task-exec33' && method === 'GET') {
          return Response.json(refreshedTask);
        }
        return Response.json({});
      }),
    );

    const onChanged = vi.fn();
    render(
      <MemoryRouter>
        <ResearchDockLip task={task} onOpenPanel={vi.fn()} onChanged={onChanged} />
      </MemoryRouter>,
    );

    await user.click(screen.getByRole('button', { name: '更多研发操作' }));
    const completeItem = screen.getByRole('menuitem', { name: '标记为已完成' });
    expect(completeItem.tagName).toBe('BUTTON');
    expect(completeItem.className).not.toContain('button-secondary');
    expect(completeItem.querySelector('svg')).not.toBeNull();

    await user.click(completeItem);
    const dialog = screen.getByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: '确认完成' }));

    await waitFor(() => expect(screen.getByText('请先处理待审成果。')).toBeInTheDocument());
    await waitFor(() => expect(onChanged).toHaveBeenCalledWith(refreshedTask));
  });

  it('FE-P2-4: ChangesPage 列表行删除 409 保持弹窗展示错误，再次确认 200 后关闭并刷新列表', async () => {
    const user = userEvent.setup();
    let deleteAttempt = 0;
    let pageGets = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        if (url.startsWith('/api/changesets/page') && method === 'GET') {
          pageGets += 1;
          return Response.json({
            items: pageGets === 1
              ? [
                  {
                    id: 'cs-1',
                    root_id: 'run-1',
                    status: 'draft',
                    revision: 1,
                    operations: [{ action: 'create', title: '待删审阅草稿', body: '正文' }],
                    before: {},
                    after: {},
                    differences: [],
                    proactive: false,
                    requires_impact_confirmation: false,
                    impact_confirmed: false,
                  },
                ]
              : [],
            next_cursor: null,
          });
        }
        if (url === '/api/changesets/cs-1' && method === 'DELETE') {
          deleteAttempt += 1;
          if (deleteAttempt === 1) {
            return Response.json({ detail: '存在进行中的学习协作任务依赖此草稿，暂不能删除。' }, { status: 409 });
          }
          return Response.json({ id: 'cs-1', deleted: true });
        }
        return Response.json({});
      }),
    );

    render(
      <MemoryRouter initialEntries={['/knowledge/reviews']}>
        <WorkspaceHarness>
          <ChangesPage />
        </WorkspaceHarness>
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText('待删审阅草稿')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: '删除' }));
    const dialog = screen.getByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: '确认删除' }));

    // 409 时保持弹窗打开并展示错误
    await waitFor(() =>
      expect(within(dialog).getByText('存在进行中的学习协作任务依赖此草稿，暂不能删除。')).toBeInTheDocument(),
    );
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    // 再次确认 200 后关闭弹窗并刷新列表
    await user.click(within(dialog).getByRole('button', { name: '确认删除' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(pageGets).toBe(2));
    expect(screen.getByText('暂无知识变更')).toBeInTheDocument();
  });

  it('FE-P2-3: KnowledgePage 当前最新版隐藏删除版本按钮，404 整文缺失不误显降级提示条', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === '/api/knowledge/doc-1') {
          return Response.json({
            id: 'doc-1',
            document_id: 'doc-1',
            version_id: 'ver-2',
            version: 2,
            title: '知识文章',
            body: '最新正文',
            summary: '',
            category: '',
            tags: [],
            archived: false,
            deleted_at: null,
            relations: [],
            requested_version_missing: false,
          });
        }
        if (url === '/api/knowledge/doc-1/versions') {
          return Response.json([
            { id: 'doc-1', version_id: 'ver-2', version: 2, title: '知识文章', body: '最新正文', tags: [], archived: false },
            { id: 'doc-1', version_id: 'ver-1', version: 1, title: '知识文章', body: '旧正文', tags: [], archived: false },
          ]);
        }
        if (url.startsWith('/api/knowledge/doc-404')) {
          return Response.json({ detail: 'document not found' }, { status: 404 });
        }
        return Response.json([]);
      }),
    );

    // 1. 当前最新版隐藏「删除此版本」按钮
    const { unmount } = render(
      <MemoryRouter initialEntries={['/knowledge/doc-1']}>
        <WorkspaceHarness>
          <Routes>
            <Route path="/knowledge/:documentId" element={<ArticlePage />} />
          </Routes>
        </WorkspaceHarness>
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText('最新正文')).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: '删除此版本' })).not.toBeInTheDocument();
    unmount();

    // 2. 404 不误显降级提示条
    render(
      <MemoryRouter initialEntries={['/knowledge/doc-404?version=old-ver']}>
        <WorkspaceHarness>
          <Routes>
            <Route path="/knowledge/:documentId" element={<ArticlePage />} />
          </Routes>
        </WorkspaceHarness>
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText(/该文件或文档已被移动或删除|document not found|文章不存在/)).toBeInTheDocument());
    expect(screen.queryByText(/引用的历史版本已被清理/)).not.toBeInTheDocument();
  });
});
