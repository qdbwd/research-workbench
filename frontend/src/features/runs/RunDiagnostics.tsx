import { displayKind } from '../../shared/utils/labels';
import { formatDateTime } from '../../shared/utils/datetime';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useResource } from '../../shared/api/api';
import type { ModelRecord, Run } from '../../shared/types/types';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { StatusPill } from '../../shared/ui/StatusPill';
import { ErrorBox } from '../../shared/ui/components';
import { BrowserScreenshotButton } from './BrowserScreenshotButton';
import { RuntimeResources, type RuntimeManifest, type Continuation } from './RuntimeResources';
import { formatDuration } from './runPresentation';

type Records = {
  models: ModelRecord[];
  artifacts: { id: string; kind: string; length: number | null; available?: boolean }[];
  resources?: RuntimeManifest | null;
  continuation?: Continuation | null;
};

const modelStatuses: Record<string, string> = {
  succeeded: '成功',
  failed: '失败',
  reserved: '已预占',
  running: '进行中',
  unknown: '结果待核对',
};

const modalPre =
  'scrollbar-subtle m-0 max-h-72 overflow-auto rounded-xl border border-line bg-canvas p-3.5 font-mono text-xs leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]';
const purposeLabels: Record<string, string> = {
  agent_step: '助手推理',
  conversation: '对话生成',
  main: '主助手推理',
  tool_selection: '工具选择',
  planning: '任务规划',
  summarization: '摘要生成',
  verifier: '独立验收',
  evaluation: '评估',
  skill_evolution_review: '技能复盘审阅',
  memory_evolution_review: '记忆复盘审阅',
  skill_review: '技能复盘审阅',
  memory_review: '记忆复盘审阅',
};

type Props = { run: Run; refreshKey: string };

export function RunDiagnostics({ run, refreshKey, legacy }: Props & { legacy: boolean }) {
  const [open, setOpen] = useState(legacy);
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!legacy) return;
    const frame = requestAnimationFrame(() => {
      const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      panel.current?.scrollIntoView?.({ block: 'start', behavior: reduced ? 'instant' : 'smooth' });
    });
    return () => cancelAnimationFrame(frame);
  }, [legacy]);
  return (
    <section
      id="run-diagnostics"
      ref={panel}
      aria-label="模型调用与运行资料"
      className="mb-4 min-w-0 scroll-mt-4 rounded-xl border border-line bg-white"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4 max-md:p-3.5">
        <div>
          <h2 className="m-0 text-[14.5px] font-semibold">模型调用与运行资料（排障用）</h2>
          <p className="mt-0.5 mb-0 text-xs text-muted">
            按需加载实际模型输入输出、内部产物与运行依据；底层原始事件请点击顶部「导出诊断 JSON」。
          </p>
          {run.details_expires_at && (
            <p className="mt-1 mb-0 text-xs text-muted tabular-nums">
              详情保留至：{formatDateTime(run.details_expires_at)}
            </p>
          )}
        </div>
        <Button
          variant="secondary"
          compact
          className="max-md:min-h-9"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {open ? '收起排障详情' : '展开排障详情'}
        </Button>
      </div>
      {/* 折叠即卸载，useResource 负责中止请求，弹窗与重试状态随之释放。 */}
      {open && <DiagnosticRecords run={run} refreshKey={refreshKey} />}
    </section>
  );
}

function validTokens(record: ModelRecord) {
  const value = record.usage?.total_tokens;
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function DiagnosticRecords({ run, refreshKey }: Props) {
  const [retry, setRetry] = useState(0);
  const [selected, setSelected] = useState<{ title: string; model: ModelRecord }>();
  const records = useResource<Records>(
    `/api/runs/${run.id}/records?after=0`,
    `${refreshKey}:${retry}`,
  );
  const data = records.data;
  if (records.error)
    return (
      <div className="border-t border-line p-4">
        <ErrorBox message={records.error} />
        <Button variant="secondary" compact onClick={() => setRetry((n) => n + 1)}>
          重试加载诊断
        </Button>
      </div>
    );
  if (!data)
    return (
      <p className="m-0 border-t border-line p-4 text-sm text-muted" role="status">
        诊断记录加载中…
      </p>
    );
  const tokens = data.models.flatMap((record) => validTokens(record) ?? []);
  const first = data.models.flatMap((record) => record.first_token_ms ?? []);
  const durations = data.models.flatMap((record) => record.duration_ms ?? []);
  const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
  return (
    <section
      aria-label="任务诊断"
      className="grid min-w-0 grid-cols-1 gap-5 border-t border-line p-5 tabular-nums max-md:p-3.5"
    >
      <section className="min-w-0">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h3 className="m-0 text-sm font-semibold">模型调用（{data.models.length} 次）</h3>
          <span className="text-xs text-muted">
            累计 {tokens.length ? sum(tokens).toLocaleString('zh-CN') : '—'} tokens · 平均首字{' '}
            {first.length ? formatDuration(sum(first) / first.length) : '—'} · 总耗时{' '}
            {durations.length ? formatDuration(sum(durations)) : '—'}
          </span>
        </div>
        {data.models.length ? (
          <ol
            aria-label="模型调用记录"
            className="scrollbar-subtle m-0 grid max-h-[300px] list-none divide-y divide-line overflow-y-auto overscroll-contain rounded-xl border border-line p-0"
          >
            {data.models.map((record, index) => (
              <li
                key={record.id}
                className="flex min-w-0 flex-wrap items-center justify-between gap-3 px-4 py-3 text-[13px]"
              >
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className="font-mono text-muted">#{index + 1}</span>
                  <strong className="[overflow-wrap:anywhere]">
                    {purposeLabels[record.purpose] ?? '模型推理'}
                  </strong>

                  <StatusPill
                    tone={
                      record.status === 'succeeded'
                        ? 'success'
                        : record.status === 'failed'
                          ? 'danger'
                          : 'neutral'
                    }
                  >
                    {modelStatuses[record.status] ?? record.status}
                  </StatusPill>
                  <span className="text-muted">
                    {validTokens(record)?.toLocaleString('zh-CN') ?? '—'} tokens
                  </span>
                  <span className="text-muted">
                    耗时 {record.duration_ms == null ? '未知' : formatDuration(record.duration_ms)}
                  </span>
                  <span className="text-muted">
                    首字{' '}
                    {record.first_token_ms == null
                      ? '未观测到'
                      : formatDuration(record.first_token_ms)}
                  </span>
                </div>
                <Button
                  variant="secondary"
                  compact
                  aria-label={`查看第 ${index + 1} 次模型请求 / 响应`}
                  onClick={() =>
                    setSelected({
                      title: `模型调用 #${index + 1} · ${purposeLabels[record.purpose] ?? '模型推理'}`,
                      model: record,
                    })
                  }
                >
                  查看请求 / 响应
                </Button>
              </li>
            ))}
          </ol>
        ) : (
          <p className="mb-0 text-xs text-muted">没有可查看的模型调用。</p>
        )}
      </section>
      <section
        id="diag-artifacts"
        tabIndex={-1}
        className="min-w-0"
        aria-labelledby="diag-artifacts-heading"
      >
        <h3 id="diag-artifacts-heading" className="mt-0 mb-3 text-base font-semibold">
          内部运行资料（{data.artifacts.length} 项）
        </h3>
        {data.artifacts.length ? (
          <ul
            aria-label="运行资料列表"
            className="scrollbar-subtle m-0 max-h-[240px] list-none divide-y divide-line overflow-y-auto overscroll-contain p-0 pr-1"
          >
            {data.artifacts.map((artifact) => (
              <li
                key={artifact.id}
                className="flex min-w-0 flex-wrap items-center justify-between gap-2 py-2 text-xs"
              >
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className="rounded bg-sidebar px-2 py-0.5 font-mono text-control [overflow-wrap:anywhere]">
                    {displayKind(artifact.kind, '运行产物')}
                  </span>
                  {artifact.kind !== 'browser_screenshot' && (
                    <span className="text-muted">{artifact.length ?? '未知'} 字符</span>
                  )}
                </div>
                {artifact.available === false ? (
                  <span className="text-muted">正文已过期</span>
                ) : artifact.kind === 'browser_screenshot' ? (
                  <BrowserScreenshotButton runId={run.id} artifactId={artifact.id} />
                ) : (
                  <Link
                    className="button button-secondary button-compact"
                    to={`/runs/${run.id}/artifacts/${artifact.id}`}
                  >
                    查看原文 →
                  </Link>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className="mb-0 text-xs text-muted">没有可查看的内部资料。</p>
        )}
      </section>
      <div className="grid gap-3 md:grid-cols-2">
        <section className="min-w-0">
          <h2 className="mt-0 mb-3 text-sm font-semibold">运行标识与检查点</h2>
          <dl className="m-0 grid grid-cols-[5rem_minmax(0,1fr)] gap-x-2 gap-y-2 text-xs [&_dt]:text-muted [&_dd]:m-0 [&_dd]:font-mono [&_dd]:[overflow-wrap:anywhere]">
            <dt>运行 ID</dt>
            <dd>{run.id}</dd>
            <dt>根任务 ID</dt>
            <dd>{run.root_id}</dd>
            <dt>检查点</dt>
            <dd>{run.checkpoint_id}</dd>
            <dt>调度代次</dt>
            <dd>{run.generation}</dd>
          </dl>
        </section>
        <RuntimeResources resources={data.resources} continuation={data.continuation} />
      </div>
      {selected && (
        <Dialog
          title={selected.title}
          onClose={() => setSelected(undefined)}
          footer={
            <Button
              type="button"
              variant="secondary"
              compact
              onClick={() => setSelected(undefined)}
            >
              关闭
            </Button>
          }
        >
          <ErrorBox message={selected.model.error ?? undefined} />
          <h3 className="mt-0 text-sm font-semibold">实际输入</h3>
          <pre className={modalPre}>{JSON.stringify(selected.model.request, null, 2)}</pre>
          <h3 className="mt-4 text-sm font-semibold">实际输出</h3>
          <pre className={modalPre}>{JSON.stringify(selected.model.response, null, 2)}</pre>
        </Dialog>
      )}
    </section>
  );
}
