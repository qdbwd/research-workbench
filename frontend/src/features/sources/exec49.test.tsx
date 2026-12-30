import '@testing-library/jest-dom/vitest';
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { ChatPage } from '../chat/ChatPage';
import { testSnapshot, testTurn } from '../chat/thread/testSnapshot';
import { WorkspaceContext } from '../../shared/state/workspace';
import { SystemPage } from '../system/SystemPage';
import { SourcesPage } from './SourcesPage';
import { toolLabel } from '../../shared/toolLabels';

const MB = 1048576;
const root = '/api/compute-assets';
const queue = '/api/downloads';
const policy = queue + '/settings';
const offlineNotice = '当前服务未开启外部下载，暂不可新建下载、批准、重试或重新拉取。';
const base = {
  id: 'a',
  name: '中文语料',
  status: 'ready',
  category: 'dataset',
  byte_size: 80 * MB,
  file_count: 1,
  content_sha256: 'a'.repeat(64),
  storage_kind: 'file',
  tags: ['评测'],
  notes: '',
  origin_type: 'upload',
  origin_uri: null as string | null,
  origin_ref: null,
  created_at: '2026-12-20T00:00:00Z',
  evicted_at: null,
};
const pending = {
  id: 'j',
  display_name: '申请一',
  conversation_id: 'c',
  research_task_id: null,
  status: 'awaiting_approval',
  provider: 'huggingface',
  requested_by: 'agent',
  uri: 'openai/gsm8k',
  target_domain: 'compute_asset',
  asset_category: 'dataset',
  notes: '',
  revision: null,
  allow_patterns: [],
  preflight_json: {
    files: [
      { path: 'a', size: null },
      { path: 'b', size: 5 },
    ],
  },
  estimated_bytes: null,
  downloaded_bytes: 0,
  speed_bps: 0,
  error_code: null,
  error_message: null,
  digest_changed: false,
  created_at: base.created_at,
  rejection_reason: null,
  redownload_asset_id: null,
  result_asset_id: null as string | null,
  result_source_id: null as string | null,
};
const done = {
  ...pending,
  id: 'k',
  display_name: '完成二',
  status: 'completed',
  result_asset_id: 'a',
  digest_changed: true,
};
type Call = { path: string; method: string; options: RequestInit };
let calls: Call[],
  assets: (typeof base)[],
  jobs: (typeof pending)[],
  reserved: number,
  enabled: boolean,
  healthy: boolean;
let probeFailed: boolean;
let omitVolume: boolean;
let readOnlyVolume: boolean;
let details: Record<string, unknown>,
  respond: (call: Call) => Response | Promise<Response> | undefined;
const ok = (x: unknown) => Response.json(x);
const failure = (code: string, status = 409) =>
  Response.json({ code, error_code: code }, { status });
const writes = () => calls.filter((c) => c.method !== 'GET');
const lastBody = () => JSON.parse(String(writes().at(-1)?.options.body));
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const click = (name: string | RegExp) => fireEvent.click(button(name));
const change = (label: RegExp, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const tab = (name: RegExp) => screen.getByRole('tab', { name });
const ready = (name: string) => waitFor(() => expect(button(name)).toBeEnabled());
function mount(path = '/sources?tab=assets', refresh = vi.fn()) {
  const router = createMemoryRouter(
    [
      { path: '/sources', element: <SourcesPage /> },
      { path: '/chat/:conversationId', element: <ChatPage /> },
      { path: '/system', element: <SystemPage /> },
    ],
    { initialEntries: [path] },
  );
  const view = render(
    <WorkspaceContext.Provider value={{ version: 0, refresh }}>
      <RouterProvider router={router} />
    </WorkspaceContext.Provider>,
  );
  return { ...view, router };
}
beforeEach(() => {
  calls = [];
  assets = [base];
  jobs = [pending, done];
  reserved = 5 * MB;
  healthy = enabled = true;
  probeFailed = false;
  omitVolume = readOnlyVolume = false;
  details = {};
  respond = () => undefined;
  const namespace = crypto.randomUUID();
  vi.stubGlobal('fetch', async (path: string, options: RequestInit = {}) => {
    const c = { path, method: options.method ?? 'GET', options };
    calls.push(c);
    const override = respond(c);
    if (override) return override;
    const url = new URL(path, 'http://localhost'),
      p = url.pathname;
    const quota = {
      used_bytes: 80 * MB,
      reserved_bytes: reserved,
      vault_quota_bytes: 100 * MB,
      available_bytes: 20 * MB - reserved,
    };
    if (p === '/api/coding-bridge')
      return ok({ feature_enabled: false, configured: false, active_delegations: [] });
    if (p === '/api/external-mcp/overview')
      return ok({
        feature_enabled: false,
        clients: [],
        settings: { enabled: false },
        stats_24h: { active_clients: 0, total_calls: 0 },
      });
    if (p === root) return ok({ items: assets, total: assets.length, quota });
    if (p === policy)
      return ok({
        allowed_domains: ['huggingface.co', 'modelscope.cn', 'arxiv.org'],
        hf_mirror_url: null,
        downloads_enabled: enabled,
        revision: 2,
        auto_approve_max_bytes: MB,
        vault_quota_bytes: 100 * MB,
      });
    if (p === queue)
      return ok({
        items: jobs,
        pending_approval_count: jobs.filter((j) => j.status === 'awaiting_approval').length,
        active_count: jobs.filter((j) => j.status === 'downloading').length,
      });
    if (p === root + '/uploads')
      return ok({
        upload_id: 'u',
        chunk_size: 8 * MB,
        total_chunks: 2,
        expires_at: base.created_at,
      });
    if (p.startsWith(root + '/uploads/')) return ok({ cancelled: true });
    if (p.startsWith(root + '/'))
      return ok({
        ...assets.find((a) => p === root + '/' + a.id),
        preview_json: { columns: ['列'], rows: [[null]] },
        active_usages: [],
        history_reference_count: 0,
        can_redownload: false,
        storage_relpath: null,
        manifest_relpath: null,
        ...details,
      });
    if (p === '/api/sources') return ok([{ id: 's', title: '资料甲', kind: 'text' }]);
    if (p === '/api/readiness')
      return ok({
        checked_at: 1,
        cached: false,
        status: 'ready',
        compute_assets: omitVolume
          ? undefined
          : {
              ...quota,
              ok: healthy && !probeFailed,
              writable: probeFailed ? undefined : healthy && !readOnlyVolume,
              pending_approval_count: 2,
              active_count: 1,
            },
        layers: {
          process: { ok: true },
          foundation: {
            ok: true,
            database: { ok: true },
            migration: { ok: true },
            receipts: { ok: true },
            directories: {
              ok: true,
              items: {
                workspace_path: '/work',
                skills_path: '/tools',
                mcp_path: '/servers',
                custom_path: '/custom',
                writable: true,
              },
            },
          },
          execution: { ok: true, state: 'ready', redis: {}, active_runs: 0 },
          backlog: { ok: true, queued_runs: 0, due_dispatches: 0, retrying_dispatches: 0 },
        },
      });
    if (p.includes('model-health'))
      return ok({ total_requests: 0, channels: [], recent_failures: [] });
    if (p.includes('client-state')) return ok({ namespace, contract_version: 1 });
    if (p.endsWith('/snapshot')) return ok(testSnapshot(p.split('/')[3]));
    if (p.endsWith('/research-task')) return ok(null);
    if (p.includes('/model-capabilities')) return ok({ levels: ['low'], default_level: 'low' });
    return ok(p.includes('/page') ? { items: [], next_cursor: null } : []);
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('F01 全局标签持久化，阅读入口保留，会话作用域不暴露资产', async () => {
  const { router } = mount('/sources');
  await screen.findByText('资料甲');
  expect(tab(/^阅读材料/)).toHaveAttribute('aria-selected', 'true');
  expect(screen.getByLabelText('搜索材料')).toBeVisible();
  expect(screen.getByText('已交付文件')).toBeVisible();
  expect(button('删除材料 资料甲')).toBeEnabled();
  click('导入材料');
  expect(screen.getByLabelText('上传材料文件')).toBeInTheDocument();
  click('关闭导入材料');
  fireEvent.click(tab(/^数据与模型/));
  await screen.findByText(base.name);
  expect(router.state.location.search).toContain('tab=assets');
  fireEvent.click(tab(/^下载管理/));
  await screen.findByText(done.display_name);
  expect(router.state.location.search).toContain('tab=downloads');
  await act(() => router.navigate('/sources?tab=downloads&conversation_id=c'));
  expect(screen.getByText('会话材料')).toBeVisible();
  expect(screen.queryByRole('tab')).toBeNull();
  expect(screen.queryByText('受控下载')).toBeNull();
});
it('F02 跨页分类占用、85% 定位最大就绪项、100% 拦截', async () => {
  respond = ({ path }) =>
    path.startsWith(root) && !path.includes(root + '/')
      ? ok({
          total: 2,
          items: path.includes('offset=1')
            ? [{ ...base, byte_size: 60 * MB }]
            : [{ ...base, id: 'b', name: '小包', category: 'package', byte_size: 20 * MB }],
          quota: {
            used_bytes: 80 * MB,
            reserved_bytes: reserved,
            vault_quota_bytes: 100 * MB,
            available_bytes: 20 * MB - reserved,
          },
        })
      : undefined;
  const { unmount } = mount();
  await screen.findByText(/数据集 60.0 MB/);
  expect(screen.getByText(/5.0 MB 预占/)).toHaveTextContent('85%');
  click('定位最大闲置资产');
  await screen.findByText('列');
  expect(calls.filter((c) => c.path === root + '/a')).toHaveLength(1);
  unmount();
  reserved = 20 * MB;
  mount();
  await screen.findByText(/配额已满/);
  for (const name of ['上传数据/模型', '受控下载']) {
    expect(button(name)).toBeDisabled();
    expect(button(name)).toHaveAccessibleDescription(/配额/);
  }
});
function pick(size = 8 * MB + 3) {
  const file = new File([new Uint8Array(size > 20 * MB ? 1 : size)], '中文.csv');
  if (size > 20 * MB) Object.defineProperty(file, 'size', { value: size });
  fireEvent.change(screen.getByLabelText('选择数据或模型文件'), { target: { files: [file] } });
}
it('F03 拦超限、空名称，顺序上传真实二进制分片并完成', async () => {
  mount();
  await ready('上传数据/模型');
  click('上传数据/模型');
  pick(5 * 1024 * MB);
  expect(screen.getByRole('alert')).toHaveTextContent('4 GB');
  pick(16 * MB);
  expect(screen.getByRole('alert')).toHaveTextContent('剩余');
  pick();
  change(/展示名称/, ' ');
  click('开始分片上传');
  expect(screen.getByRole('alert')).toHaveTextContent('展示名称');
  expect(writes()).toHaveLength(0);
  change(/展示名称/, '语料');
  click('开始分片上传');
  await waitFor(() => expect(writes()).toHaveLength(4));
  expect(writes().map((x) => x.method + ' ' + x.path.slice(root.length))).toEqual([
    'POST /uploads',
    'PUT /uploads/u/chunks/0',
    'PUT /uploads/u/chunks/1',
    'POST /uploads/u/complete',
  ]);
  expect(
    writes()
      .slice(1, 3)
      .map((x) => (x.options.body as Blob).size),
  ).toEqual([8 * MB, 3]);
  expect(new Headers(writes()[1].options.headers).get('Content-Type')).toBe(
    'application/octet-stream',
  );
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});
it.each(['取消', 'Escape', '卸载'])('F03 %s 中止在途分片并释放预占', async (how) => {
  respond = (c) => (c.method === 'PUT' ? new Promise(() => {}) : undefined);
  const { unmount } = mount();
  await ready('上传数据/模型');
  click('上传数据/模型');
  pick();
  fireEvent.keyDown(screen.getByLabelText(/展示名称/), {
    key: 'Escape',
    keyCode: 229,
    isComposing: true,
  });
  click('开始分片上传');
  await waitFor(() => expect(writes()).toHaveLength(2));
  if (how === '取消') click(how);
  else if (how === '卸载') unmount();
  else fireEvent.keyDown(screen.getByRole('dialog'), { key: how });
  expect(writes()[1].options.signal?.aborted).toBe(true);
  await waitFor(() =>
    expect(writes().at(-1)).toMatchObject({ method: 'DELETE', path: root + '/uploads/u' }),
  );
});
it.each([
  [{ columns: ['x', 'y'], rows: [[7, null]], row_count: 12 }, '—'],
  [{ columns: ['q'], rows: [{ q: '对象样本' }] }, '对象样本'],
  [{ files: [{ path: 'data/test.csv', size: 9 }], truncated: true }, 'data/test.csv'],
  [{ sample_unavailable: true }, /超出轻量抽样/],
  [{ filename: 'a.gguf' }, /a.gguf/],
] as const)('F04 仅展开时加载 %j', async (preview_json, text) => {
  details = { preview_json };
  mount();
  await screen.findByText(base.name);
  expect(calls.some((c) => c.path === root + '/a')).toBe(false);
  click('查看抽样');
  expect(await screen.findByText(text)).toBeVisible();
  click('收起抽样');
  expect(screen.queryByText(text)).toBeNull();
});
it('F04 切换和收起终止旧详情，中文合成期间不筛掉条目', async () => {
  assets.push({ ...base, id: 'b', name: '小包' });
  respond = (c) => (c.path.startsWith(root + '/') ? new Promise(() => {}) : undefined);
  mount();
  await screen.findByText(base.name);
  const input = screen.getByLabelText('筛选数据与模型');
  fireEvent.compositionStart(input);
  change(/筛选数据与模型/, 'x');
  expect(screen.getByText(base.name)).toBeVisible();
  fireEvent.compositionEnd(input);
  expect(screen.queryByText(base.name)).toBeNull();
  change(/筛选数据与模型/, '');
  for (const id of ['a', 'b'])
    fireEvent.click(
      within(
        screen.getByRole('article', { name: assets.find((a) => a.id === id)!.name }),
      ).getByText('查看抽样'),
    );
  click('收起抽样');
  for (const id of ['a', 'b'])
    expect(calls.find((c) => c.path === root + '/' + id)?.options.signal?.aborted).toBe(true);
});
it('F05 本地清理警示、占用与并发历史引用确认、元信息白名单', async () => {
  mount();
  await screen.findByText(base.name);
  click('清理本地文件');
  await screen.findByText(/无法自动重新拉取/);
  click('取消');
  details = { active_usages: [{ label: '实验甲' }] };
  click('彻底删除');
  await screen.findByText(/实验甲/);
  expect(button('确认彻底删除')).toBeDisabled();
  click('取消');
  details = { status: 'evicted' };
  click('彻底删除');
  await screen.findByText(/释放 0 B/);
  respond = (c) => (c.method === 'DELETE' ? failure('asset_has_history_references') : undefined);
  click('确认彻底删除');
  await screen.findByText('确认删除（保留历史只读摘录）');
  respond = (c) => (c.method === 'DELETE' ? failure('asset_in_use') : undefined);
  click('确认删除（保留历史只读摘录）');
  await screen.findByText(/占用/);
  expect(writes().at(-1)?.path).toContain('confirm_with_references=true');
  expect(button(/确认删除/)).toBeDisabled();
  click('取消');
  click('编辑备注');
  change(/备注说明/, '新用途');
  click('保存修改');
  expect(lastBody()).toEqual({ name: base.name, tags: ['评测'], notes: '新用途' });
});

it.each(['HuggingFace', 'ModelScope'])(
  'F06 %s 允许简写、保留子集，阅读仅直链，报错保稿',
  async (provider) => {
    respond = (c) => (c.method === 'POST' ? failure('domain_not_allowed', 403) : undefined);
    mount();
    await ready('受控下载');
    click('受控下载');
    click(/阅读材料（PDF/);
    expect(button('HuggingFace')).toBeDisabled();
    expect(button('ModelScope')).toBeDisabled();
    expect(button('公开直链')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByText('资产分类')).toBeNull();
    expect(screen.queryByLabelText(/锁定分支/)).toBeNull();
    change(/仓库地址/, 'org/repo');
    change(/展示名称/, '新下载');
    click('加入受控下载队列');
    expect(writes()).toHaveLength(0);
    click(/数据与模型（供实验/);
    click(provider);
    change(/子集过滤/, 'a,b' + '\n' + ' c');
    click('加入受控下载队列');
    await screen.findByText(/来源域名不在白名单内或不是公开地址/);
    expect(lastBody()).toMatchObject({
      uri: 'org/repo',
      allow_patterns: ['a', 'b', 'c'],
      provider: provider.toLowerCase(),
    });
    expect(screen.getByLabelText(/展示名称/)).toHaveValue('新下载');
  },
);
it('F07 分区和状态筛选，预检、指纹变更、跳转、删除与离线拦截', async () => {
  enabled = false;
  jobs.push({ ...pending, id: 'x', status: 'failed', display_name: '失败三' });
  assets = [{ ...base, status: 'evicted', origin_type: 'huggingface', origin_uri: 'a/b' }];
  mount('/sources?tab=downloads');
  await screen.findByText(/2 个文件.*体积未知/);
  expect(screen.getByText(/上游指纹已变更.*恢复/)).toBeVisible();
  for (const name of ['受控下载', '批准下载', '重试']) {
    expect(button(name)).toBeDisabled();
    expect(button(name)).toHaveAccessibleDescription(
      offlineNotice + '本地上传、查看和清理仍可用。',
    );
  }
  click('阅读材料');
  expect(screen.queryByText('申请一')).toBeNull();
  click('全部分区');
  click('已完成');
  expect(screen.queryByText('失败三')).toBeNull();
  expect(button('删除')).toBeEnabled();
  click('查看资产');
  await screen.findByText('列');
  expect(button('重新拉取')).toBeDisabled();
  expect(button('重新拉取')).toHaveAccessibleDescription(/离线/);
});
it('F07 队列批准、驳回理由、取消、重试和终态删除分开请求', async () => {
  jobs.push(
    { ...pending, id: 'x', display_name: '失败三', status: 'failed' },
    { ...pending, id: 'z', display_name: '活跃四', status: 'downloading' },
  );
  mount('/sources?tab=downloads');
  await ready('批准下载');
  click('批准下载');
  await ready('驳回');
  click('驳回');
  change(/驳回原因/, '过大');
  click('确认驳回');
  expect(lastBody()).toMatchObject({ reason: '过大' });
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await ready('取消下载');
  click('取消下载');
  await ready('重试');
  click('重试');
  await waitFor(() =>
    expect(within(screen.getByRole('article', { name: '完成二' })).getByText('删除')).toBeEnabled(),
  );
  fireEvent.click(within(screen.getByRole('article', { name: '完成二' })).getByText('删除'));
  expect(writes().map((c) => c.path)).toEqual(
    ['j/approve', 'j/reject', 'z/cancel', 'x/retry', 'k'].map((s) => queue + '/' + s),
  );
  expect(writes().at(-1)?.method).toBe('DELETE');
});
it('F08 策略纯域名与镜像校验、配额下限、冲突后主动重载', async () => {
  mount('/sources?tab=downloads');
  fireEvent.click(await screen.findByRole('link', { name: /白名单与配额策略/ }));
  await screen.findByLabelText(/允许域名/);
  change(/允许域名/, 'https://example.org');
  click('保存策略');
  expect(screen.getByRole('alert')).toHaveTextContent('纯域名');
  change(/允许域名/, 'example.org');
  change(/镜像源地址/, 'https://a.org/x');
  click('保存策略');
  expect(screen.getByRole('alert')).toHaveTextContent('https://');
  change(/镜像源地址/, '');
  change(/总磁盘配额/, '0.09');
  click('保存策略');
  expect(screen.getByRole('alert')).toHaveTextContent('0.1 GB');
  expect(writes()).toHaveLength(0);
  change(/总磁盘配额/, '1');
  respond = (c) => (c.method === 'PATCH' ? failure('quota_exceeded') : undefined);
  click('保存策略');
  await screen.findByText(/磁盘配额不足/);
  expect(lastBody()).toMatchObject({ expected_revision: 2, vault_quota_bytes: 1073741824 });
  respond = (c) => (c.method === 'PATCH' ? failure('revision_conflict') : undefined);
  click('保存策略');
  await ready('重新加载最新配置');
  expect(screen.getByLabelText(/允许域名/)).toHaveValue('example.org');
  click('重新加载最新配置');
  await waitFor(() =>
    expect(screen.getByLabelText(/允许域名/)).toHaveValue(
      'huggingface.co\nmodelscope.cn\narxiv.org',
    ),
  );
});
it('F09 同会话审批分页，后台取消、拒绝与批准不锁输入，三工具中文名', async () => {
  jobs.push(
    { ...pending, id: 'd', display_name: '另一个', conversation_id: 'other' },
    { ...pending, id: 'x', status: 'downloading', display_name: '活跃三' },
  );
  mount('/chat/c');
  await screen.findByText(/申请外部下载.*申请一/);
  expect(screen.getByText(/1 \/ 2 条/)).toBeVisible();
  const input = await screen.findByRole('textbox');
  await waitFor(() => expect(input).toBeEnabled());
  fireEvent.change(input, { target: { value: '继续研究' } });
  await waitFor(() => expect(button('发送')).toBeEnabled());
  click('下一条下载');
  expect(screen.getByText('活跃三')).toBeVisible();
  click('取消');
  await ready('上一条下载');
  click('上一条下载');
  await ready('拒绝');
  click('拒绝');
  change(/驳回原因/, '换小样');
  click('确认驳回');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await ready('批准下载');
  click('批准下载');
  expect(
    writes()
      .filter((c) => c.path.startsWith(queue))
      .map((c) => c.path),
  ).toEqual(['/api/downloads/x/cancel', '/api/downloads/j/reject', '/api/downloads/j/approve']);
  expect(input).toHaveValue('继续研究');
  expect(input).toBeEnabled();
  expect(button('发送')).toBeEnabled();
  expect(
    ['list_compute_assets', 'inspect_compute_asset', 'request_external_download'].map((x) =>
      toolLabel(x),
    ),
  ).toEqual(['查看数据与模型', '抽样检查数据与模型', '申请外部下载']);
});
it('F05 在线来源清理可恢复，历史引用首次确认携带保留标记', async () => {
  assets = [{ ...base, origin_type: 'modelscope', origin_uri: 'Qwen/repo' }];
  details = { status: 'ready', can_redownload: false, history_reference_count: 3 };
  mount();
  await screen.findByText(base.name);
  click('清理本地文件');
  await screen.findByText(/点击「重新拉取」恢复/);
  expect(button('确认清理本地文件')).not.toHaveClass('button-danger');
  expect(screen.queryByText(/无法自动重新拉取/)).toBeNull();
  click('取消');
  click('彻底删除');
  await screen.findByText(/3个历史实验/);
  click('确认删除（保留历史只读摘录）');
  expect(writes()[0].path).toContain('confirm_with_references=true');
});
it.each([409, 422])('F06 阅读直链省略仓库配置，%i 不清空表单', async (status) => {
  respond = (c) =>
    c.method === 'POST'
      ? failure(status === 409 ? 'quota_exceeded' : 'invalid_direct_request', status)
      : undefined;
  mount('/sources');
  await ready('受控下载');
  click('受控下载');
  change(/仓库地址/, 'https://arxiv.org/a.zip');
  change(/展示名称/, '论文');
  click('加入受控下载队列');
  expect(writes()).toHaveLength(0);
  change(/仓库地址/, 'https://arxiv.org/a.pdf');
  click('加入受控下载队列');
  expect(await screen.findByRole('alert')).toHaveTextContent(status === 409 ? /磁盘配额不足/ : /地址|来源|输入/);
  expect(lastBody()).toMatchObject({
    target_domain: 'reading_source',
    provider: 'direct_url',
    asset_category: null,
    revision: null,
    allow_patterns: [],
  });
  expect(screen.getByLabelText(/展示名称/)).toHaveValue('论文');
});
it('F07 在线重拉进入队列，已保存材料直达详情', async () => {
  assets = [{ ...base, status: 'evicted', origin_type: 'huggingface', origin_uri: 'a/b' }];
  jobs = [
    { ...done, target_domain: 'reading_source', result_asset_id: null, result_source_id: 's' },
  ];
  mount();
  await screen.findByText(base.name);
  click('重新拉取');
  expect(await screen.findByRole('link', { name: '查看材料' })).toHaveAttribute(
    'href',
    '/sources/s',
  );
  expect(writes()[0]).toMatchObject({ method: 'POST', path: root + '/a/redownload' });
});
it('F09 换会话取消旧请求，不携带服务端不支持的会话筛选', async () => {
  respond = (c) => (c.path.startsWith(queue + '?') ? new Promise(() => {}) : undefined);
  const { router } = mount('/chat/c');
  await waitFor(() => expect(calls.some((c) => c.path.startsWith(queue))).toBe(true));
  const first = calls.find((c) => c.path.startsWith(queue))!;
  expect(first.path).not.toContain('conversation_id');
  respond = () => undefined;
  await act(() => router.navigate('/chat/other'));
  expect(first.options.signal?.aborted).toBe(true);
  expect(screen.queryByRole('region', { name: '待批准操作' })).toBeNull();
});
it.each([true, false])('F10 顶层卷健康 %s 计入六项基础依赖', async (ok) => {
  healthy = ok;
  mount('/system');
  const foundation = await screen.findByRole('region', { name: '基础依赖' });
  expect(foundation).toHaveTextContent(ok ? '6 / 6 正常' : '5 / 6 正常');
  expect(foundation).toHaveTextContent(
    ok ? /数据与模型卷正常.*已用 80.0 MB.*待审批 2/ : /数据与模型卷未就绪/,
  );
});

it('F10 未上报卷时保留五项基础依赖', async () => {
  omitVolume = true;
  mount('/system');
  const foundation = await screen.findByRole('region', { name: '基础依赖' });
  expect(foundation).toHaveTextContent('5 / 5 正常');
  expect(foundation).not.toHaveTextContent('数据与模型卷');
});

it('F10 卷探测成功但不可写时仅五项正常', async () => {
  readOnlyVolume = true;
  mount('/system');
  const foundation = await screen.findByRole('region', { name: '基础依赖' });
  expect(foundation).toHaveTextContent('5 / 6 正常');
  expect(foundation).toHaveTextContent('数据与模型卷未就绪资产卷不可读写');
});

it('F10 工作目录使用中文标签，未知路径去掉后缀', async () => {
  mount('/system');
  const foundation = await screen.findByRole('region', { name: '基础依赖' });
  expect(foundation).toHaveTextContent(
    '工作区: /work；技能目录: /tools；MCP 目录: /servers；custom: /custom',
  );
  expect(foundation).not.toHaveTextContent(/workspace:|skills:|mcp:|_path|writable/);
});

const inventoryReads = () => calls.filter((c) => c.path.startsWith(root + '?')).length;
const queueReads = () => calls.filter((c) => c.path.startsWith(queue + '?')).length;
const settingsPage = '/sources?tab=downloads&view=settings';
it.each(['取消', '卸载'])('F03 A-P1-2 初始化挂起时%s，迟到的会话仍须清理', async (how) => {
  let resolve!: (r: Response) => void;
  respond = (c) =>
    c.path === root + '/uploads'
      ? new Promise<Response>((done, reject) => {
          resolve = done;
          c.options.signal?.addEventListener('abort', () =>
            reject(new DOMException('取消', 'AbortError')),
          );
        })
      : undefined;
  const { unmount } = mount();
  await ready('上传数据/模型');
  click('上传数据/模型');
  pick(12);
  click('开始分片上传');
  expect(writes()).toHaveLength(1);
  const reads = inventoryReads();
  if (how === '取消') click('取消');
  else unmount();
  await act(async () => resolve(ok({ upload_id: 'late/1', total_chunks: 1, chunk_size: 8 * MB })));
  expect(writes().map((c) => c.method)).toEqual(['POST', 'DELETE']);
  expect(writes()[0].options.signal).toBeUndefined();
  expect(writes()[1]).toMatchObject({
    path: root + '/uploads/late%2F1',
    options: { keepalive: true },
  });
  if (how === '取消') expect(inventoryReads()).toBeGreaterThan(reads);
});
it.each(['上传数据/模型', '编辑备注', '受控下载', '保存策略'])(
  'F03 A-P1-3 %s 表单清除默认留白与多余边框',
  async (name) => {
    mount(name === '保存策略' ? settingsPage : undefined);
    await screen.findByText(name === '保存策略' ? '受控下载策略与配额设置' : base.name);
    if (name !== '保存策略') click(name);
    const group = screen
      .getByLabelText(name === '保存策略' ? /允许域名/ : /展示名称/)
      .closest('fieldset');
    expect(group).toHaveClass('m-0', '[&_label]:m-0');
    expect(group).toHaveClass('border-0', 'p-0');
  },
);
it('F07 B-P1-1 最近百条与补查重叠时按时间倒序且保留新状态', async () => {
  const newer = { ...done, created_at: '2026-12-21T00:00:00Z' };
  const older = {
    ...pending,
    id: 'old',
    display_name: '早期申请',
    created_at: '2026-12-17T00:00:00Z',
  };
  const history = Array.from({ length: 98 }, (_, i) => ({
    ...done,
    id: 'h' + i,
    display_name: '记录' + i,
    created_at: '2026-12-18T00:00:00Z',
  }));
  respond = ({ path }) => {
    if (!path.startsWith(queue + '?')) return;
    const status = new URLSearchParams(path.split('?')[1]).get('status');
    const items = !status
      ? [newer, pending, ...history]
      : status === 'awaiting_approval'
        ? [older]
        : status === 'downloading'
          ? [{ ...pending, status }]
          : [];
    return ok({ items, active_count: 1, pending_approval_count: 1 });
  };
  mount('/sources?tab=downloads');
  await screen.findByText('早期申请');
  const rows = screen.getAllByRole('article');
  expect(rows).toHaveLength(101);
  expect.soft(rows[0]).toHaveAccessibleName(done.display_name);
  expect.soft(rows.at(-1)).toHaveAccessibleName('早期申请');
  expect(screen.getByRole('article', { name: pending.display_name })).toHaveTextContent('下载中');
});
it('F06 B-P1-2 仅归一化后相同的下载请求复用操作号，冲突和预检错误可读', async () => {
  respond = (c) =>
    c.method === 'POST'
      ? writes().length === 3
        ? failure('operation_conflict')
        : failure('preflight_failed', 422)
      : undefined;
  mount();
  await ready('受控下载');
  click('受控下载');
  change(/仓库地址/, 'org/repo');
  change(/展示名称/, '测试');
  const keys = [];
  for (const name of ['测试', ' 测试 ', '新任务']) {
    change(/展示名称/, name);
    click('加入受控下载队列');
    const error = await screen.findByRole('alert');
    expect.soft(error).toHaveTextContent(name === '新任务' ? /操作.*冲突/ : /预检失败/);
    keys.push(lastBody().operation_id);
  }
  expect(keys[0]).toBeTruthy();
  expect(keys[1]).toBe(keys[0]);
  expect(keys[2]).not.toBe(keys[1]);
});
it('F08 B-P1-3 只修改域名时保持原有 100 MiB 字节值', async () => {
  mount(settingsPage);
  await screen.findByLabelText(/允许域名/);
  change(/允许域名/, 'example.org');
  click('保存策略');
  expect(lastBody().vault_quota_bytes).toBe(104857600);
  await screen.findByText('受控下载策略已保存');
});
it('F08 B-P1-3 低一字节拦截，恰好 100 MiB 放行，旧占用不拦 PATCH 且 409 刷新', async () => {
  reserved = 30 * MB;
  mount(settingsPage);
  await screen.findByText(/110.0 MB/);
  change(/总磁盘配额/, String(104857599 / 1073741824));
  click('保存策略');
  expect(
    within(screen.getByLabelText(/总磁盘配额/).closest('fieldset')!).getByRole('alert'),
  ).toHaveTextContent('100 MiB');
  expect(writes()).toHaveLength(0);
  change(/总磁盘配额/, '0.09765625');
  const reads = inventoryReads();
  reserved = 22 * MB;
  respond = (c) => (c.method === 'PATCH' ? failure('quota_exceeded') : undefined);
  click('保存策略');
  expect(writes()[0]?.method).toBe('PATCH');
  expect(lastBody().vault_quota_bytes).toBe(104857600);
  await screen.findByText(/磁盘配额不足/);
  await screen.findByText(/102.0 MB/);
  expect(inventoryReads()).toBeGreaterThan(reads);
});
it.each(['/chat/c', '/sources?tab=assets'])(
  'F09 B-P1-4 %s 等待策略时中性禁用，失败才告警并告知等待秒数',
  async (path) => {
    let resolve!: (r: Response) => void;
    respond = (c) =>
      c.path === policy
        ? new Promise<Response>((done) => {
            resolve = done;
          })
        : undefined;
    mount(path);
    const target = await screen.findByRole('button', {
      name: path.startsWith('/chat') ? '批准下载' : '受控下载',
    });
    await waitFor(() => expect(resolve).toBeTypeOf('function'));
    expect(target).toBeDisabled();
    expect.soft(screen.queryByRole('alert')).toBeNull();
    expect.soft(target).toHaveAccessibleDescription(/正在.*策略/);
    const label = document.getElementById(target.getAttribute('aria-describedby')!);
    expect.soft(label).not.toHaveClass('text-danger');
    await act(async () =>
      resolve(
        Response.json({ code: 'rate_limited' }, { status: 429, headers: { 'Retry-After': '17' } }),
      ),
    );
    expect(target).toBeDisabled();
    expect(
      screen.getAllByRole('alert').some((el) => /请求过于频繁.*17\s*秒/.test(el.textContent ?? '')),
    ).toBe(true);
  },
);
it('F07 visibilitychange 隐藏暂停轮询，恢复立即查询并广播资产下载完成', async () => {
  const refresh = vi.fn();
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  jobs = [pending];
  vi.useFakeTimers();
  mount('/sources?tab=downloads', refresh);
  const advance = async (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  await advance(0);
  expect(queueReads()).toBe(1);
  await advance(3000);
  expect(queueReads()).toBe(2);
  visibility.mockReturnValue('hidden');
  fireEvent(document, new Event('visibilitychange'));
  await advance(9000);
  expect(queueReads()).toBe(2);
  jobs = [{ ...done, id: pending.id }];
  visibility.mockReturnValue('visible');
  fireEvent(document, new Event('visibilitychange'));
  await advance(0);
  expect(queueReads()).toBe(3);
  expect(screen.getByText(done.display_name)).toBeVisible();
  expect(refresh).toHaveBeenCalledTimes(1);
  await advance(6000);
  expect(queueReads()).toBe(3);
});
it('F09 对话流 request_external_download 完成时无须等本轮结束即可刷新审批卡', async () => {
  class Stream extends EventTarget {
    static latest: Stream;
    constructor() {
      super();
      Stream.latest = this;
    }
    close() {}
  }
  vi.stubGlobal('EventSource', Stream);
  jobs = [];
  const item = {
    id: 'tool',
    kind: 'tool_call' as const,
    name: 'request_external_download',
    status: 'running',
  };
  respond = (c) =>
    c.path.endsWith('/snapshot')
      ? ok(
          testSnapshot('c', {
            active_turn_id: 'r',
            turns: [testTurn({ id: 'r', conversation_id: 'c', status: 'running', items: [item] })],
          }),
        )
      : undefined;
  mount('/chat/c');
  await waitFor(() => expect(Stream.latest).toBeDefined());
  await waitFor(() => expect(queueReads()).toBeGreaterThanOrEqual(2));
  expect(screen.queryByRole('region', { name: '待批准操作' })).toBeNull();
  const before = queueReads();
  jobs = [pending];
  await act(async () => {
    Stream.latest.dispatchEvent(
      new MessageEvent('conversation', {
        data: JSON.stringify({
          sequence: 2,
          kind: 'item_completed',
          run_id: 'r',
          data: { item: { ...item, status: 'completed' } },
        }),
      }),
    );
  });
  expect(await screen.findByRole('region', { name: '待批准操作' })).toHaveTextContent('申请一');
  expect(queueReads()).toBeGreaterThan(before);
});
it('F01 空会话参数仍为全局，离线且配额不可读时说明上传限制，提示始终在标签下', async () => {
  enabled = false;
  respond = (c) => (c.path.startsWith(root + '?') ? failure('unavailable', 503) : undefined);
  mount('/sources?conversation_id=&tab=assets');
  await screen.findByText(offlineNotice);
  expect(screen.queryByText(/EXTERNAL_DOWNLOADS_ENABLED/)).toBeNull();
  const upload = button('上传数据/模型');
  expect(upload).toBeDisabled();
  expect(upload).toHaveAccessibleDescription(/配额/);
  expect(screen.queryByText(/本地上传、查看和清理仍可用/)).toBeNull();
  for (const name of [/^数据与模型/, /^阅读材料/, /^下载管理/]) {
    fireEvent.click(tab(name));
    if (name.test('阅读材料')) {
      expect(screen.queryByText(offlineNotice)).toBeNull();
      expect(screen.queryByRole('button', { name: '受控下载' })).toBeNull();
      continue;
    }
    expect(
      tab(name).compareDocumentPosition(screen.getByText(offlineNotice)) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  }
});
it('F02 重复定位已展开资产仍滚动，空表头有提示', async () => {
  details = { preview_json: { columns: ['表头'], rows: [] } };
  mount('/sources?tab=assets&asset=a');
  await screen.findByText('表头');
  const row = screen.getByRole('article', { name: base.name });
  row.scrollIntoView = vi.fn();
  click('定位最大闲置资产');
  expect(row.scrollIntoView).toHaveBeenCalled();
  expect(screen.getByText(/已定位.*中文语料/)).toBeVisible();
  expect(screen.getByText(/仅有表头/)).toBeVisible();
  expect(calls.filter((c) => c.path === root + '/a')).toHaveLength(1);
});
it.each([0, 100 * MB])('F02 配额 %i 时进度条和文案避免除零与越界', async (total) => {
  respond = (c) =>
    c.path.startsWith(root + '?')
      ? ok({
          items: [base],
          total: 1,
          quota: {
            used_bytes: 105 * MB,
            reserved_bytes: MB,
            vault_quota_bytes: total,
            available_bytes: 0,
          },
        })
      : undefined;
  mount();
  const bar = await screen.findByRole('progressbar');
  expect(Number(bar.getAttribute('aria-valuenow'))).toBeLessThanOrEqual(100);
  expect(screen.getByRole('region', { name: '磁盘配额用量' })).not.toHaveTextContent(
    /Infinity|NaN|106%/,
  );
});
it('F08 大写 HTTPS 镜像按小写提交', async () => {
  mount(settingsPage);
  await screen.findByLabelText(/镜像源地址/);
  change(/镜像源地址/, 'HTTPS://HF-Mirror.COM');
  click('保存策略');
  expect(writes()[0]?.method).toBe('PATCH');
  expect(lastBody().hf_mirror_url).toBe('https://hf-mirror.com');
  await screen.findByText('受控下载策略已保存');
});
it('F04 详情 429 展示服务端给出的重试秒数', async () => {
  respond = (c) =>
    c.path === root + '/a'
      ? Response.json({ meta: { retry_after_seconds: 12 } }, { status: 429 })
      : undefined;
  mount();
  await screen.findByText(base.name);
  click('查看抽样');
  expect(await screen.findByRole('alert')).toHaveTextContent(/请求过于频繁.*12\s*秒/);
});
it.each(['编辑备注', '清理本地文件', '上传数据/模型'])(
  'F05 %s 遇到 404 或 409 后刷新列表与配额',
  async (name) => {
    respond = (c) =>
      c.method !== 'GET' ? failure('stale', name === '编辑备注' ? 404 : 409) : undefined;
    mount();
    await screen.findByText(base.name);
    const before = inventoryReads();
    click(name);
    if (name === '上传数据/模型') pick(3);
    const submit =
      name === '上传数据/模型'
        ? '开始分片上传'
        : name === '编辑备注'
          ? '保存修改'
          : '确认清理本地文件';
    await ready(submit);
    click(submit);
    await screen.findByText(name === '编辑备注' ? /记录已移除/ : /当前状态不允许此操作/);
    await waitFor(() => expect(inventoryReads()).toBeGreaterThan(before));
  },
);
it.each(['/chat/c', '/sources?tab=downloads'])('F07 %s 操作报错独占卡片底行', async (path) => {
  respond = (c) => (c.method === 'POST' ? failure('denied', 403) : undefined);
  mount(path);
  await waitFor(() => expect(button('批准下载')).toBeEnabled());
  click('批准下载');
  const alert = await screen.findByRole('alert');
  const card = alert.closest('article,section');
  expect(card?.lastElementChild?.contains(alert)).toBe(true);
  expect(card?.lastElementChild?.contains(button('批准下载'))).toBe(false);
});
it('F08 B-P1-3 服务端拒绝当前配额时即使新值大于旧占用也刷新配额', async () => {
  mount(settingsPage);
  await screen.findByText(/85.0 MB/);
  change(/总磁盘配额/, '1');
  const reads = inventoryReads();
  reserved = 7 * MB;
  respond = (c) => (c.method === 'PATCH' ? failure('quota_exceeded') : undefined);
  click('保存策略');
  await screen.findByText(/磁盘配额不足/);
  // 错误提示先渲染，重新获取配额的请求在下一轮 effect 中发起。
  await screen.findByText(/87.0 MB/);
  expect(inventoryReads()).toBeGreaterThan(reads);
  expect(screen.getByLabelText(/总磁盘配额/)).toHaveValue(1);
});
it('F10 未知探测异常不误报挂载权限', async () => {
  probeFailed = true;
  mount('/system');
  const section = await screen.findByRole('region', { name: '基础依赖' });
  expect(section).toHaveTextContent('状态探测失败');
  expect(section).not.toHaveTextContent('检查挂载权限');
});

it('下载策略旧链接定位轻量面板，只轮询连接器', async () => {
  vi.useFakeTimers();
  const { router } = mount(settingsPage);
  await act(async () => {});
  expect(screen.getByLabelText(/允许域名/)).toBeVisible();
  expect(router.state.location).toMatchObject({
    pathname: '/system',
    search: '?tab=integrations',
    hash: '#download-policy',
  });
  expect(
    calls
      .filter((c) => c.path.startsWith(queue) || c.path.startsWith(root))
      .map((c) => c.path)
      .sort(),
  ).toEqual([root + '?limit=1', policy]);
  expect(screen.getByRole('region', { name: '受控下载策略' })).toContainElement(button('保存策略'));
  expect(button('保存策略')).toHaveClass('button-secondary');
  const count = calls.length;
  await act(() => vi.advanceTimersByTimeAsync(5000));
  await act(() => vi.advanceTimersByTimeAsync(5000));
  expect(calls.slice(count).map((c) => c.path)).toEqual([
    '/api/coding-bridge',
    '/api/coding-bridge',
  ]);
  fireEvent.click(button('重新检查'));
  await act(async () => {});
  expect(
    calls
      .slice(count + 2)
      .map((c) => c.path)
      .sort(),
  ).toEqual(['/api/coding-bridge', '/api/external-mcp/overview', root + '?limit=1', policy].sort());
});
