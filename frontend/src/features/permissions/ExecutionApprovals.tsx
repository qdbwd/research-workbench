import { commandLine, displayKind } from '../../shared/utils/labels';
import { Select } from '../../shared/ui/Select';
import { StatusPill } from '../../shared/ui/StatusPill';
import { Button } from '../../shared/ui/Button';
import { DetailDialog } from '../../shared/ui/Workbench';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { messageOf, send, useResource } from '../../shared/api/api';
import { ErrorBox } from '../../shared/ui/components';
import { MCPApprovals } from '../mcp/MCPPage';
import type { Receipt } from '../mcp/MCPPage';
import type { Run } from '../../shared/types/types';

type ApprovalFileTarget = {
  kind: string; path: string; bytes?: number; text?: string | null; text_complete?: boolean;
  members?: ApprovalFileTarget[];
};
type Action = {
  id: string;
  run_id: string;
  tool_name: string;
  arguments: Record<string, unknown>;
  fingerprint: string;
  cwd: string;
  status: string;
  rule_candidate: { argv: string[]; cwd: string; match: string } | null;
  decision?: {
    actor?: string;
    file_target?: ApprovalFileTarget;
    review?: { result?: { verdict: string; reason: string } };
    invalidated_reason?: string;
  };
};
type Command = {
  id: string;
  status: string;
  revision: number;
  attempt: number;
  request: { args: { command: string }; cwd: string };
};
type FileReceipt = {
  id: string;
  path: string;
  operation: string;
  status: string;
  revision: number;
  matches_expected: boolean;
  current_preview?: string;
  inspection_error?: string;
};
type Approvals = { actions: Action[]; commands: Command[]; mcp: Receipt[]; files?: FileReceipt[] };
const names: Record<string, string> = {
  pending: '等待你确认',
  reviewing: '正在审查',
  approved: '已批准',
  denied: '已拒绝',
  invalidated: '批准已失效，未执行',
};
const approvalCard = 'min-w-0 space-y-3 rounded-2xl border border-[#fde68a] bg-white p-5 max-md:p-4';
const approvalPreview = 'm-0 max-h-64 overflow-auto whitespace-pre-wrap rounded-xl border border-line bg-canvas p-3.5 text-[12.5px] [overflow-wrap:anywhere]';

const actionNames: Record<string, string> = {
  execute: '命令执行', write_file: '新建文件', edit_file: '编辑文件', delete: '删除文件',
};

function FileActionPreview({ row }: { row: Action }) {
  const target = row.decision?.file_target;
  const paths = (item: ApprovalFileTarget): string[] =>
    (item.members ?? []).flatMap(child => [child.path + (child.kind === 'directory' ? '/' : ''), ...paths(child)]);
  const members = target ? paths(target) : [];
  return <div className="my-3 space-y-3">
    <p className="break-all font-mono text-sm">{String(row.arguments.file_path ?? '')}</p>
    <p className="text-sm text-muted">
      {target?.kind === 'missing' ? '当前不存在，将创建文件。'
        : target?.kind === 'directory' ? '将删除此目录及其中内容。'
          : '此操作只适用于核对过的文件版本；文件变化后需要重新提出操作。'}
    </p>
    {row.tool_name === 'write_file' && <>
      <strong className="text-sm">待写内容</strong>
      <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words">{String(row.arguments.content ?? '')}</pre>
    </>}
    {row.tool_name === 'edit_file' && <div className="grid gap-3 md:grid-cols-2">
      <div><strong className="text-sm">查找内容</strong><pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words">{String(row.arguments.old_string ?? '')}</pre></div>
      <div><strong className="text-sm">替换为{row.arguments.replace_all ? '（替换全部匹配）' : ''}</strong><pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words">{String(row.arguments.new_string ?? '')}</pre></div>
    </div>}
    {typeof target?.text === 'string' && <DetailDialog title={target.text_complete ? '查看核对时的文件内容' : '查看核对时的文件内容（部分内容）'}>
      <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words">{target.text}</pre>
    </DetailDialog>}
    {target?.kind === 'file' && row.status === 'pending' && <Link className="button button-secondary button-compact" to={`/files?path=${encodeURIComponent(target.path)}`}>查看当前完整文件</Link>}
    {target?.kind === 'directory' && <DetailDialog title={`查看目录范围（${members.length} 项）`}>
      <ul className="max-h-64 overflow-auto break-all text-sm">{members.map(path => <li key={path}>{path}</li>)}</ul>
    </DetailDialog>}
  </div>;
}

function ActionCard({
  row,
  ready,
  busy,
  decide,
}: {
  row: Action;
  ready: boolean;
  busy: boolean;
  decide: (row: Action, approve: boolean, scope: string, match: string) => void;
}) {
  const [match, setMatch] = useState('exact');
  const reviewDenied = row.status === 'pending' && row.decision?.review?.result?.verdict === 'deny';
  return (
    <article className={approvalCard}>
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="m-0 text-[15px] font-semibold">{actionNames[row.tool_name] ?? '工具调用'}</h3>
        <StatusPill tone={row.status === 'pending' ? 'warning' : row.status === 'approved' ? 'success' :
          row.status === 'denied' || row.status === 'invalidated' ? 'danger' : 'neutral'}>
          {names[row.status] ?? row.status}
        </StatusPill>
      </div>
      {row.tool_name === 'execute' ? <div className="min-w-0 space-y-1.5 rounded-xl border border-line bg-canvas p-3.5">
        <pre className="m-0 max-h-64 overflow-auto whitespace-pre-wrap rounded-none bg-transparent p-0 text-[12.5px] font-semibold [overflow-wrap:anywhere]">{String(row.arguments.command ?? '')}</pre>
        <p className="m-0 break-words text-xs text-muted">工作目录：{row.cwd}</p>
      </div> : ['write_file', 'edit_file', 'delete'].includes(row.tool_name) ? <FileActionPreview row={row} />
        : <pre className={approvalPreview}>{JSON.stringify(row.arguments, null, 2)}</pre>}
      {row.decision?.review?.result && <p className="m-0 text-sm" role="status">
        审查说明：{row.decision.review.result.reason}
      </p>}
      {reviewDenied && <p className="m-0 text-sm">审查未批准，操作尚未执行。你可以保持拒绝，或核对后仅允许这一次；固定禁止仍不可覆盖。</p>}
      {row.decision?.invalidated_reason && <p className="m-0 text-sm">{row.decision.invalidated_reason}</p>}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {row.tool_name !== 'execute' && <span className="break-words text-xs text-muted">工作目录：{row.cwd}</span>}
          <Link className="button button-secondary button-compact" to={'/runs/' + row.run_id}>查看执行者</Link>
        </div>
        {row.status === 'pending' && <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
          <Button type="button" compact variant="danger" disabled={busy || !ready}
            onClick={() => decide(row, false, 'once', 'exact')}>
            {reviewDenied ? '保持拒绝' : row.tool_name === 'execute' ? '拒绝执行' : '拒绝一次'}
          </Button>
          {row.rule_candidate && !reviewDenied && (
            <DetailDialog title="减少重复询问" trigger="批准并记住此命令">
              <label>
                匹配方式
                <Select value={match} onValueChange={setMatch}>
                  <Select.Option value="exact">仅相同命令参数</Select.Option>
                  <Select.Option value="prefix">允许在这些参数后追加参数</Select.Option>
                </Select>
              </label>
              <p>
                仅适用于这个工作区和工作目录。
                {match === 'prefix' ? '以下参数是完整前缀，之后的参数不受这条允许规则限制。' : '全部参数必须完全一致。'}
              </p>
              <pre className={approvalPreview}>{commandLine(row.rule_candidate.argv)}</pre>
              <div className="mt-3 flex flex-wrap justify-end gap-2">
                <Button type="button" compact variant="secondary" disabled={busy || !ready}
                  onClick={() => decide(row, true, 'session', match)}>本会话允许</Button>
                <Button type="button" compact disabled={busy || !ready}
                  onClick={() => decide(row, true, 'persistent', match)}>保存为跨会话规则</Button>
              </div>
            </DetailDialog>
          )}
          <Button type="button" compact disabled={busy || !ready}
            onClick={() => decide(row, true, 'once', 'exact')}>
            {reviewDenied ? '核对后仍允许一次' : row.tool_name === 'execute' ? '仅本次批准' : '允许一次'}
          </Button>
        </div>}
      </div>
      {row.status === 'pending' && !(row.rule_candidate && !reviewDenied) && <p className="m-0 text-xs text-muted">
        {row.tool_name === 'execute' ? '此命令包含脚本或复杂语法，需要逐次确认。'
          : '仅批准这一次具体操作，不保存为后续允许规则。'}
      </p>}
    </article>
  );
}

/** 展示 PG 中的原调用；浏览器只提交真人决定，不生成或恢复图状态。 */
export function ExecutionApprovals({
  run,
  refreshKey,
  onChanged,
}: {
  run: Run;
  refreshKey: string | number;
  onChanged: () => void;
}) {
  const [version, setVersion] = useState(0);
  const result = useResource<Approvals>(
    `/api/runs/${run.root_id}/approvals`,
    `${refreshKey}:${version}`,
  );
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const changed = () => {
    setVersion((value) => value + 1);
    onChanged();
  };
  async function action(path: string, body: unknown) {
    setBusy(true);
    setError('');
    try {
      await send(path, body);
      changed();
    } catch (failure) {
      setError(messageOf(failure));
      changed();
    } finally {
      setBusy(false);
    }
  }
  const paused = run.status === 'paused';
  const ready = (run.status === 'interrupted' || paused) && !run.cancel_requested;
  const unknown = result.data?.commands.filter((row) => row.status === 'unknown') ?? [];
  const files = result.data?.files ?? [];
  if (!result.data) return <ErrorBox message={result.error} />;
  const rows = result.data.actions;
  const mcpWaiting = result.data.mcp.some((receipt) => receipt.status === 'pending');
  return (
    <>
      {(rows.length > 0 || unknown.length > 0 || files.length > 0 || (ready && mcpWaiting)) && (
        <section className="mb-5 space-y-3">
          <h2 className="m-0 text-[15px] font-semibold">执行确认</h2>
          <ErrorBox message={error || result.error} />
          <p>
            {paused
              ? '处理决定后仍保持暂停，请明确继续任务后再执行。'
              : '所有待办处理后会自动继续原任务。拒绝会交给 Agent 选择其他方案；等待期间不占用执行时间。'}
          </p>
          <p className="muted text-muted small text-xs">
            命令在应用所在容器执行。批准只控制是否启动，不提供额外的文件或网络隔离。
          </p>
          {rows.map((row) => (
            <ActionCard
              key={row.id}
              row={row}
              busy={busy}
              ready={ready}
              decide={(item, approve, scope, match) =>
                action(`/api/runs/${run.root_id}/approvals/${item.id}/decision`, {
                  expected_fingerprint: item.fingerprint,
                  approve,
                  scope,
                  match,
                })
              }
            />
          ))}
          {unknown.map((row) => (
            <article
              key={row.id}
              className={approvalCard}
            >
              <div className="space-y-3">
                <strong className="block text-sm">执行结果未知 · 第 {row.attempt} 次尝试</strong>
                <pre className={approvalPreview}>{row.request.args.command}</pre>
                <p className="m-0 break-words text-xs text-muted">工作目录：{row.request.cwd}</p>
                <p>
                  命令可能已产生修改，但结果没有完整保存。请先检查文件或外部结果，再选择；重试可能重复产生副作用。
                </p>
                <div className="flex flex-wrap justify-end gap-2">
                  <Button
                    disabled={busy || !ready}
                    onClick={() =>
                      action(`/api/runs/${run.root_id}/commands/${row.id}/resolve`, {
                        expected_revision: row.revision,
                        decision: 'skip',
                      })
                    }
                  >
                    {paused ? '已核对，跳过（保持暂停）' : '已核对，跳过并继续'}
                  </Button>
                  <Button
                    className="secondary button-secondary"
                    disabled={busy || !ready}
                    onClick={() =>
                      action(`/api/runs/${run.root_id}/commands/${row.id}/resolve`, {
                        expected_revision: row.revision,
                        decision: 'retry',
                      })
                    }
                  >
                    已核对，明确重试一次
                  </Button>
                </div>
              </div>
            </article>
          ))}
          {files.map((row) => (
            <article
              key={row.id}
              className={approvalCard}
            >
              <div className="space-y-3">
                <strong className="block text-sm">
                  文件操作待核对 · {row.status === 'conflict' ? '内容冲突' : '结果未知'}
                </strong>
                <p>
                  <code className="break-all">{row.path}</code> · {displayKind(row.operation,'文件操作')}
                </p>
                <p>
                  不会自动覆盖文件。保留现状并跳过会把未确认结果交给
                  Agent；重新核对只检查当前内容是否等于原预期，再补齐回执和知识同步。
                </p>
                {row.current_preview && (
                  <DetailDialog className="mt-5" title="查看当前文件片段">
                    <pre>{row.current_preview}</pre>
                  </DetailDialog>
                )}
                <p className="muted text-muted small text-xs">
                  {row.inspection_error ||
                    (row.matches_expected
                      ? '当前内容与预期一致，可以重新核对。'
                      : '当前内容不等于预期结果；可以保留现状跳过，或在外部核对后刷新。')}
                </p>
                <div className="flex flex-wrap justify-end gap-2">
                  <Button
                    disabled={busy || !ready}
                    onClick={() =>
                      action(`/api/runs/${run.root_id}/files/${row.id}/resolve`, {
                        expected_revision: row.revision,
                        decision: 'skip',
                      })
                    }
                  >
                    {paused ? '保留现状，跳过（保持暂停）' : '保留现状，跳过并继续'}
                  </Button>
                  <Button
                    className="secondary button-secondary"
                    disabled={busy || !ready || !row.matches_expected}
                    onClick={() =>
                      action(`/api/runs/${run.root_id}/files/${row.id}/resolve`, {
                        expected_revision: row.revision,
                        decision: 'verify',
                      })
                    }
                  >
                    重新核对（不改文件）
                  </Button>
                </div>
              </div>
            </article>
          ))}
          {ready && (
            <Button
              className="secondary button-secondary"
              disabled={busy}
              onClick={() => action(`/api/runs/${run.root_id}/cancel`, {})}
            >
              停止本次任务
            </Button>
          )}
        </section>
      )}
      <MCPApprovals
        rootId={run.root_id}
        refreshKey={`${refreshKey}:${version}`}
        receipts={result.data.mcp}
        onChanged={changed}
      />
    </>
  );
}
