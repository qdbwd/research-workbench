import { useEffect, useRef, useState } from 'react';
import { Copy } from 'lucide-react';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { Switch } from '../../shared/ui/Switch';
import { StatusPill } from '../../shared/ui/StatusPill';
import { ErrorBox } from '../../shared/ui/components';
import { parseInteger } from '../research/experimentApi';
import {
  commands,
  useMcpWrite,
  type Overview,
  type Permissions,
  type Client,
  type Receipt,
} from './externalMcpApi';

export type Action =
  { kind: 'settings' | 'issue' | 'clear' } | { kind: 'edit' | 'revoke'; client: Client };
const warning =
  'grid gap-1.5 rounded-[10px] border border-[#fde68a] bg-[#fef3c7] px-3.5 py-[11px] text-[12.5px] text-[#80551d]';
const hint = 'text-xs font-normal text-muted';
const tier = 'grid min-w-0 grid-cols-1 gap-2 rounded-[10px] border border-line px-[13px] py-[11px]';
const info =
  'rounded-[10px] border border-line bg-canvas px-3.5 py-[11px] text-[12.5px] text-control';
const fields = 'grid grid-cols-1 gap-3 md:grid-cols-2';

export function CopyButton({
  text,
  children,
  disabled,
  description,
}: {
  text: string;
  children: string;
  disabled?: boolean;
  description?: string;
}) {
  const [message, setMessage] = useState('');
  useEffect(() => {
    if (!message) return;
    const timer = setTimeout(() => setMessage(''), 2500);
    return () => clearTimeout(timer);
  }, [message]);
  return (
    <>
      <Button
        type="button"
        compact
        variant="secondary"
        disabled={disabled}
        aria-describedby={description}
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(text);
            setMessage('已复制');
          } catch {
            setMessage('复制失败，请手动选中复制。');
          }
        }}
      >
        <Copy size={14} />
        {children}
      </Button>
      {message && (
        <span className={hint} role="status">
          {message}
        </span>
      )}
    </>
  );
}
const tabs = [
  [
    'mcp_config_json',
    '通用配置 JSON（dot）',
    '适用于 dot、Antigravity 桌面端等支持标准外部服务 JSON 配置的工具，复制到对应外部服务配置文件中保存即可。',
  ],
  ['agy_cli', 'Antigravity CLI', '适用于在终端用一条命令为 Antigravity 注册工作台外部接入服务。'],
  [
    'codex_cli',
    'Codex CLI',
    '先在 PowerShell 或系统环境变量中设置 RW_MCP_TOKEN，再运行下方注册命令。请勿将凭证写入仓库文件。',
  ],
  [
    'bridge_stdio_json',
    '本地桥接 JSON',
    '适用于仅支持本地命令方式接入的旧版桌面端，须先在本机安装 ./bridge 连接器。',
  ],
] as const;
function Issued({ receipt, live }: { receipt: Receipt; live: boolean }) {
  const [index, select] = useState(0);
  const [key, , guide] = tabs[index];
  const text = receipt.snippets[key];
  const first = useRef<HTMLDivElement>(null);
  useEffect(() => {
    first.current?.focus();
  }, []);
  return (
    <>
      <div ref={first} tabIndex={-1} className={warning}>
        <strong>请立即复制妥善保存</strong>
        关闭此窗口后明文凭证将从界面彻底清除，无法再次查看。若遗失请撤销「{receipt.client.name}
        」后重新签发。
      </div>
      {!live && (
        <div className={info}>
          <strong>提醒：桌面端服务总闸当前处于关闭状态</strong>
          。配置完成后，请先打开系统与维护页的「桌面端服务总闸」开关，再从桌面端发起测试连接。
        </div>
      )}
      <div className="grid min-w-0 grid-cols-1 gap-1.5">
        <strong>1. 专属接入凭证</strong>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <code className="min-w-0 flex-[1_1_180px] rounded-lg border border-line px-2.5 py-[7px] text-[11.5px] select-all">
            {receipt.access_token}
          </code>
          <CopyButton text={receipt.access_token}>复制凭证</CopyButton>
        </div>
      </div>
      <div className="grid min-w-0 grid-cols-1 gap-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2 md:[&>span>[role=status]]:order-first">
          <strong>2. 一键接入配置片段（按你使用的桌面端切换）</strong>
          <span className="inline-flex items-center gap-2">
            <CopyButton key={key} text={text}>
              复制片段
            </CopyButton>
          </span>
        </div>
        <div
          className="inline-flex flex-wrap gap-0.5 rounded-[9px] border border-line bg-canvas p-0.5"
          role="tablist"
          aria-label="接入配置片段"
        >
          {tabs.map(([id, label], i) => (
            <button
              type="button"
              key={id}
              role="tab"
              aria-selected={index === i}
              className="cursor-pointer rounded-[7px] border border-transparent whitespace-nowrap px-2 py-[5px] text-[11.5px] font-medium text-control aria-selected:border-line aria-selected:bg-white aria-selected:font-semibold aria-selected:text-brand"
              onClick={() => select(i)}
            >
              {label}
            </button>
          ))}
        </div>
        <span className={hint}>{guide}</span>
        <pre
          role="tabpanel"
          className="m-0 max-h-[220px] min-w-0 overflow-auto rounded-[10px] border border-line bg-canvas p-3 font-mono text-xs leading-[1.6] whitespace-pre-wrap select-all [overflow-wrap:anywhere]"
        >
          {text}
        </pre>
        <span className={hint}>
          接入后去向：提交的知识草稿进入「知识库 → 草稿与审阅」，候选实验进入「研发工作台 →
          独立实验」排行榜，全部调用均记入下方审计流水。
        </span>
      </div>
    </>
  );
}

function PermissionFields({
  edit,
  value,
  onChange,
}: {
  edit: boolean;
  value: Permissions;
  onChange: (v: Partial<Permissions>) => void;
}) {
  const submit = value.allow_experiment_submit;
  const draft = (
    <>
      <Switch
        checked={value.allow_draft_write}
        onChange={(v) => onChange({ allow_draft_write: v })}
      >
        {(edit ? '' : '第二层：') + '允许提交待审知识草稿与研究笔记'}
      </Switch>
      <span className={hint}>
        {edit
          ? '仅写入待审草稿与可写分支笔记，绝不自动覆盖已发布正式文章。'
          : '提交的草稿仅进入「知识库 → 草稿与审阅」，绝不自动发布覆盖正式文章；研究笔记自动遵循分支写锁保护。'}
      </span>
    </>
  );
  const experiment = (
    <>
      <Switch
        checked={submit}
        onChange={(v) =>
          onChange(
            v
              ? { allow_experiment_submit: true }
              : { allow_experiment_submit: false, require_experiment_approval: false },
          )
        }
      >
        {(edit ? '' : '第三层：') + '允许向已锁定系列提交候选实验送评'}
      </Switch>
      <span className={hint}>
        {edit
          ? '受安全准入、单机 16 GB 并发池与防作弊隔离墙保护，绝不暴露已锁定裁判。'
          : '代码包须通过安全准入，并在单机 16 GB 断网沙箱池内评测，成绩自动标明该客户端名称入榜。'}
      </span>
      <div className="ml-[22px] grid gap-1 border-l-2 border-line pl-3">
        <Switch
          checked={value.require_experiment_approval}
          disabled={!submit}
          aria-describedby="mcp-approval"
          onChange={(v) => onChange({ require_experiment_approval: v })}
        >
          送评前需先在网页人工批准再运行
        </Switch>
        <span id="mcp-approval" className={hint}>
          {submit
            ? '关闭时准入通过直入断网沙箱队列；开启后需先在独立实验页批准。'
            : edit
              ? '未开启实验送评时该选项不生效。'
              : '请先开启「允许向已锁定系列提交候选实验送评」；开启送评后默认准入通过直入断网沙箱队列。'}
        </span>
      </div>
    </>
  );
  return edit ? (
    <div className={tier}>
      {draft}
      {experiment}
    </div>
  ) : (
    <div className="grid grid-cols-1 gap-1.5">
      <strong>权限挡位（默认仅安全只读，写权限按需勾选）</strong>
      <div className={tier + ' bg-canvas'}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <strong>第一层：安全只读查询（默认包含）</strong>
          <StatusPill tone="success">已启用</StatusPill>
        </div>
        <span className={hint}>
          检索知识库、阅读材料、数据与模型小样、研发地图及实验运行日志；强制受防作弊隔离墙保护，绝不可读取已锁定裁判源码与隐藏评测集。
        </span>
      </div>
      <div className={tier}>{draft}</div>
      <div className={tier}>{experiment}</div>
    </div>
  );
}

const numeric = {
  read_rpm_override: ['单客户端读限流', 10, 600, ''],
  write_rpm_override: ['单客户端写限流', 1, 120, ''],
  default_read_rpm: ['默认读限流', 10, 600, '60'],
  default_write_rpm: ['默认写限流', 1, 120, '15'],
  audit_retention_days: ['审计保留天数', 1, 365, '30 天'],
  audit_max_entries: ['审计最大条数', 100, 5000, '500 条'],
} as const;
type NumberField = keyof typeof numeric;
type Field = NumberField | 'name';
const keys: Record<Action['kind'], Field[]> = {
  issue: ['name'],
  edit: ['name', 'read_rpm_override', 'write_rpm_override'],
  settings: ['default_read_rpm', 'default_write_rpm', 'audit_retention_days', 'audit_max_entries'],
  revoke: [],
  clear: [],
};
const labels = {
  issue: ['签发外部接入客户端凭证', '生成一次性凭证'],
  edit: ['编辑客户端权限与限流', '保存修改'],
  settings: ['限流与审计保留设置', '保存设置'],
  revoke: ['撤销外部接入客户端凭证？', '确认撤销凭证'],
  clear: ['清空全部外部调用审计记录？', '确认清空审计'],
};
function numberValue(k: NumberField, text: string) {
  const [label, min, max] = numeric[k];
  return parseInteger(text, min, max, label);
}

// 改回服务端当前值即取消本地覆盖，避免下一次冲突重试写回过时的配置。
function updateDraft<T extends object>(base: T, previous: Partial<T>, patch: Partial<T>) {
  const next = { ...previous, ...patch };
  for (const key in next) {
    if (next[key] === base[key]) delete next[key];
  }
  return next;
}

export function ExternalMcpDialog({
  action,
  data,
  loading,
  failed,
  refresh,
  close,
}: {
  action: Action;
  data: Overview;
  loading: boolean;
  failed: boolean;
  refresh: () => void;
  close: (message?: string) => void;
}) {
  const { kind } = action;
  const client = 'client' in action ? action.client : undefined;
  const current = data.clients.find((c) => c.id === client?.id);
  const settings = data.settings;
  // 只保存用户实际编辑的字段。冲突刷新后，未编辑项直接采用新快照，
  // 避免重试时恢复另一个窗口已经关闭的写权限或覆盖限流设置。
  const [edits, setEdits] = useState<Partial<Record<Field, string>>>({});
  const [switches, setSwitches] = useState<Partial<Permissions>>({});
  const baseValues: Record<Field, string> = {
    name: current?.name ?? '',
    read_rpm_override: String(current?.read_rpm_override ?? ''),
    write_rpm_override: String(current?.write_rpm_override ?? ''),
    default_read_rpm: String(settings.default_read_rpm),
    default_write_rpm: String(settings.default_write_rpm),
    audit_retention_days: String(settings.audit_retention_days),
    audit_max_entries: String(settings.audit_max_entries),
  };
  const values = { ...baseValues, ...edits };
  const basePermissions: Permissions = {
    allow_draft_write: current?.allow_draft_write ?? false,
    allow_experiment_submit: current?.allow_experiment_submit ?? false,
    require_experiment_approval: current?.require_experiment_approval ?? false,
  };
  // 其他窗口也可能在冲突刷新时关闭送评。界面和写入共用同一个权限结果。
  const allowSubmit = switches.allow_experiment_submit ?? basePermissions.allow_experiment_submit;
  const permissions: Permissions = {
    allow_draft_write: switches.allow_draft_write ?? basePermissions.allow_draft_write,
    allow_experiment_submit: allowSubmit,
    require_experiment_approval: allowSubmit
      ? (switches.require_experiment_approval ?? basePermissions.require_experiment_approval)
      : false,
  };
  const [confirmation, confirm] = useState('');
  const [touched, touch] = useState<Partial<Record<Field, boolean>>>({});
  // 明文仅存在当前弹窗，所有关闭路径均卸载；同一窗口切换回执，不把响应带回父组件。
  const [receipt, issue] = useState<Receipt>();
  const { run, error, busy } = useMcpWrite(refresh);
  const errorRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (error) errorRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [error]);
  const name = values.name.trim();
  function problem(k: Field) {
    if (k === 'name') {
      if (!name || Array.from(name).length > 32) return '请填写客户端名称（1 至 32 字）。';
      if (
        data.clients.some(
          (c) => c.id !== client?.id && c.name.trim().toLowerCase() === name.toLowerCase(),
        )
      )
        return '已存在同名的未撤销客户端，请更换名称或先撤销旧客户端。';
    } else if (values[k].trim() || !k.endsWith('_override')) {
      try {
        numberValue(k, values[k]);
      } catch (e) {
        return (e as Error).message;
      }
    }
    return '';
  }
  function field(k: Field) {
    const invalid = touched[k] && problem(k);
    const [label, min, max, defaultText] = k === 'name' ? ['客户端名称', 1, 32, ''] : numeric[k];
    const optional = k.endsWith('_override');
    const placeholder = optional
      ? '留空沿用全局（' +
        (k === 'read_rpm_override' ? settings.default_read_rpm : settings.default_write_rpm) +
        '）'
      : k === 'name'
        ? '例如：dot 桌面端'
        : undefined;
    const id = 'mcp-' + k;
    return (
      <label key={k} className="grid min-w-0 grid-cols-1 gap-1.5 text-[13px] font-medium">
        {label}
        {k === 'name'
          ? kind === 'edit'
            ? '（1–32 字）'
            : '（1–32 字，如「dot 桌面端」「Antigravity 桌面端」）'
          : k.includes('rpm')
            ? optional
              ? '（次/分，可选）'
              : '（次/分）'
            : ''}
        <input
          id={id}
          type="text"
          inputMode={k === 'name' ? 'text' : 'numeric'}
          value={values[k]}
          autoComplete="off"
          placeholder={placeholder}
          className="w-full min-w-0 text-[13.5px] font-normal aria-invalid:border-[#a03e36] aria-invalid:bg-[#fffafa]"
          aria-invalid={!!invalid}
          aria-describedby={id + '-hint'}
          onBlur={() => touch((prev) => ({ ...prev, [k]: true }))}
          onChange={(e) => {
            const value = e.currentTarget.value;
            setEdits((prev) => updateDraft(baseValues, prev, { [k]: value }));
          }}
        />
        <span id={id + '-hint'} className={hint}>
          {k !== 'name' && '范围 ' + min + '–' + max + (defaultText ? '，默认 ' + defaultText : '')}
          {invalid && (
            <span className="block text-[#a03e36]" role="alert">
              {invalid}
            </span>
          )}
        </span>
      </label>
    );
  }
  const mismatch = kind === 'revoke' && confirmation !== current?.name;
  const blocked = failed
    ? '最新配置读取失败，请重试。'
    : loading
      ? '正在读取最新配置…'
      : client && !current
        ? '客户端已撤销，请关闭窗口。'
        : (kind === 'issue' || kind === 'edit') && !data.feature_enabled
          ? '部署已关闭桌面端接入。'
          : kind === 'issue' && data.clients.length >= 20
            ? '已达 20 个未撤销客户端上限。'
            : '';
  async function submit() {
    if (blocked || busy || mismatch) return;
    const invalid = keys[kind].find(problem);
    if (invalid) {
      touch(Object.fromEntries(keys[kind].map((k) => [k, true])));
      document.getElementById('mcp-' + invalid)?.focus();
      return;
    }
    const number = (k: NumberField) => numberValue(k, values[k]);
    switch (kind) {
      case 'issue': {
        const result = await run(commands.issue({ name, ...permissions }));
        if (result) issue(result);
        break;
      }
      case 'edit':
        if (
          current &&
          (await run(
            commands.update(current.id, {
              name,
              ...permissions,
              expected_revision: current.revision,
              read_rpm_override: values.read_rpm_override.trim()
                ? number('read_rpm_override')
                : null,
              write_rpm_override: values.write_rpm_override.trim()
                ? number('write_rpm_override')
                : null,
            }),
          ))
        )
          close('已更新客户端权限与限流');
        break;
      case 'settings':
        if (
          await run(
            commands.settings({
              expected_revision: settings.revision,
              default_read_rpm: number('default_read_rpm'),
              default_write_rpm: number('default_write_rpm'),
              audit_retention_days: number('audit_retention_days'),
              audit_max_entries: number('audit_max_entries'),
            }),
          )
        )
          close('已更新限流与审计保留设置');
        break;
      case 'revoke':
        if (
          current &&
          (await run(
            commands.revoke(current.id, {
              expected_revision: current.revision,
              confirm_name: confirmation,
            }),
          ))
        )
          close('已永久撤销「' + current.name + '」，历史草稿与实验成绩完整保留');
        break;
      case 'clear': {
        const result = await run(commands.clear());
        if (result) close('已清空 ' + result.deleted_count + ' 条审计记录');
      }
    }
  }
  const [title, save] = labels[kind];
  const done = () =>
    close(receipt ? '已创建客户端「' + receipt.client.name + '」，明文凭证已清除' : undefined);
  const danger = kind === 'clear' || kind === 'revoke';
  return (
    <Dialog
      title={receipt ? '凭证已签发 · 仅展示这一次' : title}
      size={danger || kind === 'settings' ? 'narrow' : 'medium'}
      busy={busy}
      onClose={done}
      footer={
        receipt ? (
          <Button onClick={done}>我已妥善保存并关闭</Button>
        ) : (
          <>
            <Button
              variant="secondary"
              disabled={busy}
              aria-describedby={busy ? 'mcp-saving' : undefined}
              onClick={done}
            >
              取消
            </Button>
            <Button
              variant={danger ? 'danger' : 'primary'}
              disabled={busy || !!blocked || mismatch}
              aria-describedby={
                busy
                  ? 'mcp-saving'
                  : blocked
                    ? 'mcp-blocked'
                    : mismatch
                      ? 'mcp-confirm-hint'
                      : undefined
              }
              onClick={submit}
            >
              {busy ? '正在提交…' : save}
            </Button>
          </>
        )
      }
    >
      <div className="grid min-w-0 grid-cols-1 gap-3.5 text-[13px] [overflow-wrap:anywhere]">
        {receipt ? (
          <Issued receipt={receipt} live={settings.enabled && data.feature_enabled} />
        ) : (
          <>
            {busy && (
              <span role="status" id="mcp-saving" className="sr-only">
                正在提交，请稍候。
              </span>
            )}
            {blocked && (
              <div id="mcp-blocked" role="status">
                {blocked}
                {failed && (
                  <Button compact variant="secondary" onClick={refresh}>
                    重试
                  </Button>
                )}
              </div>
            )}
            {error && (
              <div ref={errorRef}>
                <ErrorBox message={error} />
              </div>
            )}
            {kind === 'issue' && (
              <div className={warning}>
                明文凭证仅在签发后展示这一次，关闭窗口后将无法再次查看。服务端仅存不可逆摘要。
              </div>
            )}
            {kind === 'edit' && (
              <div className={hint}>
                权限与限流修改即时生效，无需重新生成凭证；默认安全只读与防作弊隔离墙始终生效。
              </div>
            )}
            <fieldset
              disabled={busy}
              className="m-0 grid min-w-0 grid-cols-1 gap-3.5 border-0 p-0 [&_label]:m-0"
            >
              {(kind === 'issue' || kind === 'edit') && (
                <>
                  {field('name')}
                  <PermissionFields
                    edit={kind === 'edit'}
                    value={permissions}
                    onChange={(v) => setSwitches((prev) => updateDraft(basePermissions, prev, v))}
                  />
                </>
              )}
              {kind === 'edit' && <div className={fields}>{keys.edit.slice(1).map(field)}</div>}
              {kind === 'settings' && (
                <>
                  {!data.feature_enabled && (
                    <div className={info}>
                      当前部署未开启桌面端直连；审计保留设置同样适用于委派编码查证记录。
                    </div>
                  )}
                  <div className={fields}>{keys.settings.map(field)}</div>
                  <div className={hint}>
                    调低保留天数或最大条数后，超出窗口的历史审计记录将立即清理。
                  </div>
                </>
              )}
              {kind === 'revoke' && current && (
                <>
                  <div
                    role="status"
                    className="rounded-[10px] border border-[#efd1c6] bg-[#fff1ec] px-3.5 py-[11px] text-[#8b3434]"
                  >
                    撤销后「<strong>{current.name}</strong>」（<code>{current.token_prefix}…</code>
                    ）的凭证将<strong>永久失效且不可恢复</strong>，该桌面端下一次调用立即被拒。
                  </div>
                  <div className={hint}>
                    资产自治保障：该客户端此前提交的知识草稿、研究笔记、入榜实验成绩与历史审计记录将全部完整保留静态来源名称，绝不级联删除。
                  </div>
                  <label className="font-medium">
                    请输入客户端名称「{current.name}」以确认撤销
                    <input
                      className="font-normal"
                      type="text"
                      placeholder="请输入上方完整客户端名称"
                      autoComplete="off"
                      aria-describedby="mcp-confirm-hint"
                      value={confirmation}
                      onChange={(e) => confirm(e.target.value)}
                    />
                    <span id="mcp-confirm-hint" className={hint}>
                      须与上方客户端名称完全一致后才可确认撤销。
                    </span>
                  </label>
                </>
              )}
              {kind === 'clear' && (
                <>
                  <p className="m-0 text-[13.5px]">
                    将清空全部已保存的历史外部调用审计流水（含桌面端直连与委派查证记录）。此操作不可撤销。
                  </p>
                  <div className={hint}>
                    清空审计不会影响任何已签发客户端、知识草稿或实验运行记录。
                  </div>
                </>
              )}
            </fieldset>
          </>
        )}
      </div>
    </Dialog>
  );
}
