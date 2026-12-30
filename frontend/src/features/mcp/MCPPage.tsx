import { Select } from '../../shared/ui/Select';
import { Button } from '../../shared/ui/Button';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { messageOf, send, useResource } from '../../shared/api/api';
import { Empty, ErrorBox, Loading, PageTitle } from '../../shared/ui/components';
import { DetailDialog } from '../../shared/ui/Workbench';
import { useFeatureGuide } from '../../shared/ui/FeatureGuide';
import { StatusPill } from '../../shared/ui/StatusPill';
import { AgentSettingsTabs } from '../tools/AgentSettingsTabs';
import {
  MCPCleanup,
  MCPCredentialsDialog,
  MCPImportDialog,
  MCPPreparations,
  MCPRemoveDialog,
} from './MCPManagementPanels';

type Permission = 'deny' | 'read' | 'confirm';
type MCPTool = {
  name: string;
  description: string;
  schema: unknown;
  schema_hash: string;
  permission: Permission;
  annotations: unknown;
};
type Connection = {
  id: string;
  name: string;
  revision: number;
  authorization_epoch: number;
  enabled: boolean;
  config: Record<string, unknown>;
  tools: MCPTool[];
};
export type Receipt = {
  id: string;
  input_hash: string;
  status: string;
  tool_name: string;
  connection_revision: number;
  request: { service_name: string; description: string; arguments: unknown; schema_hash: string };
  decision?: { actor?: string; review?: { result?: { verdict: string; reason: string } } };
  result?: { error?: string; source_id?: string; source_version_id?: string };
};

/** 表单持有显示修订号；服务器拒绝旧页面覆盖新配置。连接测试与许可分开。 */
function ConnectionCard({ row, changed }: { row: Connection; changed: () => void }) {
  const [editing, setEditing] = useState(false);
  const [credentials, setCredentials] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [permissions, setPermissions] = useState<Record<string, Permission>>(
    Object.fromEntries(row.tools.map((tool) => [tool.name, tool.permission])),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function act(body: unknown, discover = false) {
    setBusy(true);
    setError('');
    try {
      await send(
        `/api/mcp/connections/${row.id}${discover ? '/discover' : ''}`,
        body,
        discover ? 'POST' : 'PATCH',
      );
      changed();
    } catch (error) {
      setError(messageOf(error));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section
      aria-label={`连接：${row.name}`}
      className="mb-5 overflow-hidden rounded-2xl border border-line bg-white"
    >
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-line bg-canvas/70 px-5 py-4">
        <div className="flex min-w-0 flex-wrap items-center gap-2.5">
          <h2 className="m-0 break-all text-[15px] font-semibold">{row.name}</h2>
          <StatusPill tone={row.enabled ? 'success' : 'neutral'}>{row.enabled ? '已启用' : '已停用'}</StatusPill>
          <span className="rounded-full border border-line bg-white px-2 py-0.5 text-[11px] text-muted">
            {row.config.transport === 'stdio' && 'stdio 预装锁定 · '}修订 {row.revision}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="secondary" compact disabled={busy} onClick={() => act({ expected_revision: row.revision }, true)}>
            测试连接并发现工具
          </Button>
          <Button type="button" variant="secondary" compact disabled={busy} onClick={() => setCredentials(true)}>环境与凭据</Button>
          <Button type="button" variant="secondary" compact disabled={busy}
            onClick={() => act({ expected_revision: row.revision, enabled: !row.enabled })}>
            {row.enabled ? '停用连接' : '启用连接'}
          </Button>
          <Button type="button" variant="danger" compact disabled={busy} onClick={() => setRemoving(true)}>删除连接配置</Button>
        </div>
      </header>
      <div className="space-y-3 p-5">
      <ErrorBox message={error} />
      {busy && <p role="status">正在处理连接操作…</p>}
      <div className="flex flex-wrap items-center gap-2">
      <div className="flex flex-wrap gap-2">
        <p className="text-sm text-muted">
          更新先生成候选，测试与审查后才替换当前连接。停用或替换会撤回已有任务的旧绑定。
        </p>
        <Button variant="secondary" compact disabled={busy} onClick={() => setEditing(true)}>准备更新候选</Button>
      </div>
      <a href={'/api/mcp/connections/' + row.id + '/export'} className="button button-secondary button-compact">导出非秘密配置</a>
      </div>
      {removing && (
        <MCPRemoveDialog connection={row} onClose={() => setRemoving(false)} onRemoved={changed} />
      )}
      {editing && (
        <MCPImportDialog
          connection={row}
          onClose={() => setEditing(false)}
          onSaved={() => {
            setEditing(false);
            changed();
          }}
        />
      )}
      {credentials && (
        <MCPCredentialsDialog
          path={`/api/mcp/connections/${row.id}/credentials`}
          revision={row.revision}
          onClose={() => setCredentials(false)}
        />
      )}
      {!row.tools.length ? <p className="m-0 text-xs text-muted">尚未发现工具。</p> : <>
        <p className="m-0 text-xs text-muted">已发现 {row.tools.length} 个工具 · 逐项配置调用许可</p>
        <div className="grid gap-3 md:grid-cols-2">
          {row.tools.map(tool => <div className="min-w-0 space-y-3 rounded-xl border border-line bg-canvas/50 p-4" key={tool.name}>
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0 flex-1 basis-40">
                <strong className="break-all font-mono text-[13px]">{tool.name}</strong>
                <p className="m-0 mt-1 text-xs text-muted [overflow-wrap:anywhere]">{tool.description}</p>
              </div>
              <DetailDialog title="参数结构与服务提示" trigger="参数结构">
                <pre>{JSON.stringify({ schema: tool.schema, annotations: tool.annotations }, null, 2)}</pre>
              </DetailDialog>
            </div>
            <label className="m-0 text-[11px] text-muted">
              调用许可
              <Select className="w-full" disabled={busy} value={permissions[tool.name]}
                onValueChange={next => setPermissions(current => ({ ...current, [tool.name]: next as Permission }))}>
                <Select.Option value="deny">禁止调用</Select.Option>
                <Select.Option value="read">已审查无副作用，允许自动调用</Select.Option>
                <Select.Option value="confirm">每次展示具体操作后确认</Select.Option>
              </Select>
            </label>
          </div>)}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-2">
          <p className="m-0 text-xs text-muted">请按工具的实际用途审查副作用。</p>
          <Button type="button" variant="secondary" compact disabled={busy} onClick={() => act({ expected_revision: row.revision, permissions })}>保存工具许可</Button>
        </div>
      </>}
      </div>
    </section>
  );
}

export function MCPPage() {
  const [version, setVersion] = useState(0);
  const result = useResource<Connection[]>('/api/mcp/connections', version);
  const [importing, setImporting] = useState(false);
  const changed = () => setVersion((value) => value + 1);
  const guide = useFeatureGuide('接入与安全说明', {
    purpose: '接入外部 MCP 服务为助手扩展工具（内置动态浏览器取证在「内置工具 → 动态浏览器取证」管理）。',
    steps: [
      '导入或添加配置后，先测试连接并发现工具，再按需逐项授权才会对新任务生效。',
      '运行期禁止临时拉包；高风险工具可设为每次确认，停用连接即可撤回旧绑定。',
    ],
  });
  return (
    <>
      <PageTitle title="智能体设置" />
      <AgentSettingsTabs />
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-1">
          <h2 className="m-0 text-lg font-semibold">MCP 连接管理</h2>
          {guide.trigger}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <MCPCleanup version={version} />
          <Button type="button" variant="secondary" compact onClick={changed}>刷新</Button>
          <Button type="button" compact onClick={() => setImporting(true)}>导入 MCP 配置</Button>
        </div>
      </div>
      {guide.panel}
      <ErrorBox message={result.error} />
      {result.loading && <Loading />}
      {result.data?.length === 0 && (
        <Empty title="尚未添加 MCP 服务">
          添加或导入配置后，先测试连接、发现工具，再选择许可。
        </Empty>
      )}
      {importing && (
        <MCPImportDialog
          onClose={() => setImporting(false)}
          onSaved={() => {
            setImporting(false);
            changed();
          }}
        />
      )}
      <MCPPreparations version={version} changed={changed} />
      {result.data?.map((row) => (
        <ConnectionCard key={`${row.id}:${row.revision}`} row={row} changed={changed} />
      ))}

    </>
  );
}

/** 与聊天和运行详情共用：显示精确参数，后端在全批决定齐全后自动续跑。 */
export function MCPApprovals({
  rootId,
  refreshKey,
  onChanged,
  receipts,
}: {
  rootId: string;
  refreshKey: string | number;
  onChanged: () => void;
  receipts?: Receipt[];
}) {
  const [version, setVersion] = useState(0);
  const result = useResource<Receipt[]>(
    receipts ? null : `/api/runs/${rootId}/mcp`,
    `${refreshKey}:${version}`,
  );
  const rows = receipts ?? result.data;
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  async function decide(row: Receipt, approve: boolean) {
    setBusy(row.id);
    setError('');
    try {
      await send(`/api/runs/${rootId}/mcp/${row.id}/decision`, {
        expected_hash: row.input_hash,
        approve,
      });
      setVersion((value) => value + 1);
      onChanged();
    } catch (error) {
      setError(messageOf(error));
    } finally {
      setBusy('');
    }
  }
  if (!rows?.length) return <ErrorBox message={result.error} />;
  return (
    <section className="card mb-5.5 rounded-[11px] border border-line bg-white p-6.5 max-md:p-4.5">
      <h2>MCP 调用与确认</h2>
      <ErrorBox message={error || result.error} />
      <p>
        确认只针对以下服务、版本和参数。所有待确认项处理后会自动继续；拒绝会作为反馈交给 Agent。
      </p>
      {rows.map((row) => (
        <article
          key={row.id}
          className="list-card flex items-center gap-[17px] rounded-[9px] border border-line bg-white px-[23px] py-4.5 text-[#4b5563] hover:border-[#cde0d8] hover:no-underline max-md:flex-wrap max-md:gap-3 max-md:p-4 [&>div]:min-w-0 [&>div]:flex-1 [&_h3]:mt-0 [&_h3]:mb-[5px] [&_h3]:text-[#1f2937] [&_h3]:[overflow-wrap:anywhere] max-md:[&_h3]:text-[13px] [&_p]:m-0 [&_p]:text-[11px] [&_p]:text-[#6b7280] [&_p]:[overflow-wrap:anywhere] [&>span:last-child]:text-[11px] [&>span:last-child]:whitespace-nowrap max-md:[&>span:last-child]:hidden"
        >
          <div>
            <strong>
              {row.request.service_name} · {row.tool_name}
            </strong>
            <p>{row.request.description}</p>
            <p className="muted text-muted">
              连接修订 {row.connection_revision} · {({'pending':'待审批','approved':'已批准','rejected':'已驳回','cancelled':'已取消','expired':'已过期','executing':'执行中','completed':'已完成','failed':'失败'} as Record<string,string>)[row.status] ?? '状态待确认'}
            </p>
            <pre>{JSON.stringify(row.request.arguments, null, 2)}</pre>
            {row.decision?.review?.result && (
              <p role="status" className="my-2 text-sm">
                审查说明：{row.decision.review.result.reason}
              </p>
            )}
            {row.status === 'pending' && row.decision?.review?.result?.verdict === 'deny' && (
              <p className="my-2 text-sm">
                审查未批准，尚未调用服务。你可以保持拒绝，或核对后仅允许这一次；连接及工具的固定禁止仍然有效。
              </p>
            )}
            {row.status === 'pending' && (
              <div className="row flex items-center gap-3">
                <Button disabled={Boolean(busy)} onClick={() => decide(row, true)}>
                  允许这次调用
                </Button>
                <Button
                  className="secondary button-secondary"
                  disabled={Boolean(busy)}
                  onClick={() => decide(row, false)}
                >
                  拒绝这次调用
                </Button>
              </div>
            )}
            {row.result?.error && (
              <p className="notice border-l-[3px] border-[#c0a76b] bg-[#fef3c7] px-4 py-3 text-[13px] [overflow-wrap:anywhere]">
                {row.result.error}
              </p>
            )}
            {row.result?.source_id && (
              <Link to={`/sources/${row.result.source_id}?version=${row.result.source_version_id}`}>
                查看固定来源快照 →
              </Link>
            )}
            <DetailDialog className="mt-5" title="调用绑定信息">
              <p>{row.id}</p>
              <p>{row.input_hash}</p>
            </DetailDialog>
          </div>
        </article>
      ))}
    </section>
  );
}
