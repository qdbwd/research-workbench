import { displayKind } from '../../shared/utils/labels';
import { formatDateTime } from '../../shared/utils/datetime';
import { Button } from '../../shared/ui/Button';
import { useEffect, useRef, useState } from 'react';
import { Link, Navigate, useLocation, useParams, useSearchParams } from 'react-router-dom';
import { RefreshCw, ArrowUpRight, RotateCcw, Square } from 'lucide-react';
import { messageOf, send, statusText, terminal, useResource } from '../../shared/api/api';
import { RunPauseControl } from './RunPauseControl';
import {
  Badge,
  ErrorBox,
  Loading,
  Markdown,
  PageTitle,
  ResourceUnavailable,
} from '../../shared/ui/components';
import { BackLink } from '../../shared/ui/Workbench';
import { StatusPill } from '../../shared/ui/StatusPill';
import type { Budgets, Run } from '../../shared/types/types';
import { ExecutionApprovals } from '../permissions/ExecutionApprovals';
import { RunQuestions } from './RunQuestions';
import { RunChildren } from './RunChildren';
import { PageTabs } from '../../shared/ui/PageTabs';
import { TaskActivity } from './TaskActivity';
import { RunDiagnostics } from './RunDiagnostics';
import { useRunDetails } from './useRunDetails';
import { DeleteRunButton, RemovedRun } from './DeleteRun';
import { isAutomaticResearch, runKindLabels, runTitle } from './runPresentation';

export { ActivityRunsPage as RunsPage } from '../activity/ActivityRunsPage';

function RunResult({ answer }: { answer: string }) {
  const body = useRef<HTMLDivElement>(null);
  const [overflowing, setOverflowing] = useState(false);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    // 观察正文自身的自然高度，展开/收起只约束外层阅读区。
    const content = body.current?.firstElementChild;
    if (!content) return;
    const measure = () => setOverflowing(content.scrollHeight > 300);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(content);
    return () => observer.disconnect();
  }, [answer]);
  return (
    <section className="mb-5 min-w-0 rounded-xl border border-line bg-white p-5 max-md:p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="m-0 text-base font-semibold">本次结果</h2>
        {overflowing && (
          <Button
            className="button-quiet text-xs"
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded ? '收起为定高滚动' : '展开全高'}
          </Button>
        )}
      </div>
      <div
        ref={body}
        className={`min-w-0 [&_pre]:overflow-x-auto ${
          overflowing
            ? `rounded-lg border border-line bg-[#fafbf9] p-4 ${expanded ? '' : 'scrollbar-subtle max-h-[300px] overflow-y-auto overscroll-contain'}`
            : ''
        }`}
        tabIndex={overflowing && !expanded ? 0 : undefined}
      >
        <Markdown text={answer} />
      </div>
    </section>
  );
}

function ResumeControls({ run, onChanged }: { run: Run; onChanged: () => void }) {
  const [limits, setLimits] = useState<Budgets>(run.budgets);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const labels: Record<keyof Budgets, string> = {
    model_requests: '模型请求总上限',
    tool_calls: '工具尝试总上限',
    searches: '搜索总上限',
    active_seconds: '活跃时间总上限（秒）',
  };
  if (run.kind === 'memory_classification' && !['paused', 'interrupted'].includes(run.status))
    return (
      <p>
        原文已保留。<Link to="/memories">返回长期记忆选择类别或重新分类</Link>。
      </p>
    );
  return (
    <section className="card mb-5.5 rounded-[11px] border border-line bg-white p-6.5 max-md:p-4.5">
      <h2>从已保存的进展继续</h2>
      <p className="muted text-muted">
        {run.kind === 'material'
          ? '继续下载或解析材料，此操作不调用大模型。若材料为 PDF，已完成的页面会保留。'
          : run.kind === 'memory_classification'
            ? '继续原分类任务，已收到的模型响应会复用，不会再次发送同一请求。'
            : '继续使用同一次运行和检查点，已消耗的次数不会清零。已提交的知识变更会保留。'}
      </p>
      <ErrorBox message={error} />
      {run.kind !== 'material' && run.kind !== 'memory_classification' && (
        <div className="budget-inputs grid grid-cols-4 gap-3 max-md:grid-cols-2 [&_label]:text-[11px]">
          {(Object.keys(labels) as (keyof Budgets)[]).map((key) => (
            <label key={key}>
              {labels[key]}
              <input
                type="number"
                min={key === 'searches' ? 0 : 1}
                value={limits[key]}
                onChange={(e) => setLimits({ ...limits, [key]: Number(e.target.value) })}
              />
            </label>
          ))}
        </div>
      )}
      <Button
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setError('');
          try {
            await send(`/api/runs/${run.id}/resume`, { budgets: limits });
            onChanged();
          } catch (error) {
            setError(messageOf(error));
          } finally {
            setBusy(false);
          }
        }}
      >
        <RotateCcw size={16} />
        确认恢复任务
      </Button>
    </section>
  );
}

export function RunPage() {
  const { runId } = useParams();
  const { result, refresh, key, detailsKey } = useRunDetails(runId);
  const [error, setError] = useState('');
  const [stopping, setStopping] = useState(false);
  const [params, setParams] = useSearchParams();
  const { state } = useLocation();
  const viewTab = params.get('tab') === 'diagnostics' ? 'diagnostics' : 'overview';
  const tabs = <PageTabs label="任务视图" active={viewTab}
    tabs={[{id:'overview', title:'概览与产出'}, {id:'diagnostics', title:'深度诊断'}]}
    select={id => {
      const next = new URLSearchParams(params);
      if (id === 'diagnostics') next.set('tab', id);
      else next.delete('tab');
      setParams(next, { state });
    }} />;
  if (result.loading && result.data?.id !== runId) return <Loading />;
  if (!result.data) {
    return (
      <>
        <BackLink to="/system?tab=runs">返回运行记录</BackLink>
        <ResourceUnavailable status={result.errorStatus} message={result.error} />
      </>
    );
  }
  const run = result.data;
  if (run.user_deleted_at) return <RemovedRun run={run} />;
  if (run.details_available === false && viewTab === 'diagnostics')
    return <>
      <BackLink to="/system?tab=runs">返回运行记录</BackLink>
      <PageTitle title="运行结果摘要" />
      {tabs}
      <p role="status" className="text-sm text-muted">诊断详情已过期或正在清理。</p>
    </>;
  if (run.kind === 'research_start' && viewTab === 'overview')
    return (
      <>
        <BackLink to="/system?tab=runs">返回运行记录</BackLink>
        <PageTitle title="研发任务登记">
          {run.outcome.research_task_id && (
            <Link
              className="button button-secondary"
              to={`/research/${run.outcome.research_task_id}`}
            >
              打开研发工作台
            </Link>
          )}
        </PageTitle>
        <section className="rounded-xl border border-line bg-white p-5">
          <p className="m-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{run.task}</p>
          {run.conversation_id && (
            <Link className="mt-3 inline-block" to={`/chat/${run.conversation_id}`}>
              返回会话
            </Link>
          )}
        </section>
      </>
    );
  if (run.details_available === false)
    return (
      <>
        <BackLink to="/system?tab=runs">返回运行记录</BackLink>
        <PageTitle title="运行结果摘要">
          <DeleteRunButton run={run} leave />
        </PageTitle>
        <section className="card mb-5.5 rounded-[11px] border border-line bg-white p-6.5 max-md:p-4.5">
          <h2>{runTitle(run)}</h2>
          <Badge status={run.status} />
          <p className="notice border-l-[3px] border-[#c0a76b] bg-[#fef3c7] px-4 py-3 text-[13px] [overflow-wrap:anywhere]">
            完整执行详情已过期或正在清理，无法原地恢复或导出完整轨迹。下方保留简短结果，聊天和独立文档仍可继续使用。
          </p>
          {run.details_expires_at && (
            <p className="muted text-muted">
              详情保留至：{formatDateTime(run.details_expires_at)}
            </p>
          )}
          {run.outcome.answer && <Markdown text={run.outcome.answer} />}
          {run.conversation_id && <Link to={`/chat/${run.conversation_id}`}>回到对话 →</Link>}
        </section>
        <TaskActivity key={`activity:${run.id}`} run={run} refreshKey={detailsKey} />
      </>
    );
  const tone = ['paused', 'waiting_input', 'waiting_children'].includes(run.status)
    ? 'warning'
    : ['completed', 'running'].includes(run.status)
      ? 'success'
      : terminal(run.status)
        ? 'danger'
        : 'neutral';
  return (
    <>
      <BackLink to="/system?tab=runs">返回运行记录</BackLink>
      <div role="group" aria-label="运行操作">
        <PageTitle title="任务详情">
          <div className="flex flex-wrap items-center gap-2">
            <RunPauseControl
              key={run.id}
              run={run}
              onChanged={refresh}
              toolbar
              onError={setError}
            />
            {!terminal(run.status) && (
              <Button
                type="button"
                variant="danger"
                compact
                disabled={stopping || run.cancel_requested}
                onClick={async () => {
                  setStopping(true);
                  setError('');
                  try {
                    await send(`/api/runs/${run.id}/cancel`);
                    refresh();
                  } catch (failure) {
                    setError(messageOf(failure));
                  } finally {
                    setStopping(false);
                  }
                }}
              >
                <Square size={12} aria-hidden="true" /> 停止本次任务
              </Button>
            )}
            <DeleteRunButton run={run} leave />
            <Button variant="secondary" compact onClick={refresh}>
              <RefreshCw size={14} />
              刷新
            </Button>
          </div>
        </PageTitle>
        <ErrorBox message={error || result.error} />
        {run.status === 'queued' && <RunBlocking runId={run.id} />}
        <section
          aria-label="任务摘要"
          className="mb-5 min-w-0 rounded-xl border border-line bg-white p-5 max-md:p-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-line pb-3 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <StatusPill tone={tone}>{statusText[run.status] ?? run.status}</StatusPill>
              <span className="rounded-full border border-line bg-canvas px-2 py-0.5 text-control">
                {isAutomaticResearch(run) ? '研发自动任务' : runKindLabels[run.kind]}
              </span>
              <time dateTime={run.created_at} className="text-muted tabular-nums">
                {new Date(run.created_at).toLocaleString('zh-CN')}
              </time>
            </div>
            <div className="ml-auto flex flex-wrap items-center justify-end gap-1.5">
              {run.conversation_id && (
                <Link
                  className="button button-secondary button-compact text-xs"
                  to={`/chat/${run.conversation_id}`}
                >
                  回到对话 <ArrowUpRight size={13} aria-hidden="true" />
                </Link>
              )}
              {run.outcome.source_id && (
                <Link
                  className="button button-secondary button-compact text-xs"
                  to={`/sources/${run.outcome.source_id}`}
                >
                  查看来源材料 →
                </Link>
              )}
            </div>
          </div>
          <h2 className="mt-3.5 mb-1 text-base leading-normal font-semibold whitespace-pre-wrap [overflow-wrap:anywhere]">
            {runTitle(run)}
          </h2>
          {run.input?.research?.branch_name && (
            <p className="mt-0 mb-3.5 text-xs text-muted">分支 {run.input.research.branch_name}</p>
          )}
          <div className="mt-3.5 grid grid-cols-2 gap-3 tabular-nums md:grid-cols-4">
            {(
              [
                ['模型请求', run.model_usage?.root_used, run.budgets.model_requests],
                ['工具尝试', run.tool_calls, run.budgets.tool_calls],
                ['搜索调用', run.searches, run.budgets.searches],
                ['活跃执行时间', run.active_ms / 1000, run.budgets.active_seconds],
              ] as const
            ).map(([label, used, limit], index) => {
              const material = run.kind === 'material';
              const ratio = limit && used != null ? Math.min(100, (100 * used) / limit) : 0;
              return (
                <div key={label} className="min-w-0 rounded-[10px] bg-canvas px-[13px] py-[11px]">
                  <strong className="block text-xl leading-tight font-semibold text-ink">
                    {used == null ? '—' : index === 3 ? used.toFixed(1) : used}
                    <small className="text-xs font-normal text-muted">
                      {material && index === 0 ? '' : ' / ' + limit}
                      {index === 3 ? ' 秒' : ''}
                    </small>
                  </strong>
                  <div className="mt-1 flex justify-between text-[11.5px] text-muted">
                    <span>{label}</span>
                    {!material && used != null && limit > 0 && <span>{Math.round(ratio)}%</span>}
                  </div>
                  {!material && (
                    <div className="mt-[7px] h-1 overflow-hidden rounded-full bg-line">
                      <span
                        className={
                          'block h-full rounded-full ' + (ratio >= 90 ? 'bg-[#b45309]' : 'bg-brand')
                        }
                        style={{ width: ratio + '%' }}
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          {run.kind === 'material' && (
            <p className="mt-2 mb-0 text-xs text-muted">材料下载与解析不调用大模型。</p>
          )}
          {run.stop_reason && (
            <p className="notice border-l-[3px] border-[#c0a76b] bg-[#fef3c7] px-4 py-3 text-[13px] [overflow-wrap:anywhere]">
              停止原因：{run.stop_reason}
            </p>
          )}
        </section>
      </div>
      {tabs}
      {viewTab === 'diagnostics' ? (
        <RunDiagnostics key={`inline-diagnostics:${run.id}`} run={run} refreshKey={detailsKey} />
      ) : (
        <>
          <ExecutionApprovals run={run} refreshKey={key} onChanged={refresh} />
          <RunQuestions run={run} refreshKey={key} onChanged={refresh} />
          <RunChildren key={`children:${run.id}`} run={run} refreshKey={key} onChanged={refresh} />
          {terminal(run.status) &&
            run.status !== 'completed' &&
            run.resumable !== false &&
            !run.parent_id &&
            !['waiting_approval', 'execution_unknown'].includes(run.outcome.kind ?? '') && (
              <ResumeControls key={`${run.id}:${run.generation}`} run={run} onChanged={refresh} />
            )}
          {run.outcome.answer && <RunResult key={run.id} answer={run.outcome.answer} />}
          <TaskActivity key={`activity:${run.id}`} run={run} refreshKey={detailsKey} />
        </>
      )}
    </>
  );
}

export function RunArtifactPage() {
  const { runId, artifactId } = useParams();
  return (
    <RunArtifactView
      key={`${runId ?? ''}:${artifactId ?? ''}`}
      runId={runId}
      artifactId={artifactId}
    />
  );
}

function RunArtifactView({ runId, artifactId }: { runId?: string; artifactId?: string }) {
  const [start, setStart] = useState(0);
  const [promoting, setPromoting] = useState<'library' | 'workspace' | null>(null);
  const [promoteError, setPromoteError] = useState('');
  const [savedSourceUrl, setSavedSourceUrl] = useState<string | null>(null);
  const [savedWorkspace, setSavedWorkspace] = useState<{
    workspace_path: string;
    viewer_url: string;
  } | null>(null);
  const promoteAbort = useRef<AbortController | null>(null);
  useEffect(() => () => promoteAbort.current?.abort(), []);
  const result = useResource<{
    source_url?: string;
    text: string;
    kind: string;
    start: number;
    end: number;
    total_length: number;
    next_start: number | null;
    image_url?: string;
    can_promote_library?: boolean;
    can_save_workspace?: boolean;
    promoted_source_url?: string | null;
  }>(`/api/runs/${runId}/artifacts/${artifactId}?start=${start}`);
  if (result.data?.source_url) return <Navigate to={result.data.source_url} replace />;
  const libraryUrl = savedSourceUrl ?? result.data?.promoted_source_url ?? null;

  async function promote(target: 'library' | 'workspace') {
    if (!runId || !artifactId || promoting !== null) return;
    promoteAbort.current?.abort();
    const controller = new AbortController();
    promoteAbort.current = controller;
    setPromoting(target);
    setPromoteError('');
    try {
      const response = await send<{
        target: 'library' | 'workspace';
        source_url?: string;
        workspace_path?: string;
        viewer_url?: string;
      }>(
        `/api/runs/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(artifactId)}/promote`,
        { target },
        'POST',
        controller.signal,
      );
      if (controller.signal.aborted) return;
      if (target === 'library' && response.source_url) {
        setSavedSourceUrl(response.source_url);
      } else if (target === 'workspace' && response.viewer_url && response.workspace_path) {
        setSavedWorkspace({
          workspace_path: response.workspace_path,
          viewer_url: response.viewer_url,
        });
      }
    } catch (failure) {
      if (!controller.signal.aborted) setPromoteError(messageOf(failure));
    } finally {
      if (!controller.signal.aborted) setPromoting(null);
    }
  }

  return (
    <>
      <BackLink to={`/runs/${runId}`}>返回运行详情</BackLink>
      <PageTitle title="运行材料原文">
        {result.data && (
          <div className="flex flex-wrap items-center gap-2">
            {result.data.can_promote_library && !libraryUrl && (
              <Button
                type="button"
                variant="secondary"
                disabled={promoting !== null}
                onClick={() => void promote('library')}
              >
                {promoting === 'library' ? '正在保存…' : '保存到材料库'}
              </Button>
            )}
            {result.data.can_save_workspace && (
              <Button
                type="button"
                variant="secondary"
                disabled={promoting !== null}
                onClick={() => void promote('workspace')}
              >
                {promoting === 'workspace' ? '正在保存…' : '保存到工作区'}
              </Button>
            )}
          </div>
        )}
      </PageTitle>
      <ErrorBox message={promoteError} />
      {(libraryUrl || savedWorkspace) && (
        <div className="mb-4 flex min-w-0 flex-wrap items-center gap-3 rounded-lg border border-[#cde0d8] bg-[#f6faf8] px-4 py-3 text-sm">
          {libraryUrl && (
            <Link
              className="button button-secondary button-compact shrink-0 text-xs"
              to={libraryUrl}
            >
              已保存到材料库 · 查看材料 →
            </Link>
          )}
          {savedWorkspace && (
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="min-w-0 text-xs text-control [overflow-wrap:anywhere]">
                已保存到工作区：<code className="break-all">{savedWorkspace.workspace_path}</code>
              </span>
              <Link
                className="button button-secondary button-compact shrink-0 text-xs"
                to={savedWorkspace.viewer_url}
              >
                查看文件 →
              </Link>
            </div>
          )}
        </div>
      )}
      {result.loading ? (
        <Loading />
      ) : result.error || !result.data ? (
        <ResourceUnavailable status={result.errorStatus} message={result.error} />
      ) : (
        <section className="card mb-5.5 rounded-[11px] border border-line bg-white p-6.5 max-md:p-4.5">
          {result.data.kind === 'browser_screenshot' && result.data.image_url ? (
            <img
              className="mx-auto block h-auto max-h-[70dvh] max-w-full rounded-lg border border-line object-contain"
              alt="浏览器取证截图"
              src={result.data.image_url}
            />
          ) : (
            <>
              <p>
                {displayKind(result.data.kind,'运行产物')} · 字符 {result.data.start}–{result.data.end} /{' '}
                {result.data.total_length}
              </p>
              <pre className="source-text">{result.data.text}</pre>
              <div className="row flex items-center gap-3">
                <Button
                  className="secondary button-secondary"
                  disabled={start === 0}
                  onClick={() => setStart(Math.max(0, start - 6000))}
                >
                  上一段
                </Button>
                <Button variant="secondary"
                  disabled={result.data.next_start === null}
                  onClick={() => setStart(result.data?.next_start ?? start)}
                >
                  下一段
                </Button>
              </div>
            </>
          )}
        </section>
      )}
    </>
  );
}

type RunBlockingState = {
  id: string;
  status: string;
  claimable: boolean;
  reason: string;
  detail: string;
  action?: string;
  href: string;
};

/** 排队原因来自服务端领取规则；这里只解释原因并链接原处理入口，不重试。 */
function RunBlocking({ runId }: { runId: string }) {
  const { data, error } = useResource<RunBlockingState>(`/api/readiness/runs/${runId}`);
  if (error || !data || data.claimable) return null;
  return (
    <p
      className="notice border-l-[3px] border-[#c0a76b] bg-[#fef3c7] px-4 py-3 text-[13px] [overflow-wrap:anywhere]"
      role="status"
    >
      还在排队：{data.detail}
      {data.action ? ` · ${data.action}` : ''}{' '}
      <Link className="button button-secondary button-compact" to={data.href}>
        前往处理入口 →
      </Link>
    </p>
  );
}
