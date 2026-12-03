import { useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { api, messageOf, send, useResource } from '../../shared/api/api';
import type { Run } from '../../shared/types/types';
import { Button } from '../../shared/ui/Button';
import { ErrorBox, Loading } from '../../shared/ui/components';
import { returnLinkState } from '../../shared/ui/Workbench';
import { BrowserScreenshotButton } from './BrowserScreenshotButton';
import { formatDuration } from './runPresentation';
import { ChangeCard, type Change, type Job } from '../evolution/LearningJourneyList';

type CapturedSource = {
  id: string;
  title: string;
  kind: string;
  origin?: string | null;
  independently_saved: boolean;
  view_url: string;
};

type ScreenshotItem = {
  id: string;
  created_at: string;
};

type ToolItem = {
  id: string;
  sequence?: number;
  name: string;
  display_name: string;
  status: string;
  created_at: string;
  arg_summary?: string | null;
  error?: string | null;
  duration_ms?: number | null;
};

type ToolDetail = {
  run_id: string;
  tool_call_id: string;
  status: string;
  duration_ms: number | null;
  args: unknown;
  output: unknown;
  events: { sequence: number; kind: string; data: Record<string, unknown>; created_at: string }[];
};

type EvolutionReviewProjection = {
  job: Job & { trigger_kind?: string; result_summary?: Record<string, unknown> };
  changes: Change[];
  counts: {
    applied: number;
    pending_review: number;
    approved: number;
    rejected: number;
    rolled_back: number;
    skipped_conflict: number;
  };
};

type Summary = {
  tools: ToolItem[];
  tools_truncated: boolean;
  drafts: { id: string; title: string | null; status: string }[];
  drafts_truncated: boolean;
  deliveries: { id: string; name: string; bytes: number; url: string; view_url: string }[];
  deliveries_truncated: boolean;
  captured_sources?: CapturedSource[];
  screenshots?: ScreenshotItem[];
  evolution_review?: EvolutionReviewProjection | null;
};
const statuses: Record<string, string> = {
  started: '已开始',
  returned: '已返回',
  replayed: '复用已保存结果',
  error: '未完成或出错',
  unsettled: '结果尚未核对',
};
const hasError = (tool: ToolItem) => ['error', 'unsettled'].includes(tool.status);

function formatDetailBlock(value: unknown): string {
  if (value === null || value === undefined) return '（无内容）';
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        return JSON.stringify(JSON.parse(trimmed), null, 2);
      } catch {
        return value;
      }
    }
    return value;
  }
  return JSON.stringify(value, null, 2);
}

/** 日常任务详情读取有界摘要，支持单步工具原地按需展开及来源材料一键入库。 */
export function TaskActivity({ run, refreshKey }: { run: Run; refreshKey: string }) {
  const [expanded, setExpanded] = useState(false);
  const [errorsOnly, setErrorsOnly] = useState(false);
  const [newestFirst, setNewestFirst] = useState(false);
  const [retry, setRetry] = useState(0);
  const [openToolId, setOpenToolId] = useState<string | null>(null);
  const [toolDetails, setToolDetails] = useState<Record<string, ToolDetail>>({});
  const [toolLoading, setToolLoading] = useState<string | null>(null);
  const [toolError, setToolError] = useState<Record<string, string>>({});
  const [savingSourceId, setSavingSourceId] = useState<string | null>(null);
  const [savedSourceIds, setSavedSourceIds] = useState<Record<string, boolean>>({});
  const [saveError, setSaveError] = useState('');

  const result = useResource<Summary>(`/api/runs/${run.id}/summary`, `${refreshKey}:${retry}`);
  const data = result.data;
  const tools = data?.tools ?? [];
  const capturedSources = data?.captured_sources ?? [];
  const screenshots = data?.screenshots ?? [];
  const errors = tools.filter(hasError).length;
  const timed = tools.filter((tool) => tool.duration_ms != null);
  const total = timed.reduce((sum, tool) => sum + (tool.duration_ms ?? 0), 0);
  // API 按最后一次观测的序号倒序返回，界面默认从较早的步骤开始阅读。
  const ordered = tools.slice().reverse().map((tool, index) => ({ tool, number: index + 1 }));
  if (newestFirst) ordered.reverse();
  const visible = errorsOnly && errors ? ordered.filter(({ tool }) => hasError(tool)) : ordered;
  const hasDeliveries = Boolean(
    data &&
      (data.deliveries.length ||
        data.drafts.length ||
        capturedSources.length ||
        screenshots.length),
  );

  async function toggleTool(tool: ToolItem) {
    if (openToolId === tool.id) {
      setOpenToolId(null);
      return;
    }
    setOpenToolId(tool.id);
    if (toolDetails[tool.id]) return;
    setToolLoading(tool.id);
    setToolError((prev) => ({ ...prev, [tool.id]: '' }));
    try {
      const detail = await api<ToolDetail>(
        `/api/runs/${encodeURIComponent(run.id)}/tools/${encodeURIComponent(tool.id)}`,
      );
      setToolDetails((prev) => ({ ...prev, [tool.id]: detail }));
    } catch (failure) {
      setToolError((prev) => ({ ...prev, [tool.id]: messageOf(failure) }));
    } finally {
      setToolLoading((current) => (current === tool.id ? null : current));
    }
  }

  async function saveSourceToLibrary(sourceId: string) {
    setSavingSourceId(sourceId);
    setSaveError('');
    try {
      await send(`/api/sources/${encodeURIComponent(sourceId)}/save`);
      setSavedSourceIds((prev) => ({ ...prev, [sourceId]: true }));
    } catch (failure) {
      setSaveError(messageOf(failure));
    } finally {
      setSavingSourceId((current) => (current === sourceId ? null : current));
    }
  }

  const location = useLocation();
  const returnToRun = returnLinkState(location, '返回任务详情');

  return (
    <section
      className="mb-6 min-w-0 rounded-xl border border-line bg-white p-5 max-md:p-4"
      aria-label="任务产出与活动"
    >
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="m-0 text-base font-semibold">任务产出与活动</h2>
        <div className="flex flex-wrap items-center gap-3 text-xs">
            {run.conversation_id && (
              <Link className="button button-secondary button-compact" to={`/sources?conversation_id=${encodeURIComponent(run.conversation_id)}`}>
              本会话材料 →
            </Link>
          )}
            <Link className="button button-secondary button-compact" to="/sources">管理材料与交付文件 →</Link>
        </div>
      </div>
      <ErrorBox message={result.error || saveError} />
      {result.error && (
        <Button className="secondary button-secondary" onClick={() => setRetry((n) => n + 1)}>
          重试加载任务摘要
        </Button>
      )}
      {result.loading && !result.data && <Loading />}
      {data && (
        <>
          {data.evolution_review && (
            <section
              aria-label="本次复盘结果"
              className="mb-4 rounded-xl border border-line bg-canvas p-4"
            >
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <h3 className="m-0 text-sm font-semibold text-ink">本次复盘结果</h3>
                  <span className="rounded-full bg-[#eaf5ee] px-2 py-0.5 font-medium text-[#216342]">
                    已应用 {data.evolution_review.counts.applied + data.evolution_review.counts.approved}
                  </span>
                  <span className="rounded-full bg-white px-2 py-0.5 text-control border border-line">
                    待审核 {data.evolution_review.counts.pending_review}
                  </span>
                  <span className="rounded-full bg-white px-2 py-0.5 text-control border border-line">
                    已驳回 {data.evolution_review.counts.rejected}
                  </span>
                  {data.evolution_review.counts.rolled_back > 0 && (
                    <span className="rounded-full bg-white px-2 py-0.5 text-control border border-line">
                      已回滚 {data.evolution_review.counts.rolled_back}
                    </span>
                  )}
                </div>
                <Link
                  to={
                    data.evolution_review.job.job_type === 'skill_review'
                      ? '/memories?tab=review&kind=skill'
                      : '/memories?tab=review'
                  }
                  className="button button-secondary button-compact"
                >
                  前往记忆与进化中心 →
                </Link>
              </div>
              {data.evolution_review.changes.length === 0 ? (
                <p className="m-0 text-xs text-muted">本次后台复盘未产生新的记忆或技能变更。</p>
              ) : (
                <div className="grid gap-3">
                  {data.evolution_review.changes.map((change) => (
                    <ChangeCard
                      key={change.id}
                      change={change}
                      hideRunLink
                      refreshed={() => setRetry((n) => n + 1)}
                    />
                  ))}
                </div>
              )}
              <p className="mt-2.5 mb-0 text-xs text-muted">
                注：后台复盘由系统读取会话切片后单次结构化审阅，不开放通用工具调用。
              </p>
            </section>
          )}
          {hasDeliveries ? <div className="mb-4 rounded-lg border border-line bg-canvas p-3">
            <h3 className="mt-0 mb-2 text-sm font-semibold">任务产出</h3>
            <div className="scrollbar-subtle grid max-h-[260px] gap-3 overflow-y-auto overscroll-contain pr-1 text-sm">
              {capturedSources.length > 0 && <div>
                <h4 className="my-1 text-xs font-semibold text-control">抓取与读取的来源材料</h4>
                {capturedSources.map((source) => {
                  const isSaved = source.independently_saved || Boolean(savedSourceIds[source.id]);
                  return (
                    <div key={source.id}
                      className="flex flex-wrap items-center justify-between gap-2 border-b border-line py-2 last:border-0">
                      <div className="min-w-0 flex-1">
                        <Link className="font-medium [overflow-wrap:anywhere]" to={source.view_url} state={returnToRun}>
                          {source.title}
                        </Link>
                        <span className="ml-2 rounded bg-white px-1.5 py-0.5 text-[11px] text-muted">
                          {source.kind}
                        </span>
                      </div>
                      <div className="flex shrink-0 items-center gap-2 text-xs">
                        <Link className="button button-secondary button-compact" to={source.view_url} state={returnToRun}>阅读正文</Link>
                        {isSaved ? (
                          <span className="text-muted">已在材料库</span>
                        ) : (
                          <Button
                            type="button"
                            className="secondary button-secondary small text-xs"
                            disabled={savingSourceId === source.id}
                            onClick={() => void saveSourceToLibrary(source.id)}
                          >
                            {savingSourceId === source.id ? '保存中…' : '保存到材料库'}
                          </Button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>}
              {screenshots.length > 0 && <div>
                <h4 className="my-1 text-xs font-semibold text-control">浏览器归档截图</h4>
                {screenshots.map((shot, idx) => (
                  <div key={shot.id}
                    className="flex flex-wrap items-center justify-between gap-2 border-b border-line py-2 last:border-0 text-xs">
                    <span className="text-control">
                      截图 #{idx + 1} · {new Date(shot.created_at).toLocaleTimeString()}
                    </span>
                    <BrowserScreenshotButton runId={run.id} artifactId={shot.id} />
                  </div>
                ))}
              </div>}
              {data.deliveries.length > 0 && <div>
                <h4 className="my-1 text-xs font-semibold text-control">已交付文件</h4>
                {data.deliveries.map((file) => <div key={file.id}
                  className="flex flex-wrap items-center justify-between gap-2 border-b border-line py-2 last:border-0">
                  <Link className="min-w-0 [overflow-wrap:anywhere]" to={file.view_url}>{file.name}</Link>
                  <a className="button button-secondary button-compact" href={file.url} download>下载 · {(file.bytes / 1024).toFixed(1)} KB</a>
                </div>)}
                {data.deliveries_truncated && <p className="text-xs text-muted">这里显示最近 50 份交付。</p>}
              </div>}
              {data.drafts.length > 0 && <div>
                <h4 className="my-1 text-xs font-semibold text-control">知识草稿与变更</h4>
                {data.drafts.map((draft) => <div key={draft.id} className="py-1 [overflow-wrap:anywhere]">
                  <Link to={`/knowledge/reviews/${draft.id}`} state={returnToRun}>{draft.title || '查看知识变更'} →</Link>
                </div>)}
                {data.drafts_truncated && <Link className="button button-secondary button-compact" to="/knowledge/reviews">查看全部知识变更 →</Link>}
              </div>}
            </div>
          </div> : <p className="mt-0 mb-3 text-xs text-muted">本次任务暂无文件或知识草稿。</p>}
          {run.details_available !== false && (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-2">
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
                  <h3 className="m-0 text-sm font-semibold text-ink">工具活动</h3>
                  <span>{tools.length} 步</span>
                  {errors > 0 && <span className="text-danger">{errors} 步出错或待核对</span>}
                  {timed.length > 0 && <span>可观测耗时 {formatDuration(total)}</span>}
                </div>
                {tools.length > 0 && <div className="flex flex-wrap items-center gap-1.5">
                  {errors > 0 && <div role="group" aria-label="工具活动筛选" className="flex rounded-lg bg-canvas p-0.5">
                    <Button className="small text-xs" variant={errorsOnly ? 'secondary' : 'primary'}
                      aria-pressed={!errorsOnly} onClick={() => setErrorsOnly(false)}>全部</Button>
                    <Button className="small text-xs" variant={errorsOnly ? 'primary' : 'secondary'}
                      aria-pressed={errorsOnly} onClick={() => setErrorsOnly(true)}>仅出错</Button>
                  </div>}
                  <Button className="small button-secondary text-xs" onClick={() => setNewestFirst((value) => !value)}>
                    顺序：{newestFirst ? '最新优先 ↓' : '时间正序 ↑'}
                  </Button>
                </div>}
              </div>
              {tools.length > 0 ? <ol aria-label="工具活动"
                className="scrollbar-subtle m-0 max-h-[460px] list-none divide-y divide-line overflow-y-auto overscroll-contain p-0 pr-1">
                {(expanded ? visible : visible.slice(0, 6)).map(({ tool, number }) => {
                  const isOpen = openToolId === tool.id;
                  const detail = toolDetails[tool.id];
                  const loadErr = toolError[tool.id];
                  return (
                    <li key={tool.id} className="min-w-0 py-1.5 text-xs">
                      <button
                        type="button"
                        aria-expanded={isOpen}
                        onClick={() => void toggleTool(tool)}
                        className="grid w-full min-w-0 grid-cols-[auto_auto_minmax(0,1fr)] items-center gap-x-2 gap-y-1 rounded-lg px-1.5 py-1.5 text-left hover:bg-canvas md:grid-cols-[auto_auto_minmax(0,1fr)_auto]"
                      >
                        {isOpen ? (
                          <ChevronDown size={14} className="shrink-0 text-muted" aria-hidden="true" />
                        ) : (
                          <ChevronRight size={14} className="shrink-0 text-muted" aria-hidden="true" />
                        )}
                        <span className="font-mono text-muted">#{number}</span>
                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                          <span className={`rounded px-1.5 py-0.5 ${hasError(tool) ? 'bg-[#fff1ec] text-danger' : 'bg-sidebar text-brand'}`}>
                            {statuses[tool.status] || tool.status}
                          </span>
                          <span className="min-w-0 break-all font-medium text-ink" title={tool.name}>{tool.display_name}</span>
                          {tool.arg_summary && <code className="max-w-full truncate rounded bg-canvas px-1.5 py-0.5 text-control"
                            title={tool.arg_summary}>{tool.arg_summary}</code>}
                        </div>
                        <div className="col-start-3 flex flex-wrap gap-2 tabular-nums text-muted md:col-start-auto">
                          {tool.duration_ms != null && <span>{formatDuration(tool.duration_ms)}</span>}
                          <time dateTime={tool.created_at}>{new Date(tool.created_at).toLocaleTimeString()}</time>
                        </div>
                      </button>
                      {tool.error && !isOpen && (
                        <p className="mt-0.5 mb-1 ml-7 truncate text-[11px] text-danger" title={tool.error}>
                          {tool.error}
                        </p>
                      )}
                      {isOpen && (
                        <div className="mt-1.5 mb-1 ml-6 grid gap-2 rounded-lg border border-line bg-[#fafbf9] p-3">
                          {tool.error && (
                            <p role="alert" className="m-0 rounded bg-[#fff1ec] px-2.5 py-1.5 text-xs text-danger [overflow-wrap:anywhere]">
                              错误原因：{tool.error}
                            </p>
                          )}
                          {toolLoading === tool.id && <p className="m-0 text-muted">正在加载该步骤详情…</p>}
                          {loadErr && <p role="alert" className="m-0 text-danger">{loadErr}</p>}
                          {detail && (
                            <>
                              <div>
                                <div className="mb-1 text-[11px] font-semibold text-control">调用入参（{tool.name}）</div>
                                <pre className="scrollbar-subtle m-0 max-h-48 overflow-auto rounded bg-white p-2 font-mono text-[11px] whitespace-pre-wrap [overflow-wrap:anywhere]">
                                  {formatDetailBlock(detail.args)}
                                </pre>
                              </div>
                              <div>
                                <div className="mb-1 text-[11px] font-semibold text-control">返回结果 / 输出</div>
                                <pre className="scrollbar-subtle m-0 max-h-60 overflow-auto rounded bg-white p-2 font-mono text-[11px] whitespace-pre-wrap [overflow-wrap:anywhere]">
                                  {formatDetailBlock(detail.output)}
                                </pre>
                              </div>
                            </>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ol> : <p className="text-xs text-muted">暂无工具活动。</p>}
              {visible.length > 6 && (
                <Button
                  className="secondary button-secondary mt-3"
                  aria-expanded={expanded}
                  onClick={() => setExpanded(!expanded)}
                >
                  {expanded ? '收起工具活动' : `展开工具活动（${visible.length}）`}
                </Button>
              )}
              {data.tools_truncated && (
                <p className="mb-0 text-xs text-muted">显示最近 50 项工具活动 · <Link to={`/runs/${run.id}/diagnostics`}>查看完整事件诊断 →</Link></p>
              )}
            </>
          )}
        </>
      )}
    </section>
  );
}
