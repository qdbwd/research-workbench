import '@testing-library/jest-dom/vitest';
import { createRef } from 'react';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { notifyConversationDirectory } from '../../shared/state/workspace';
import { Composer } from '../chat/Composer';
import { ConversationDirectory } from '../chat/ConversationDirectory';
import { LearningJourneyList, type Change, type Job } from '../evolution/LearningJourneyList';
import { LearningProfilesPage } from '../learning/LearningProfilesPage';
import { PreferencesPage } from '../memory/PreferencesPage';
import { CapabilitySelector } from '../tools/CapabilitySelector';
import { isNewerResearchTask, type ResearchTask } from './api';
import { RunProcessTrace } from '../chat/RunProcessTrace';
import { RunPauseControl } from '../runs/RunPauseControl';
import { testTurn } from '../chat/thread/testSnapshot';
import { ResearchCommits } from './ResearchCommits';
import { EmbeddedResearchDeliveries } from './ResearchDeliveries';
import { ResearchDockLip } from './ResearchDockLip';
import { EmbeddedResearchExperiments } from './ResearchExperimentsPage';
import { EmbeddedResearchMap } from './ResearchMapPage';
import { ResearchPage } from './ResearchPage';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function sampleTask(overrides: Partial<ResearchTask> = {}): ResearchTask {
  return {
    id: 'task-exec25',
    title: '支付网关高并发防雪崩改造',
    status: 'open',
    created_at: '2026-12-08T10:00:00Z',
    home_conversation_id: 'conv-main',
    control_version: 3,
    main_branch_id: 'branch-main',
    write_branch_id: 'branch-main',
    write_branch_name: 'main',
    viewed_branch_id: 'branch-main',
    viewed_branch_name: 'main',
    viewed_branch_archived: false,
    head: {
      id: 'rev-main-2',
      branch_id: 'branch-main',
      parent_revision_id: null,
      number: 2,
      reason: 'init',
      created_at: '2026-12-08T10:00:00Z',
      state: {
        phase: 'investigation',
        brief: {
          scope: '支付网关主链路',
          goal: '核对 3500 QPS 连接池缺口',
          constraints: '15 个工作日封网窗口',
          acceptance_criteria: '不新增跨渠道重扣',
          key_decisions: '短期采用 RFC-A',
          blockers: '',
          next_action: '验证索引回滚门槛',
        },
        research_rules_md: '# 研发规则',
        handoff_md: '<!-- AUTO-SYNC:START -->\n自动摘要\n<!-- AUTO-SYNC:END -->',
        material_refs: [],
      },
    },
    ...overrides,
  };
}

describe('EXEC-25 F1–F2: 聊天体验、侧栏联动与内嵌面板', () => {
  it('F1: Composer auto-grows with scrollHeight up to cap and switches overflowY', () => {
    const inputRef = createRef<HTMLTextAreaElement>();
    const commonProps = {
      withBanner: false,
      input: inputRef,
      readOnly: false,
      submitDisabled: false,
      queueEditPosition: 0,
      editing: false,
      placeholder: '输入消息…',
      onEdit: () => {},
      onCancelEdit: () => {},
      onSubmit: () => {},
    };
    const { rerender } = render(<Composer {...commonProps} value="第一行" />);
    const textarea = screen.getByRole('textbox', { name: '发送给研发助手的消息' }) as HTMLTextAreaElement;
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 900 });
    Object.defineProperty(textarea, 'scrollHeight', { configurable: true, value: 180 });
    rerender(<Composer {...commonProps} value={'第一行\n第二行'} />);
    expect(textarea.style.height).toBe('180px');
    expect(textarea.style.overflowY).toBe('hidden');

    Object.defineProperty(textarea, 'scrollHeight', { configurable: true, value: 420 });
    rerender(<Composer {...commonProps} value={'第一行\n'.repeat(12)} />);
    expect(textarea.style.height).toBe('280px');
    expect(textarea.style.overflowY).toBe('auto');
  });

  it('F1: ConversationDirectory refreshes and expands target project on DIRECTORY_REFRESH_EVENT', async () => {
    let eventFired = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === '/api/conversation-projects') {
          return Response.json({ items: [{ id: 'proj-pay', name: '支付研发', pinned: false, conversation_count: 1, created_at: '2026-12-07T00:00:00Z' }] });
        }
        if (url.startsWith('/api/conversations/page')) {
          const parsed = new URL(url, 'http://localhost');
          if (parsed.searchParams.get('project') === 'proj-pay') {
            return Response.json({
              items: eventFired
                ? [{ id: 'conv-new', title: '新分支干净会话', project_id: 'proj-pay', updated_at: '2026-12-08T00:00:00Z', message_count: 0 }]
                : [{ id: 'conv-old', title: '主分支会话', project_id: 'proj-pay', updated_at: '2026-12-07T00:00:00Z', message_count: 1 }],
              next_cursor: null,
            });
          }
          return Response.json({ items: [], next_cursor: null });
        }
        return Response.json([]);
      }),
    );
    render(
      <MemoryRouter initialEntries={['/']}>
        <ConversationDirectory />
      </MemoryRouter>,
    );
    expect(await screen.findByText('支付研发')).toBeVisible();
    eventFired = true;
    act(() => {
      notifyConversationDirectory({ projectId: 'proj-pay' });
    });
    expect(await screen.findByText('新分支干净会话')).toBeVisible();
  });

  it('F1: ResearchDockLip shows read-only Q&A hint when completed and omits retired button', () => {
    const completed = sampleTask({ status: 'completed', conversation_branch_id: 'branch-alt', conversation_branch_name: 'RFC-B' });
    render(
      <MemoryRouter>
        <ResearchDockLip
          task={completed}
          onOpenWorkbench={() => {}}
          onChanged={() => {}}
        />
      </MemoryRouter>,
    );
    expect(screen.getByText(/已验收里程碑 · 当前对话仅支持只读核对问答/)).toBeVisible();
    expect(screen.queryByRole('button', { name: /自主.*推进/ })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: '开启新一轮' })).toHaveAttribute(
      'href',
      '/research/task-exec25?tab=deliveries&branch=branch-alt',
    );
  });

  it('F2: dock keeps research pause independent from run pause and tool progress', async () => {
    const task = sampleTask();
    const open = vi.fn();
    const run = testTurn({ id: 'run-9', status: 'running', tool_calls: 4 });
    const posts: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, options?: RequestInit) => {
        if (options?.method === 'POST') {
          posts.push(url);
          return Response.json({});
        }
        if (url.includes('/map')) return Response.json({ revision_id: 'rev-main-2', number: 2, nodes: [] });
        return Response.json({});
      }),
    );
    const user = userEvent.setup();
    render(<MemoryRouter>
      <ResearchDockLip task={task} isRunning onOpenWorkbench={open} onChanged={vi.fn()} />
      <RunProcessTrace runId={run.id} run={run} />
      <RunPauseControl run={run} onChanged={vi.fn()} />
    </MemoryRouter>);
    const strip = within(screen.getByRole('region', { name: '当前研发任务' }));
    expect(strip.getByRole('button', { name: '暂停' })).toBeEnabled();
    expect(screen.getByText(/4 步工具/)).toBeVisible();
    await user.click(strip.getByRole('button', { name: /在右侧查看研发任务/ }));
    expect(open).toHaveBeenCalledWith('brief');
    await user.click(screen.getByRole('button', { name: '暂停任务' }));
    expect(posts).toContain('/api/runs/run-9/pause');
    await user.click(strip.getByRole('button', { name: '暂停' }));
    expect(posts).toContain('/api/research-tasks/task-exec25/control');
  });
});

describe('EXEC-25 F3–F4: 多分支工作台、防串态、Commit 术语与成果去重', () => {
  it('F3: isNewerResearchTask prevents cross-branch state pollution', () => {
    const mainTask = sampleTask({ head: { ...sampleTask().head, branch_id: 'branch-main', number: 2 } });
    const altHigher = sampleTask({ head: { ...sampleTask().head, branch_id: 'branch-alt', number: 10 } });
    const mainHigher = sampleTask({ head: { ...sampleTask().head, branch_id: 'branch-main', number: 3 } });
    expect(isNewerResearchTask(altHigher, mainTask)).toBe(false);
    expect(isNewerResearchTask(mainHigher, mainTask)).toBe(true);
  });

  it('F3: ResearchPage global branch dropdown switches branches, renames active non-main branch, and locks archived branch', async () => {
    let altName = 'RFC-B 评估';
    const patches: { url: string; body: unknown }[] = [];
    const branches = () => ({
      items: [
        { id: 'branch-main', name: 'main', head_revision_id: 'rev-main-2', archived_at: null, commits: [{ id: 'c1', short_hash: 'aaa1111', message: '基线', created_at: '2026-12-08', revision_id: 'rev-main-1', parent_commit_id: null }], active_conversation: { id: 'conv-main', title: '主线会话' } },
        { id: 'branch-alt', name: altName, head_revision_id: 'rev-alt-1', archived_at: null, commits: [], active_conversation: { id: 'conv-alt', title: 'RFC-B 会话' } },
        { id: 'branch-old', name: '历史归档', head_revision_id: 'rev-old-1', archived_at: '2026-12-01T00:00:00Z', commits: [] },
      ],
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, options?: RequestInit) => {
        if (options?.method === 'PATCH' && url.includes('/branches/branch-alt')) {
          const body = JSON.parse(String(options.body));
          patches.push({ url, body });
          altName = body.name;
          return Response.json({ id: 'branch-alt', name: altName });
        }
        if (url.includes('/branches')) return Response.json(branches());
        if (url.includes('/commits')) return Response.json({ items: [] });
        if (url.includes('/map')) return Response.json({ revision_id: 'rev-1', number: 1, nodes: [] });
        if (url.includes('/experiments')) return Response.json({ items: [] });
        if (url.includes('/deliveries')) return Response.json({ items: [] });
        if (url.includes('/revisions')) return Response.json({ items: [], next_before: null });
        if (url.startsWith('/api/research-tasks/task-exec25')) {
          const parsed = new URL(url, 'http://localhost');
          const b = parsed.searchParams.get('branch_id') ?? 'branch-main';
          const name = b === 'branch-alt' ? altName : b === 'branch-old' ? '历史归档' : 'main';
          return Response.json(
            sampleTask({
              viewed_branch_id: b,
              viewed_branch_name: name,
              viewed_branch_archived: b === 'branch-old',
              head: { ...sampleTask().head, branch_id: b },
            }),
          );
        }
        return Response.json({});
      }),
    );

    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={['/research/task-exec25']}>
        <Routes>
          <Route path="/research/:taskId" element={<ResearchPage />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByRole('heading', { name: /支付网关高并发防雪崩改造/ })).toBeVisible();
    // 5-Tab 完整保留且不含已退役的旧授权入口
    for (const tabName of ['简报与方法', '研究地图', '独立实验', '分支与提交', '研发成果']) {
      expect(screen.getByRole('tab', { name: new RegExp('^' + tabName) })).toBeVisible();
    }
    expect(screen.queryByRole('button', { name: /自主.*推进/ })).not.toBeInTheDocument();

    // 顶栏分支菜单：main 禁用重命名，切至 RFC-B 后可重命名
    await user.click(screen.getByRole('button', { name: '切换查看分支' }));
    expect(screen.getByRole('menuitem', { name: /main 保留为主分支名/ })).toBeDisabled();
    await user.click(screen.getByRole('menuitemradio', { name: /RFC-B 评估/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: '切换查看分支' })).toHaveTextContent('RFC-B 评估'));

    await user.click(screen.getByRole('button', { name: '切换查看分支' }));
    await user.click(screen.getByRole('menuitem', { name: /重命名「RFC-B 评估」/ }));
    const renameDialog = within(screen.getByRole('dialog', { name: '重命名分支' }));
    const nameInput = renameDialog.getByRole('textbox', { name: /新分支名称/ });
    await user.clear(nameInput);
    await user.type(nameInput, 'RFC-B 异步演进');
    await user.click(renameDialog.getByRole('button', { name: '保存名称' }));
    await waitFor(() => expect(patches).toEqual([
      {
        url: '/api/research-tasks/task-exec25/branches/branch-alt',
        body: expect.objectContaining({ name: 'RFC-B 异步演进', operation_id: expect.any(String) }),
      },
    ]));

    // 切至归档分支显示只读提示与置灰写按钮
    await user.click(screen.getByRole('button', { name: '切换查看分支' }));
    await user.click(screen.getByRole('menuitemradio', { name: /历史归档/ }));
    expect(await screen.findByText('已归档分支（严格只读）')).toBeVisible();
    expect(screen.getByRole('button', { name: '阶段纠偏与任务偏好' })).toBeDisabled();
  });

  it('F4: ResearchCommits renders only one Commit button with zero 封存快照 copy', async () => {
    const task = sampleTask();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('/branches')) {
          return Response.json({ items: [{ id: 'branch-main', name: 'main', head_revision_id: 'rev-main-2', archived_at: null, commits: [] }] });
        }
        if (url.includes('/commits')) return Response.json({ items: [] });
        if (url.includes('/commit-comparison')) {
          return Response.json({
            before: { label: '基线' },
            after: { label: 'HEAD' },
            dirty: true,
            brief: { goal: { changed: true, before: '旧', after: '新' } },
            map: { added: [], removed: [], changed: [], unchanged: [] },
            experiments: { added: [], removed: [], changed: [], unchanged: [] },
            materials: { added: [], removed: [], unchanged: [] },
            deliveries: { added: [], removed: [], unchanged: [] },
          });
        }
        return Response.json({});
      }),
    );
    render(
      <MemoryRouter>
        <ResearchCommits task={task} onChanged={() => {}} onRefresh={() => {}} />
      </MemoryRouter>,
    );
    const buttons = await screen.findAllByRole('button', { name: '提交当前变更' });
    expect(buttons).toHaveLength(1);
    expect(screen.queryByText(/封存快照/)).not.toBeInTheDocument();
  });

  it('F4: ResearchDeliveries deduplicates anchored materials and groups evidence excerpts by title', async () => {
    const task = sampleTask({ status: 'completed' });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/deliveries')) {
          return Response.json({
            items: [{
              id: 'deliv-1',
              status: 'accepted',
              drain_state: 'settled',
              branch_id: 'branch-main',
              branch_name: 'main',
              source_revision_id: 'rev-main-2',
              created_at: '2026-12-08T10:00:00Z',
              acceptance_commit_id: 'commit-acc-1',
              content: {
                title: '压测改造结论',
                diagnosis: '缺口 380 连接',
                recommendations: '采用 RFC-A',
                materials: [
                  { source_version_id: 'sv-1', title: '压测报告', scope: 'pinned', note: '' },
                  { source_version_id: 'sv-1', title: '压测报告', scope: 'pinned', note: '' },
                  { source_version_id: 'sv-2', title: '限流规范 V2', scope: 'pinned', note: '' },
                ],
              },
              evidence: [
                { id: 'ev-1', title: '压测报告', quote: '3500 QPS 下吞吐倒挂至 1890', available: true, url: '/research/task-1/evidence/ev-1', source_version_id: 'sv-1' },
                { id: 'ev-2', title: '压测报告', quote: 'UNKNOWN 占比 21.70%', available: true, url: '/research/task-1/evidence/ev-2', source_version_id: 'sv-1' },
                { id: 'ev-3', title: '限流规范 V2', quote: '未知态严禁切换渠道', available: true, url: '/research/task-1/evidence/ev-3', source_version_id: 'sv-2' },
              ],
              blockers: [],
            }],
          });
        }
        return Response.json({});
      }),
    );
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <EmbeddedResearchDeliveries task={task} onChanged={() => {}} />
      </MemoryRouter>,
    );
    expect(await screen.findByText('锚定资料（按版本去重 · 2 份）')).toBeVisible();
    const groupBtn = screen.getByRole('button', { name: /压测报告.*2 条/ });
    expect(groupBtn).toBeVisible();
    await user.click(groupBtn);
    expect(screen.getByText(/3500 QPS 下吞吐倒挂至 1890/)).toBeVisible();
    expect(screen.getByText(/UNKNOWN 占比 21.70%/)).toBeVisible();
    expect(screen.getByRole('button', { name: /基于本次验收开启新一轮研发/ })).toBeEnabled();
  });
});

describe('EXEC-25 F5–F6: 记忆回收站、复盘清理、Toggle 弹窗、学习风格与新版说明', () => {
  it('F5: PreferencesPage supports segmented Trash view, restore, purge, empty trash, and Toggle settings dialog', async () => {
    const calls: { method: string; url: string; body?: unknown }[] = [];
    const trashedAt = new Date(Date.now() - 5 * 86_400_000).toISOString();
    const rows = [
      { id: 'm-act', revision: 1, content: '回答尽量精炼', scope: 'global', topic: '', status: 'active', memory_slot: 'user', category: 'preference', source: { kind: 'manual' } },
      { id: 'm-trash', revision: 2, content: '已移入回收站的旧记忆', scope: 'global', topic: '', status: 'deleted', memory_slot: 'user', category: 'preference', trashed_at: trashedAt, source: { kind: 'manual' } },
    ];
    const settings = {
      revision: 3,
      auto_review_enabled: true,
      memory_auto_write: true,
      skill_auto_write: false,
      user_slot_char_limit: 2400,
      system_slot_char_limit: 3600,
      review_turn_threshold: 6,
      skill_tool_threshold: 8,
      curator_stale_days: 30,
      daily_budget_requests: 20,
      daily_used: 1,
      daily_remaining: 19,
      slots: {
        user: { used_chars: 10, limit_chars: 2400, count: 1, remaining_chars: 2390 },
        system: { used_chars: 0, limit_chars: 3600, count: 0, remaining_chars: 3600 },
      },
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, options?: RequestInit) => {
        const method = options?.method ?? 'GET';
        if (method !== 'GET') {
          const body = options?.body ? JSON.parse(String(options.body)) : undefined;
          calls.push({ method, url, body });
          if (url === '/api/memories/trash/empty') {
            return Response.json({
              matched: 1,
              purged: body?.dry_run ? 0 : 1,
              deleted: body?.dry_run ? 0 : 1,
              skipped_locked: 1,
            });
          }
          return Response.json({});
        }
        if (url === '/api/evolution/settings') return Response.json(settings);
        if (url.startsWith('/api/memories?')) return Response.json(rows);
        return Response.json([]);
      }),
    );
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <PreferencesPage />
      </MemoryRouter>,
    );
    expect(await screen.findByRole('tab', { name: '有效记忆（1）' })).toHaveAttribute('aria-selected', 'true');
    const trashTab = screen.getByRole('tab', { name: '回收站（1）' });
    await user.click(trashTab);
    expect(screen.getByText(/30 天自动从数据库彻底物理清除/)).toBeVisible();
    expect(screen.getByText(/回收站 · 剩余 25 天自动清除/)).toBeVisible();

    await user.click(screen.getByRole('button', { name: /恢复为有效/ }));
    expect(calls.some((c) => c.url === '/api/memories/m-trash/restore' && c.method === 'POST')).toBe(true);

    await user.click(screen.getByRole('button', { name: /彻底删除/ }));
    const purgeDialog = within(screen.getByRole('dialog', { name: '彻底删除这条记忆？' }));
    await user.click(purgeDialog.getByRole('button', { name: '确认彻底删除' }));
    expect(calls.some((c) => c.url === '/api/memories/m-trash/purge?expected_revision=2' && c.method === 'DELETE')).toBe(true);

    await user.click(screen.getByRole('button', { name: '一键清空回收站' }));
    const emptyDialog = within(screen.getByRole('dialog', { name: '清空记忆回收站？' }));
    await emptyDialog.findByText(/本次预计彻底删除/);
    expect(emptyDialog.getByText(/跳过 1 条已锁定记忆/)).toBeVisible();
    await user.click(emptyDialog.getByRole('button', { name: '确认彻底清空' }));
    expect(calls.some((c) => c.url === '/api/memories/trash/empty' && (c.body as { dry_run?: boolean })?.dry_run === false)).toBe(true);
    const trashNotice = await screen.findByText(/已彻底删除 1 条回收站记忆，跳过 1 条已锁定记忆/);
    expect(trashNotice.textContent).not.toContain('undefined');

    // 验证焕新自进化设置弹窗（Switch + 无 fieldset + 单位）
    await user.click(screen.getByRole('button', { name: '自进化设置' }));
    const settingsDialog = screen.getByRole('dialog', { name: '自进化设置' });
    expect(settingsDialog.querySelector('fieldset')).toBeNull();
    expect(within(settingsDialog).getAllByRole('switch')).toHaveLength(3);
    expect(within(settingsDialog).getByText('次/日')).toBeVisible();
  });

  it('F5: LearningJourneyList cleans non-applied changes and disables rollback when target memory is purged', async () => {
    const calls: { url: string; body?: unknown }[] = [];
    const purgedChange: Change = {
      id: 'chg-purged',
      job_id: 'job-1',
      job_type: 'memory_review',
      target_kind: 'memory',
      target_id: 'm-gone',
      target_available: false,
      conversation_id: null,
      action: 'create',
      review_state: 'applied',
      applied_revision: 1,
      created_at: '2026-12-08T10:00:00Z',
    };
    const jobs: Job[] = [{
      id: 'job-1',
      job_type: 'memory_review',
      run_id: 'run-1',
      conversation_id: null,
      status: 'completed',
      error_message: null,
    }];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, options?: RequestInit) => {
        if (options?.method === 'POST' && url === '/api/evolution/changes/cleanup') {
          const body = JSON.parse(String(options.body));
          calls.push({ url, body });
          return Response.json({ matched: 2, deleted: body.dry_run ? 0 : 2 });
        }
        if (url.startsWith('/api/evolution/jobs')) return Response.json(jobs);
        return Response.json([]);
      }),
    );
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <LearningJourneyList
          version="1"
          refreshed={() => {}}
          poll={() => {}}
          records={{ items: [purgedChange], pendingCount: 0, loading: false, error: '' }}
        />
      </MemoryRouter>,
    );
    expect(screen.getByText('目标记忆已彻底删除，无法回滚')).toBeVisible();
    expect(screen.getByRole('button', { name: '单项回滚' })).toBeDisabled();

    await user.click(screen.getByRole('button', { name: '清理已驳回 / 无效记录' }));
    const dialog = within(screen.getByRole('dialog', { name: '清理已驳回 / 无效变更记录' }));
    await dialog.findByText(/本次预计清理/);
    await user.click(dialog.getByRole('button', { name: '确认清理' }));
    expect(calls.some((c) => c.url === '/api/evolution/changes/cleanup' && (c.body as { dry_run: boolean }).dry_run === false)).toBe(true);

    // 原会话已删除的已生效变更：即使传入非空 conversation_id/run_id，前端门禁亦须隐藏死链并展示「原会话已删除」与回滚入口
    cleanup();
    const deletedConvChange: Change = {
      id: 'chg-del-conv',
      job_id: 'job-1',
      job_type: 'memory_review',
      run_id: 'run-deleted-conv',
      target_kind: 'memory',
      target_id: 'm-alive',
      target_available: true,
      conversation_id: 'conv-deleted-stale',
      conversation_deleted: true,
      action: 'create',
      review_state: 'applied',
      applied_revision: 1,
      diff_summary: { reason: '保留的结构化改动说明' },
      created_at: '2026-12-08T10:00:00Z',
    };
    render(
      <MemoryRouter>
        <LearningJourneyList
          version="1"
          refreshed={() => {}}
          poll={() => {}}
          records={{ items: [deletedConvChange], pendingCount: 0, loading: false, error: '' }}
        />
      </MemoryRouter>,
    );
    expect(screen.getByText('原会话已删除')).toBeVisible();
    expect(screen.getByText('保留的结构化改动说明')).toBeVisible();
    expect(screen.queryByRole('link', { name: /来源会话/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /所属复盘任务/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '单项回滚' })).toBeEnabled();
  });

  it('F6: LearningProfilesPage renames page, packs low-frequency actions into 更多操作 menu, and CapabilitySelector guide defaults collapsed', async () => {
    const profile = {
      id: 'global',
      revision: 1,
      content: '先讲问题再给反例',
      task_id: null,
      enabled: true,
      source: { kind: 'manual' },
      sha256: 'abc',
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/effective')) {
          return Response.json({ default: '默认职责', profiles: [profile], automatic: [{ id: 'm1', revision: 1, content: '重证据', category: 'preference' }] });
        }
        return Response.json(profile);
      }),
    );
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <LearningProfilesPage />
      </MemoryRouter>,
    );
    expect(await screen.findByRole('heading', { name: '学习风格与偏好' })).toBeVisible();
    const guideBtn = screen.getByRole('button', { name: '使用说明' });
    expect(guideBtn).toHaveAttribute('aria-expanded', 'false');

    await user.click(screen.getByRole('button', { name: '更多操作' }));
    const menu = screen.getByRole('menu', { name: '学习风格更多操作' });
    expect(within(menu).getByRole('menuitem', { name: '导入 Markdown 配置…' })).toBeVisible();
    expect(within(menu).getByRole('menuitem', { name: '导出当前配置' })).toBeVisible();
    expect(within(menu).getByRole('menuitem', { name: '版本历史与恢复' })).toBeVisible();
    expect(within(menu).getByRole('menuitem', { name: '停用当前自定义风格' })).toBeVisible();

    cleanup();
    render(<CapabilitySelector title="全局工具开关" options={[]} selected={[]} onChange={() => {}} globalSwitch />);
    await user.click(screen.getByRole('button', { name: '选择全局工具开关' }));
    const capDialog = within(screen.getByRole('dialog', { name: '全局工具开关' }));
    expect(capDialog.getByRole('button', { name: '使用说明' })).toHaveAttribute('aria-expanded', 'false');
  });

  it('Review regressions (P1-1/P1-2): branch-scoped auto-draft, exclusive fixed revision_id, and main branch workbench link', async () => {
    const requestedUrls: string[] = [];
    const postUrls: string[] = [];
    const rfcTask = sampleTask({
      write_branch_id: 'branch-rfc',
      viewed_branch_id: 'branch-rfc',
      viewed_branch_name: 'RFC-B 长期演进',
      home_conversation_id: 'conv-main',
      head: {
        ...sampleTask().head,
        id: 'rev-rfc-1',
        branch_id: 'branch-rfc',
        state: {
          ...sampleTask().head.state,
          brief: { goal: 'RFC-B 目标', scope: '', constraints: '', acceptance_criteria: '', key_decisions: '', dead_ends: '', blockers: '', next_action: '' },
        },
      },
    });
    const branches = [
      { id: 'branch-main', name: 'main', is_main: true, archived_at: null, active_conversation: { id: 'conv-main', title: 'main 会话' }, head: { id: 'rev-1', number: 1, content_hash: 'h1' } },
      { id: 'branch-rfc', name: 'RFC-B 长期演进', is_main: false, archived_at: null, active_conversation: { id: 'conv-rfc', title: 'RFC-B 会话' }, head: { id: 'rev-rfc-1', number: 2, content_hash: 'h2' } },
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, options?: RequestInit) => {
        if (options?.method === 'POST') {
          postUrls.push(url);
          return Response.json({ id: 'run-draft-1' });
        }
        requestedUrls.push(url);
        if (url.includes('/runs/run-draft-1')) return Response.json({ status: 'completed' });
        if (url.includes('/branches')) return Response.json({ items: branches });
        if (url.includes('/map')) {
          return Response.json({
            revision_id: 'rev-fixed-9',
            branch_id: 'branch-rfc',
            number: 9,
            nodes: [{ id: 'n1', question: '固定节点', status: 'resolved', conclusion: 'ok', evidence: [], related: [], required: true }],
          });
        }
        return Response.json(rfcTask);
      }),
    );
    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={['/research/task-exec25?branch=branch-rfc']}>
        <Routes>
          <Route path="/research/:taskId" element={<ResearchPage />} />
        </Routes>
      </MemoryRouter>,
    );
    const draftBtn = await screen.findByRole('button', { name: '让助手补全空白项' });
    await user.click(draftBtn);
    await waitFor(() => {
      expect(postUrls).toContain('/api/conversations/conv-rfc/messages');
    });
    expect(postUrls).not.toContain('/api/conversations/conv-main/messages');

    // 固定修订地图查询不得同时拼接 branch_id（防跨分支 404）
    cleanup();
    requestedUrls.length = 0;
    render(
      <MemoryRouter>
        <EmbeddedResearchMap
          taskId="task-exec25"
          branchId="branch-main"
          activeConversationId="conv-rfc"
          workbenchQuery={new URLSearchParams({ tab: 'map', revision: 'rev-fixed-9' })}
        />
      </MemoryRouter>,
    );
    await screen.findByRole('heading', { name: '固定节点' });
    const mapReq = requestedUrls.find((u) => u.includes('/map?'));
    expect(mapReq).toContain('revision_id=rev-fixed-9');
    expect(mapReq).not.toContain('branch_id=');
    expect(screen.getByRole('link', { name: '在聊天中追问' })).toHaveAttribute('href', expect.stringContaining('/chat/conv-rfc'));

    // 研发状态条即使在 main 分支也附带 ?branch=branch-main
    cleanup();
    const mainTaskWithRfcWrite = sampleTask({
      write_branch_id: 'branch-rfc',
      viewed_branch_id: 'branch-main',
      head: { ...sampleTask().head, branch_id: 'branch-main' },
    });
    render(
      <MemoryRouter>
        <ResearchDockLip task={mainTaskWithRfcWrite} onOpenWorkbench={vi.fn()} onChanged={vi.fn()} />
      </MemoryRouter>,
    );
    await userEvent.setup().click(screen.getByRole('button', { name: '更多研发操作' }));
    expect(screen.getByRole('menuitem', { name: /打开完整工作台/ })).toHaveAttribute('href', '/research/task-exec25?branch=branch-main');
  });

  it('Review regressions (P1-3): locks Tab 4 commit on non-open task and hides Tab 3 mutations on archived branch', async () => {
    const awaitingTask = sampleTask({ status: 'awaiting_acceptance' });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/working-diff')) {
          return Response.json({
            base_commit_id: 'c1',
            base_short_hash: 'abc1234',
            has_changes: true,
            difference: {
              brief_diff: [{ field: 'goal', label: '研究目标', before: 'old', after: 'new' }],
              map: { changes: [], before: { nodes: [] }, after: { nodes: [] } },
              assets: [],
            },
          });
        }
        if (url.includes('/branches')) {
          return Response.json({
            items: [{ id: 'branch-main', name: 'main', is_main: true, archived_at: null, commits: [], head: { id: 'rev-1', number: 1, content_hash: 'h1' } }],
          });
        }
        return Response.json({ items: [] });
      }),
    );
    render(
      <MemoryRouter>
        <ResearchCommits task={awaitingTask} onChanged={() => {}} />
      </MemoryRouter>,
    );
    const saveBtn = await screen.findByRole('button', { name: /提交当前变更/ });
    expect(saveBtn).toBeDisabled();

    // 已归档分支在 Tab 3 隐藏操作按钮并给出只读提示
    cleanup();
    const archivedTask = sampleTask({ viewed_branch_archived: true, viewed_branch_id: 'branch-old', viewed_branch_name: '旧归档' });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/experiment-series')) return Response.json([]);
        const legacy = {
          id: 'exp-1', legacy: true, branch_id: 'branch-old', source_revision_id: 'rev-old',
          question: '归档分支实验', hypothesis: '归档后应只读', status: 'completed',
          image: 'python:3.12', script_sha256: 'a'.repeat(64), case_count: 2, timeout_seconds: 30,
          result: null, artifacts: [],
        };
        if (url.includes('/experiments/exp-1')) return Response.json(legacy);
        if (url.includes('/experiments')) return Response.json({ enabled: true, items: [legacy] });
        return Response.json(archivedTask);
      }),
    );
    render(
      <MemoryRouter>
        <EmbeddedResearchExperiments taskId="task-exec25" branchId="branch-old" />
      </MemoryRouter>,
    );
    expect(await screen.findByText(/当前分支已归档为只读/)).toBeVisible();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /早期版本实验/ }));
    await user.click(await screen.findByRole('button', { name: /归档分支实验/ }));
    expect(await screen.findByRole('heading', { name: '归档分支实验' })).toBeVisible();
    expect(screen.queryByRole('button', { name: '原样复现' })).not.toBeInTheDocument();
  });
});
