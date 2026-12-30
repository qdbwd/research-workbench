import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { reasonText, toolLabel } from './externalMcpApi';
import { SystemPage } from './SystemPage';
import { Board } from '../research/ExperimentRuns';
import type { Detail } from '../research/experimentApi';
import { ChangeReview } from '../../shared/ui/components';
import type { ChangeSet } from '../../shared/types/types';
import { ChangesPage } from '../changes/ChangesPage';

const client = {
  id: 'abc',
  name: 'dot',
  status: 'active',
  revision: 3,
  token_prefix: 'prefix',
  allow_draft_write: false,
  allow_experiment_submit: false,
  require_experiment_approval: false,
  read_rpm_override: 70,
  write_rpm_override: null,
  total_calls: 1,
  blocked_calls: 1,
  created_at: '',
  updated_at: '',
  revoked_at: null,
  last_used_at: null,
};
const settings = {
  enabled: true,
  default_read_rpm: 60,
  default_write_rpm: 15,
  audit_retention_days: 30,
  audit_max_entries: 500,
  revision: 5,
  updated_at: '',
};
const overview = {
  feature_enabled: true,
  clients: [client],
  settings,
  endpoint_url: 'http://localhost/api/workbench-mcp',
  stats_24h: { total_calls: 8, blocked_calls: 1, active_clients: 1 },
};
const log = {
  id: '1',
  client_label: 'dot',
  client_id: 'abc',
  delegation_id: null,
  mode: 'desktop',
  tool_name: 'get_experiment_series',
  target_summary: '',
  outcome: 'blocked',
  reason_code: 'verifier_locked_forbidden',
  duration_ms: 8,
  request_id: 'q',
  created_at: '2026-01-01T00:00:00Z',
};
const page = { items: [log], next_cursor: null };
const json = (data: unknown, status = 200) => Response.json(data, { status });
const settle = () => act(async () => {});
const writes: { path: string; method: string; body: Record<string, unknown> }[] = [];
const paths: string[] = [];
afterEach(() => {
  cleanup();
  Reflect.deleteProperty(navigator, 'clipboard');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  writes.length = paths.length = 0;
});

async function mount(
  data: typeof overview = overview,
  reply?: (path: string, init: RequestInit) => Response | Promise<Response> | undefined,
) {
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    if (url.includes('/external-mcp/')) {
      const path = url.split('/external-mcp/')[1];
      paths.push(path);
      if (init.body)
        writes.push({ path, method: init.method!, body: JSON.parse(String(init.body)) });
      return reply?.(path, init) ?? json(path === 'overview' ? data : page);
    }
    if (url.includes('readiness'))
      return json({
        status: 'ready',
        checked_at: 1,
        layers: {
          process: {},
          foundation: { database: {}, migration: {}, receipts: {}, directories: {} },
          execution: { state: 'offline' },
          backlog: {},
        },
      });
    if (url.includes('model-health'))
      return json({ channels: [], recent_failures: [], total_requests: 0 });
    if (url.includes('coding-bridge'))
      return json({ feature_enabled: false, configured: false, active_delegations: [] });
    return json({ available: false });
  });
  render(
    <MemoryRouter initialEntries={["/system?tab=integrations"]}>
      <SystemPage />
    </MemoryRouter>,
  );
  await settle();
}
const panel = () => within(screen.getByRole('region', { name: '工作台外部接入服务' }));
async function switchPanel(name:RegExp){
  fireEvent.click(screen.getByRole('tab',{name}));
  await settle();
}
const summary = () =>
  within(screen.getByRole('region', { name: '执行器与队列' })).getByText('工作台外部接入服务')
    .parentElement!;
const button = (name: string | RegExp) => panel().getByRole('button', { name });
const click = async (name: string | RegExp) => {
  fireEvent.click(button(name));
  await settle();
};
const input = (name: RegExp) => screen.getByRole('textbox', { name });
function type(name: RegExp, value: string) {
  fireEvent.change(input(name), { target: { value } });
}
const toggle = (name: RegExp) => panel().getByRole('switch', { name });

it('R1 P1-1 弹窗重置表单组边框、内外边距和标签间距，撤销输入使用常规字重', async () => {
  await mount();
  await click('撤销');
  const confirm = screen.getByPlaceholderText('请输入上方完整客户端名称');
  expect(confirm.closest('fieldset')).toHaveClass('border-0', 'p-0', 'm-0', '[&_label]:m-0');
  expect(confirm.closest('label')).toHaveClass('font-medium');
  expect(confirm).toHaveClass('font-normal');
});

const experimentPermission = /允许向已锁定系列提交候选实验送评/;
const permitted = { ...client, allow_experiment_submit: true };
function expectApprovalOff() {
  const approval = toggle(/送评前/);
  expect(approval).toBeDisabled();
  expect(approval).toHaveAttribute('aria-checked', 'false');
}
const noSubmission = { allow_experiment_submit: false, require_experiment_approval: false };

it('R1 P1-2 签发时关闭送评取消人工批准，重新开启不恢复旧勾选', async () => {
  await mount(overview, (p) =>
    p === 'clients' ? json({ code: 'invalid_request' }, 422) : undefined,
  );
  await click('签发客户端凭证');
  type(/客户端名称/, '本机客户端');
  fireEvent.click(toggle(experimentPermission));
  fireEvent.click(toggle(/送评前/));
  expect(toggle(/送评前/)).toBeChecked();
  fireEvent.click(toggle(experimentPermission));
  expectApprovalOff();
  fireEvent.click(toggle(experimentPermission));
  expect(toggle(/送评前/)).not.toBeChecked();
  fireEvent.click(toggle(experimentPermission));
  await click('生成一次性凭证');
  expect(writes[0].body).toMatchObject(noSubmission);
});

it('R1 P1-2 编辑已有人工批准的客户端，关闭送评同步关闭下级权限', async () => {
  await mount({ ...overview, clients: [{ ...permitted, require_experiment_approval: true }] });
  await click('编辑权限');
  expect(toggle(/送评前/)).toBeChecked();
  fireEvent.click(toggle(experimentPermission));
  expectApprovalOff();
  fireEvent.click(toggle(experimentPermission));
  expect(toggle(/送评前/)).not.toBeChecked();
  fireEvent.click(toggle(experimentPermission));
  await click('保存修改');
  expect(writes[0].body).toMatchObject(noSubmission);
});

// 第一次保存返回冲突，总览随后返回其他窗口刚保存的状态。
function conflict(latest: typeof overview) {
  return (path: string, init: RequestInit) => {
    if (path === 'overview' && writes.length) return json(latest);
    if (init.body && writes.length === 1) return json({ code: 'revision_conflict' }, 409);
  };
}

it('R1 P1-2 409 他端关送评后屏蔽本地勾选，重试不携带孤立批准', async () => {
  await mount(
    { ...overview, clients: [permitted] },
    conflict({ ...overview, clients: [{ ...client, revision: 4 }] }),
  );
  await click('编辑权限');
  fireEvent.click(toggle(/送评前/));
  await click('保存修改');
  expect(writes[0].body.require_experiment_approval).toBe(true);
  expect(toggle(experimentPermission)).not.toBeChecked();
  expectApprovalOff();
  await click('保存修改');
  expect(writes[1].body).toMatchObject({ ...noSubmission, expected_revision: 4 });
});

it('R1 P1-3 客户端权限和限流改回原值后，409 采用他端新值并保留实际修改', async () => {
  await mount(
    { ...overview, clients: [{ ...client, allow_draft_write: true }] },
    conflict({ ...overview, clients: [{ ...client, read_rpm_override: 120, revision: 4 }] }),
  );
  await click('编辑权限');
  const draftWrite = /允许提交待审/;
  fireEvent.click(toggle(draftWrite));
  fireEvent.click(toggle(draftWrite));
  type(/单客户端读限流/, '90');
  type(/单客户端读限流/, '70');
  type(/单客户端写限流/, '25');
  await click('保存修改');
  expect(writes[0].body).toMatchObject({ allow_draft_write: true, read_rpm_override: 70 });
  expect(toggle(draftWrite)).not.toBeChecked();
  expect(input(/单客户端读限流/)).toHaveValue('120');
  expect(input(/单客户端写限流/)).toHaveValue('25');
  await click('保存修改');
  expect(writes[1].body).toMatchObject({
    allow_draft_write: false,
    read_rpm_override: 120,
    write_rpm_override: 25,
    expected_revision: 4,
  });
});

it('R1 P1-3 审计保留天数改回原值后，409 重试不缩短他端延长的期限', async () => {
  await mount(
    overview,
    conflict({ ...overview, settings: { ...settings, audit_retention_days: 90, revision: 6 } }),
  );
  await click('限流与审计保留');
  type(/审计保留天数/, '7');
  type(/审计保留天数/, '30');
  type(/默认读限流/, '100');
  await click('保存设置');
  expect(writes[0].body.audit_retention_days).toBe(30);
  expect(input(/审计保留天数/)).toHaveValue('90');
  expect(input(/默认读限流/)).toHaveValue('100');
  await click('保存设置');
  expect(writes[1].body).toMatchObject({
    audit_retention_days: 90,
    default_read_rpm: 100,
    expected_revision: 6,
  });
});

it('R1 P2-1 异常筛选与清除筛选按钮不提交表单', async () => {
  await mount(overview, (p) =>
    p.startsWith('audit') ? json({ items: [], next_cursor: null }) : undefined,
  );
  expect(button(/立即筛查异常/)).toHaveAttribute('type', 'button');
  await click(/立即筛查异常/);
  expect(button('清除筛选查看全部')).toHaveAttribute('type', 'button');
});

it('R1 P2-2 复制片段按钮与反馈归入同一个行内组', async () => {
  await mount(overview, (p) =>
    p === 'clients'
      ? json({ client, access_token: 'fixture', snippets: { mcp_config_json: '{}' } })
      : undefined,
  );
  await click('签发客户端凭证');
  type(/客户端名称/, '新客户端');
  await click('生成一次性凭证');
  const group = button('复制片段').parentElement!;
  expect(group).toHaveClass('inline-flex', 'items-center', 'gap-2');
  await click('复制片段');
  expect(within(group).getByRole('status')).toHaveTextContent(/复制/);
});

it.each(['重新检查', '弹窗保存'])('R1 P2-3 %s 更新总览后清除旧的行内写错误', async (cause) => {
  await mount(overview, (p) =>
    p === 'clients/abc' ? json({ code: 'invalid_request' }, 422) : undefined,
  );
  await click('暂停');
  expect(panel().getByRole('alert')).toHaveTextContent('请检查输入内容');
  if (cause === '重新检查') {
    fireEvent.click(screen.getByRole('button', { name: '重新检查' }));
    await settle();
  } else {
    await click('限流与审计保留');
    await click('保存设置');
  }
  expect(paths.at(-1)).toBe('overview');
  expect(panel().queryByRole('alert')).toBeNull();
});

it('R1 P2-4 总览和审计重试行居中对齐并去除错误框下边距', async () => {
  await mount(overview, (p) =>
    paths.length === 1 || p.startsWith('audit') ? json({}, 503) : undefined,
  );
  const retryRow = () => panel().getByRole('alert').parentElement!;
  expect(retryRow()).toHaveClass('items-center', '[&_.error-box]:mb-0');
  await click('重试');
  await click(/外部调用审计/);
  expect(retryRow()).toHaveClass('items-center', '[&_.error-box]:mb-0');
});

it('G01 G02 摘要、面板顺序、初始加载、失败重试与空态', async () => {
  let fail!: (r: Response) => void;
  await mount({ ...overview, clients: [] }, (path) =>
    path === 'overview' && paths.length === 1
      ? new Promise((resolve) => {
          fail = resolve;
        })
      : undefined,
  );
  await switchPanel(/运行与模型健康/);
  expect(summary()).toHaveTextContent('检查中');
  await switchPanel(/外部接入与策略/);
  expect(
    document.querySelector('#coding-bridge + #external-mcp + #download-policy'),
  ).toBeTruthy();
  expect(panel().getByText(/正在读取外部接入/)).toBeVisible();
  fail(json({ detail: 'bad_response' }, 503));
  await settle();
  await switchPanel(/运行与模型健康/);
  expect(summary()).toHaveTextContent('状态读取失败');
  await switchPanel(/外部接入与策略/);
  expect(panel().getByRole('alert')).not.toHaveTextContent('bad_response');
  await click('重试');
  await switchPanel(/运行与模型健康/);
  expect(summary()).toHaveTextContent('已开启');
  expect(within(summary()).getByRole('link')).toHaveAttribute('href', '/system?tab=integrations#external-mcp');
  await switchPanel(/外部接入与策略/);
  expect(panel().getByText('尚未签发外部接入客户端')).toBeVisible();
  expect(paths).toEqual(['overview', 'overview']);
});
it('G02 G08 部署关闭保留遗留客户端、撤销、限流与委派记录', async () => {
  await mount({ ...overview, feature_enabled: false }, (p) =>
    p.startsWith('audit') ? json({ ...page, items: [{ ...log, mode: 'delegation' }] }) : undefined,
  );
  await switchPanel(/运行与模型健康/);
  expect(summary()).toHaveTextContent('未启用');
  await switchPanel(/外部接入与策略/);
  for (const el of [
    toggle(/部署未启用/),
    ...['复制地址', '签发客户端凭证', '编辑权限', '暂停'].map(button),
  ]) {
    expect(el).toBeDisabled();
    expect(el).toHaveAccessibleDescription(/部署/);
  }
  expect(button('撤销')).toBeEnabled();
  expect(button('限流与审计保留')).toBeEnabled();
  await click(/外部调用审计/);
  expect(screen.getByRole('table')).toHaveTextContent('委派编码');
});
it('G02 满载独立滚动且不可继续签发', async () => {
  await mount({
    ...overview,
    clients: Array.from({ length: 20 }, (_, i) => ({ ...client, id: String(i), name: '桌面' + i })),
  });
  expect(button('签发客户端凭证')).toBeDisabled();
  expect(button('签发客户端凭证')).toHaveAccessibleDescription(/20/);
  expect(panel().getByText('桌面19').closest('.overflow-y-auto')).toHaveClass('max-h-[420px]');
});
it('G03 G08 关闸签发、嵌套权限、宽容校验、四片段、输入法及明文销毁', async () => {
  const secret = 'one-time-only';
  const snippets = {
    mcp_config_json: '通用片段',
    agy_cli: '终端片段',
    codex_cli: '桌面片段',
    bridge_stdio_json: '桥接片段',
  };
  const copy = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: copy } });
  await mount({ ...overview, settings: { ...settings, enabled: false } }, (p) =>
    p === 'clients' ? json({ client, access_token: secret, snippets }) : undefined,
  );
  await switchPanel(/运行与模型健康/);
  expect(summary()).toHaveTextContent('已暂停');
  await switchPanel(/外部接入与策略/);
  expect(panel().getByText('总闸已关')).toHaveClass('text-control');
  await click('签发客户端凭证');
  const name = input(/客户端名称/);
  fireEvent.keyDown(name, { key: 'Escape', isComposing: true });
  expect(name).toBeVisible();
  type(/客户端名称/, ' DOT ');
  expect(name).not.toHaveAttribute('aria-invalid', 'true');
  fireEvent.blur(name);
  expect(name).toHaveAccessibleDescription(/同名/);
  type(/客户端名称/, '长'.repeat(33));
  await click('生成一次性凭证');
  expect(name).toHaveFocus();
  expect(writes).toHaveLength(0);
  type(/客户端名称/, ' 新客户端 ');
  expect(name).not.toHaveAttribute('aria-invalid', 'true');
  expect(toggle(/送评前/)).toBeDisabled();
  expect(toggle(/送评前/)).toHaveAccessibleDescription(/请先开启/);
  fireEvent.click(toggle(/第三层/));
  fireEvent.click(toggle(/送评前/));
  await click('生成一次性凭证');
  expect(writes[0].body).toEqual({
    name: '新客户端',
    allow_draft_write: false,
    allow_experiment_submit: true,
    require_experiment_approval: true,
    operation_id: expect.any(String),
  });
  expect(screen.getByText(/总闸当前处于关闭状态/)).toBeVisible();
  expect(screen.getByText(secret)).toBeVisible();
  await click('复制凭证');
  expect(copy).toHaveBeenCalledWith(secret);
  expect(within(screen.getByRole('dialog')).getByRole('tab', { selected: true })).toHaveTextContent('通用配置 JSON');
  const tabs = within(screen.getByRole('dialog')).getAllByRole('tab');
  expect(tabs.map((tab) => tab.textContent)).toEqual([
    '通用配置 JSON（dot）', 'Antigravity CLI', 'Codex CLI', '本地桥接 JSON',
  ]);
  for (const [i, tab] of tabs.entries()) {
    expect(tab).toHaveClass('whitespace-nowrap');
    fireEvent.click(tab);
    await click('复制片段');
    expect(copy).toHaveBeenLastCalledWith(Object.values(snippets)[i]);
  }
  expect(copy).toHaveBeenCalledTimes(5);
  await click('我已妥善保存并关闭');
  expect(document.body).not.toHaveTextContent(secret);
  expect(JSON.stringify([localStorage, sessionStorage])).not.toContain(secret);
  expect(paths.filter((p) => p === 'overview')).toHaveLength(2);
});
it('G03 签发超时同参重试复用操作号，已签发冲突刷新且不回显错误原文', async () => {
  await mount(overview, (p) =>
    p === 'clients'
      ? json(
          {
            code: writes.length === 1 ? 'unknown_failure' : 'token_already_issued',
            detail: 'private_error',
          },
          writes.length === 1 ? 503 : 409,
        )
      : undefined,
  );
  await click('签发客户端凭证');
  type(/客户端名称/, '新客户端');
  await click('生成一次性凭证');
  await click('生成一次性凭证');
  expect(writes[1].body.operation_id).toBe(writes[0].body.operation_id);
  expect(panel().getByRole('alert')).toHaveTextContent(/仅显示一次/);
  expect(document.body).not.toHaveTextContent('private_error');
  expect(paths.at(-1)).toBe('overview');
});
it('G04 严格整数、可空覆盖、改参换号、冲突保留草稿并重新核对', async () => {
  const latest = { ...overview, clients: [{ ...client, revision: 4 }] };
  await mount(overview, (p) =>
    p === 'overview' && writes.length
      ? json(latest)
      : p.startsWith('clients')
        ? json({ code: 'revision_conflict' }, 409)
        : undefined,
  );
  await click('编辑权限');
  const read = /单客户端读限流/,
    write = /单客户端写限流/;
  for (const raw of ['e', '+', '-', '1.1', '1e2', '9', '601']) {
    type(read, raw);
    fireEvent.blur(input(read));
    expect(input(read)).toHaveAttribute('aria-invalid', 'true');
    await click('保存修改');
    expect(input(read)).toHaveFocus();
  }
  expect(writes).toHaveLength(0);
  type(read, '');
  type(write, '30');
  await click('保存修改');
  expect(writes[0]).toMatchObject({
    path: 'clients/abc',
    method: 'PATCH',
    body: { read_rpm_override: null, write_rpm_override: 30, expected_revision: 3 },
  });
  expect(input(write)).toHaveValue('30');
  expect(panel().getByRole('alert')).toHaveTextContent(/重新核对/);
  type(write, '31');
  await click('保存修改');
  expect(writes[1].body.expected_revision).toBe(4);
  expect(writes[1].body.operation_id).not.toEqual(writes[0].body.operation_id);
});
it('G04 全局设置提交校验四项边界并保留失败草稿', async () => {
  await mount(overview, (p) =>
    p === 'settings' ? json({ code: 'invalid_request' }, 422) : undefined,
  );
  await click('限流与审计保留');
  const fields = [/默认读限流/, /默认写限流/, /审计保留天数/, /审计最大条数/];
  fields.forEach((f, i) => {
    expect(input(f)).toHaveAttribute('inputmode', 'numeric');
    type(f, ['', '121', '366', '99'][i]);
  });
  await click('保存设置');
  expect(writes).toHaveLength(0);
  expect(input(fields[0])).toHaveFocus();
  fields.forEach((f, i) => {
    expect(input(f)).toHaveAttribute('aria-invalid', 'true');
    type(f, ['600', '1', '365', '100'][i]);
  });
  await click('保存设置');
  expect(writes[0].body).toEqual({
    expected_revision: 5,
    operation_id: expect.any(String),
    default_read_rpm: 600,
    default_write_rpm: 1,
    audit_retention_days: 365,
    audit_max_entries: 100,
  });
  expect(input(fields[0])).toHaveValue('600');
});
it('G04 G05 总闸与暂停均为最小补丁，精确撤销清除筛选', async () => {
  const next = { ...overview, clients: [] as (typeof client)[] };
  await mount(overview, (p) => (p === 'overview' && writes.length === 3 ? json(next) : undefined));
  fireEvent.click(toggle(/已开启/));
  await settle();
  await click('暂停');
  expect(writes[0].body).toEqual({
    enabled: false,
    expected_revision: 5,
    operation_id: expect.any(String),
  });
  expect(writes[1].body).toEqual({
    status: 'paused',
    expected_revision: 3,
    operation_id: expect.any(String),
  });
  await click(/外部调用审计/);
  fireEvent.click(screen.getByLabelText('按客户端筛选'));
  fireEvent.click(screen.getByRole('option', { name: 'dot' }));
  await settle();
  expect(paths.at(-1)).toContain('client_id=abc');
  await click('撤销');
  const confirm = screen.getByPlaceholderText('请输入上方完整客户端名称');
  fireEvent.change(confirm, { target: { value: 'dot ' } });
  expect(button('确认撤销凭证')).toBeDisabled();
  fireEvent.change(confirm, { target: { value: 'dot' } });
  await click('确认撤销凭证');
  expect(writes[2]).toMatchObject({
    path: 'clients/abc/revoke',
    body: { confirm_name: 'dot', expected_revision: 3 },
  });
  expect(screen.getByLabelText('按客户端筛选')).toHaveTextContent('全部客户端');
  expect(paths.filter((p) => p.startsWith('audit')).at(-1)).not.toContain('client_id');
});
it('EXEC57 端点单行滚动，审计来源、工具和对象不折行', async () => {
  await mount(overview, (path) => path.startsWith('audit')
    ? json({ ...page, items: [{ ...log, target_summary: 'series/123' }] }) : undefined);
  expect(panel().getByText(overview.endpoint_url)).toHaveClass('overflow-x-auto', 'whitespace-nowrap', 'min-w-0');
  await click(/立即筛查异常/);
  const table = await screen.findByRole('table');
  expect(table).toHaveClass('min-w-[780px]');
  expect(table.parentElement).toHaveClass('overflow-auto');
  for (const value of [log.client_label, '桌面端直连', log.tool_name, 'series/123']) {
    expect(within(table).getByText(value)).toHaveClass('whitespace-nowrap');
  }
});
it('G05 懒加载、筛选取消旧请求、审计重试、游标去重与未知原因兜底', async () => {
  let signal: AbortSignal | null | undefined;
  let count = 0;
  await mount(overview, (p, init) => {
    if (!p.startsWith('audit')) return;
    count++;
    if (count === 1) {
      signal = init.signal;
      return new Promise<Response>(() => {});
    }
    if (count === 2) return json({ detail: 'private_error' }, 500);
    if (count === 3) return json({ ...page, next_cursor: 'a+b' });
    return json({ ...page, items: [log, { ...log, id: '2', reason_code: 'unmapped_rule' }] });
  });
  expect(paths).toEqual(['overview']);
  await click(/立即筛查异常/);
  expect(paths.at(-1)).toContain('only_abnormal=true');
  fireEvent.click(screen.getByLabelText('按接入场景筛选'));
  fireEvent.click(screen.getByRole('option', { name: '委派编码' }));
  await settle();
  expect(signal?.aborted).toBe(true);
  expect(paths.at(-1)).toContain('mode=delegation');
  await click('重试读取审计');
  await click('加载更多审计记录');
  expect(paths.at(-1)).toContain('cursor=a%2Bb');
  expect(screen.getByText('当前已加载 2 条记录')).toBeVisible();
  expect(screen.getByRole('table')).toHaveTextContent('防作弊拦截：评测裁判已锁定');
  expect(screen.getByRole('table')).toHaveTextContent('操作已被工作台规则拦截');
  expect(document.body).not.toHaveTextContent(/unmapped_rule|private_error/);
});
it('G05 空筛选仍可清空全部，按服务端条数回执', async () => {
  await mount(overview, (p) =>
    p === 'audit/clear'
      ? json({ deleted_count: 17 })
      : p.startsWith('audit')
        ? json({ items: [], next_cursor: null })
        : undefined,
  );
  await click(/立即筛查异常/);
  expect(panel().getByText('当前筛选条件下无匹配记录')).toBeVisible();
  await click('清空审计');
  await click('确认清空审计');
  expect(panel().getByText(/已清空 17 条审计记录/)).toBeVisible();
  expect(paths.filter((p) => p.startsWith('audit?'))).toHaveLength(2);
});
it('G06 榜单七列保留短哈希，直投只标来源，内置不变', () => {
  const run = {
    status: 'completed',
    coding_agent_label: ' codex ',
    code_source: 'pg_inline',
    code_commit_sha: '123456789',
  };
  render(
    <Board
      choose={vi.fn()}
      series={
        {
          metric_spec: { constraints: [] },
          leaderboard: [
            { ...run, id: '1' },
            { ...run, id: '2', coding_agent_label: ' ' },
            { ...run, id: '3', coding_agent_label: 'codex', code_source: 'git_commit' },
          ],
        } as unknown as Detail
      }
    />,
  );
  expect(screen.getAllByRole('columnheader')).toHaveLength(7);
  expect(screen.getByText('Codex 12345678')).toBeVisible();
  expect(screen.getByText('来源：codex')).toBeVisible();
  const source = screen.getByText('来源：codex');
  expect(source).toHaveClass('truncate');
  expect(source).toHaveAttribute('title', 'codex');
  expect(source.parentElement).toHaveClass('whitespace-nowrap', 'max-w-[200px]');
});
const draft = {
  id: 'd',
  status: 'draft',
  revision: 1,
  operations: [],
  before: {},
  differences: [],
  external_source_label: ' dot ',
};
it('G07 列表保留说明、筛选、删除及外部来源', async () => {
  vi.stubGlobal('fetch', async () => json({ items: [draft], next_cursor: null }));
  render(
    <MemoryRouter>
      <ChangesPage />
    </MemoryRouter>,
  );
  await settle();
  expect(screen.getByText('外部来源：dot')).toBeVisible();
  expect(screen.getByText('审阅说明')).toBeVisible();
  expect(screen.getByRole('button', { name: '删除' })).toBeVisible();
  fireEvent.click(screen.getByRole('combobox'));
  expect(screen.getAllByRole('option')).toHaveLength(4);
});
it.each([
  ['draft', '提交的待审草稿'],
  ['approved', '提交的待审草稿'],
  ['published', '已经人工核对并发布'],
  ['rejected', '已拒绝发布'],
  ['draft', '这是 Agent 主动提出的维护建议。'],
  ['draft', '以下是本次任务准备的完整变更。'],
])('G07 详情 %s %s', (status, expected) => {
  const external = !expected.endsWith('。');
  const item = {
    ...draft,
    status,
    proactive: !expected.startsWith('以下'),
    external_source_label: external ? ' dot ' : ' ',
  };
  render(
    <MemoryRouter>
      <ChangeReview
        draft={item as unknown as ChangeSet}
        busy={false}
        onPublish={vi.fn()}
        onEdit={vi.fn()}
        onReject={vi.fn()}
      />
    </MemoryRouter>,
  );
  expect(document.body).toHaveTextContent(expected);
  if (external) {
    expect(screen.getByText('外部来源：dot')).toBeVisible();
    expect(document.body).toHaveTextContent('（主动维护建议）');
  }
  if (['draft', 'approved'].includes(status))
    expect(document.body).toHaveTextContent(
      external
        ? '拒绝后外部客户端无法再自动发布这份草稿。'
        : '拒绝后 Agent 无法再自动发布这份草稿。',
    );
});

it('G04 冲突后只保留本地改动，不能把别人已关闭的写权限或新限流复原', async () => {
  const initial = { ...overview, clients: [{ ...client, allow_draft_write: true }] };
  const latest = { ...overview, clients: [{ ...client, revision: 4, read_rpm_override: 110 }] };
  await mount(initial, (p) =>
    p === 'overview' && writes.length
      ? json(latest)
      : p === 'clients/abc'
        ? json({ code: 'revision_conflict' }, 409)
        : undefined,
  );
  await click('编辑权限');
  type(/单客户端写限流/, '23');
  await click('保存修改');
  expect(input(/单客户端写限流/)).toHaveValue('23');
  expect(toggle(/允许提交待审/)).not.toBeChecked();
  expect(input(/单客户端读限流/)).toHaveValue('110');
  await click('保存修改');
  expect(writes[1].body).toMatchObject({
    expected_revision: 4,
    allow_draft_write: false,
    read_rpm_override: 110,
    write_rpm_override: 23,
  });
});
it('G04 全局冲突不覆盖未编辑的保留天数', async () => {
  const latest = { ...overview, settings: { ...settings, revision: 6, audit_retention_days: 45 } };
  await mount(overview, (p) =>
    p === 'overview' && writes.length
      ? json(latest)
      : p === 'settings'
        ? json({ code: 'revision_conflict' }, 409)
        : undefined,
  );
  await click('限流与审计保留');
  type(/默认读限流/, '100');
  await click('保存设置');
  expect(input(/默认读限流/)).toHaveValue('100');
  expect(input(/审计保留天数/)).toHaveValue('45');
  await click('保存设置');
  expect(writes[1].body).toMatchObject({
    expected_revision: 6,
    default_read_rpm: 100,
    audit_retention_days: 45,
  });
});
it('G03 签发后总览刷新失败仍能保存一次性凭证，Escape 关闭后重试不恢复明文', async () => {
  const access_token = 'transient-test-token';
  await mount(overview, (p) =>
    p === 'clients'
      ? json({ client, access_token, snippets: { mcp_config_json: 'json' } })
      : p === 'overview' && paths.length === 3
        ? json({}, 500)
        : undefined,
  );
  await click('签发客户端凭证');
  type(/客户端名称/, '桌面端');
  await click('生成一次性凭证');
  expect(screen.getByText(access_token)).toBeVisible();
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
  expect(document.body).not.toHaveTextContent(access_token);
  await click('重试');
  expect(document.body).not.toHaveTextContent(access_token);
  expect(writes).toHaveLength(1);
});

it('G05 完整工具、管理冲突与审计原因都有中文，意外属性名安全兜底', () => {
  const tools =
    'search_knowledge read_knowledge_document read_source_material list_rag_collections list_compute_assets inspect_compute_asset list_research_tasks get_research_context list_experiment_series get_experiment_series get_experiment_run read_experiment_logs list_runtime_profiles create_knowledge_draft append_research_note submit_experiment_candidate ask_research_workbench protocol unknown'.split(
      ' ',
    );
  expect(new Set(tools.map(toolLabel)).size).toBe(19);
  for (const tool of tools) expect(toolLabel(tool)).toMatch(/[一-龥]/);
  for (const code of 'data_conflict token_already_issued client_limit inactive revision_conflict name_mismatch invalid_request operation_conflict verifier_locked_forbidden scope_denied permission_denied rate_limited disabled invalid_token series_not_locked series_status_mismatch experiment_busy runtime_profile_unavailable invalid_runtime_profile timeout_out_of_profile_range asset_missing asset_evicted quota_exceeded draft_deleted invalid_arguments internal_error experiment_premise_locked'.split(
    ' ',
  )) {
    expect(reasonText(code)).not.toBe('操作已被工作台规则拦截');
    expect(reasonText(code)).not.toMatch(/[a-z_]/i);
  }
  expect(reasonText('constructor')).toBe('操作已被工作台规则拦截');
  expect(toolLabel('__proto__')).toBe('外部工具调用');
});
