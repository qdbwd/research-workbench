import { displayKind } from '../../shared/utils/labels';
import { formatDateTime, formatTime } from '../../shared/utils/datetime';
import { useId, useState } from 'react';
import { Link } from 'react-router-dom';
import { useResource } from '../../shared/api/api';
import type { ModelRecord, Run, RunEvent } from '../../shared/types/types';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { Collapse, useFeatureGuide } from '../../shared/ui/FeatureGuide';
import { StatusPill } from '../../shared/ui/StatusPill';
import { ErrorBox, Loading } from '../../shared/ui/components';
import { BrowserScreenshotButton } from './BrowserScreenshotButton';
import { RuntimeResources, type RuntimeManifest, type Continuation } from './RuntimeResources';
import { formatDuration } from './runPresentation';
import { diagnosticEventLabel } from './diagnosticEvents';

type Records = {
  models: ModelRecord[];
  events: RunEvent[];
  event_page: { after: number; next_after: number | null; total: number };
  artifacts: { id: string; kind: string; length: number | null; available?: boolean }[];
  resources?: RuntimeManifest | null;
  continuation?: Continuation | null;
};

const categories = { all: '全部', tools: '工具', models: '模型', state: '状态与错误' };
type Category = keyof typeof categories;
const categoryOf = (kind: string): Exclude<Category, 'all'> =>
  /^(tool_|browser_)/.test(kind) ? 'tools' : /^(model_|reasoning_)/.test(kind) ? 'models' : 'state';
const isDelta = (event: RunEvent) => ['model_delta', 'reasoning_delta'].includes(event.kind);
const modelStatuses: Record<string, string> = {
  succeeded: '成功', failed: '失败', reserved: '已预占', running: '进行中', unknown: '结果待核对',
};

function eventSummary(event: RunEvent) {
  const { data } = event;
  // 搜索轻量可读字段，完整内容由 JSON 弹窗按需展开。
  return ['summary', 'name', 'purpose', 'status', 'reason', 'message', 'error', 'action', 'source_id', 'text']
    .map((key) => data[key])
    .filter((value): value is string => typeof value === 'string' && Boolean(value.trim()))
    .map((value) => value.slice(0, 240).replace(/\s+/g, ' ').trim())
    .join(' · ');
}

type Selection = { title: string; event: RunEvent } | { title: string; model: ModelRecord };
const modalPre = 'scrollbar-subtle m-0 max-h-72 overflow-auto rounded-xl border border-line bg-canvas p-3.5 font-mono text-xs leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]';
const diagnosticCard = 'min-w-0 scroll-mt-4 rounded-2xl border border-line bg-white p-5 max-md:p-4';
const purposeLabels: Record<string, string> = {
  agent_step:'助手推理', conversation:'对话生成', main:'主助手推理', tool_selection:'工具选择', planning:'任务规划', summarization:'摘要生成', verifier:'独立验收', evaluation:'评估',
  skill_evolution_review: '技能复盘审阅',
  memory_evolution_review: '记忆复盘审阅',
  skill_review: '技能复盘审阅',
  memory_review: '记忆复盘审阅',
};

function DiagnosticKpis({ data, loading }: { data: Records | null; loading: boolean }) {
  const models = data?.models ?? [];
  const tokens = models.flatMap((record) => record.usage?.total_tokens ?? []);
  const first = models.flatMap((record) => record.first_token_ms ?? []);
  const durations = models.flatMap((record) => record.duration_ms ?? []);
  const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
  const entries: [label: string, value: string | null, note: string, target: string][] = [
    ['模型调用', data && `${models.length} 次`, tokens.length > 0 ? `累计 ${sum(tokens).toLocaleString()} tokens` : '', 'diag-models'],
    ['平均首字 / 总耗时', data && `${first.length ? formatDuration(sum(first) / first.length) : '—'} / ${durations.length ? formatDuration(sum(durations)) : '—'}`, '', 'diag-models'],
    ['状态流转事件', data && `${data.event_page.total} 条`, '', 'diag-events'],
    ['内部运行资料', data && `${data.artifacts.length} 项`, '', 'diag-artifacts'],
  ];
  return <nav aria-label="诊断区块" className="grid gap-3 md:grid-cols-2 lg:grid-cols-4">
    {entries.map(([label, value, note, target]) => <a key={label} href={`#${target}`}
      onClick={(event) => {
        // SPA 内页锚点留在本页，顺带把键盘焦点移到可定位的分区。
        event.preventDefault();
        const section = document.getElementById(target);
        section?.focus({ preventScroll: true });
        section?.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
      }}
      className="block min-w-0 rounded-2xl border border-line bg-white p-4 text-xs text-muted hover:border-brand hover:no-underline focus-visible:outline-brand">
      <span>{label}</span>
      <strong className="mt-1 block text-[20px] font-semibold text-ink [overflow-wrap:anywhere]">{value ?? (loading ? '加载中…' : '—')}</strong>
      {note && <span className="mt-1 block">{note}</span>}
    </a>)}
  </nav>;
}

/** 仅在诊断路由内挂载；离页/切换任务即取消未完成请求并释放大记录。 */
export function RunDiagnostics({ run, refreshKey }: { run: Run; refreshKey: string }) {
  const [after, setAfter] = useState(0);
  const [retry, setRetry] = useState(0);
  const [category, setCategory] = useState<Category>('all');
  const [hideDelta, setHideDelta] = useState(true);
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<Selection>();
  const [eventVisibility, setEventVisibility] = useState<boolean>();
  const eventsId = useId();
  const [boundaries, setBoundaries] = useState<Record<number, { raw: string; withoutDelta?: string }>>({});
  const guide = useFeatureGuide('诊断说明', {
    purpose: '查看本次运行发给模型的实际提示词、返回内容、Token 消耗与底层事件时间线。',
    steps: [
      '排查回答异常优先看「模型调用」；排查排队卡顿或工具耗时可展开「底层事件流」核对时间间隔。',
    ],
    note: '诊断记录只读，重型载荷按保留期限自动清理。',
  });
  const records = useResource<Records>(
    run.details_available === false ? null : `/api/runs/${run.id}/records?after=${after}`,
    `${refreshKey}:${retry}`,
  );
  const data = records.data;
  if (run.details_available === false) return <p role="status">诊断详情已过期或正在清理。</p>;
  const query = search.trim().toLowerCase();
  const events = data?.events ?? [];
  const eventsOpen = eventVisibility ?? (run.status !== 'completed');
  const nonDeltaEvents = events.filter(event => !isDelta(event));
  const timeline = hideDelta ? nonDeltaEvents : events;
  const priorPage = boundaries[after];
  const entries = timeline.map((event, index) => {
    const previous = timeline[index - 1]?.created_at
      ?? (after ? (hideDelta ? priorPage?.withoutDelta : priorPage?.raw) : event.created_at);
    const seconds = previous ? (Date.parse(event.created_at) - Date.parse(previous)) / 1000 : NaN;
    return { event, summary: eventSummary(event), type: categoryOf(event.kind),
      label: diagnosticEventLabel(event.kind, event.data.status ?? run.status),
      duration: Number.isFinite(seconds) ? `+${Math.max(0, seconds).toFixed(1)}s` : '—' };
  });
  const filtered = entries.filter(({ event, summary, type, label }) => (category === 'all' || category === type)
      && (!query || `${event.kind} ${label} ${summary}`.toLowerCase().includes(query)));
  return (
    <section id="run-diagnostics" className="mt-5 grid min-w-0 gap-4" aria-label="任务诊断">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="flex flex-wrap items-center gap-2"><h2 className="m-0 text-lg font-semibold">诊断记录</h2>{guide.trigger}</div>
          {run.details_expires_at && <p className="mt-1 mb-0 text-xs text-muted">
            详情保留至：{formatDateTime(run.details_expires_at)}
          </p>}
        </div>
        <a className="button button-secondary button-compact" href={`/api/runs/${run.id}/export`}>
          导出诊断记录
        </a>
      </div>
      {guide.panel}
      <ErrorBox message={records.error} />
      {records.error && (
        <Button className="secondary button-secondary justify-self-start" onClick={() => setRetry((n) => n + 1)}>
          重试加载诊断
        </Button>
      )}
      {records.loading && !data && <Loading />}
      <DiagnosticKpis data={data} loading={records.loading} />
      <section id="diag-models" tabIndex={-1} className={diagnosticCard} aria-labelledby="diag-models-heading">
        <h3 id="diag-models-heading" className="mt-0 mb-3 text-base font-semibold">
          模型调用{' '}
          {records.loading ? data ? '更新中…' : '加载中…' : data ? `${data.models.length} 次` : '记录暂不可用'}
        </h3>
        {data?.models.length ? <ol aria-label="模型调用记录"
          className="scrollbar-subtle m-0 grid max-h-[300px] list-none gap-2 overflow-y-auto overscroll-contain p-0">
          {data.models.map((record, index) => (
            <li key={record.id} className="flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-canvas px-4 py-3 text-[13px]">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="font-mono text-muted">#{index + 1}</span>
                <strong className="[overflow-wrap:anywhere]">{purposeLabels[record.purpose] ?? '模型推理'}</strong>

                <StatusPill tone={record.status === 'succeeded' ? 'success' : record.status === 'failed' ? 'danger' : 'neutral'}>
                  {modelStatuses[record.status] ?? record.status}
                </StatusPill>
                <span className="text-muted">{record.usage?.total_tokens ?? '未知'} tokens</span>
                <span className="text-muted">耗时 {record.duration_ms == null ? '未知' : formatDuration(record.duration_ms)}</span>
                <span className="text-muted">首响应 {record.first_token_ms == null ? '未观测到' : formatDuration(record.first_token_ms)}</span>
              </div>
              <Button variant="secondary" compact aria-label={`查看第 ${index + 1} 次模型请求 / 响应`}
                onClick={() => setSelected({ title: `模型调用 #${index + 1} · ${purposeLabels[record.purpose] ?? '模型推理'}`, model: record })}>
                查看请求 / 响应
              </Button>
            </li>
          ))}
        </ol> : data && <p className="mb-0 text-xs text-muted">没有可查看的模型调用。</p>}
      </section>
      <section id="diag-events" tabIndex={-1} className="min-w-0 scroll-mt-4 overflow-hidden rounded-2xl border border-line bg-white"
        aria-labelledby="diag-events-heading">
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-line bg-canvas px-5 py-3.5">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h3 id="diag-events-heading" className="m-0 text-sm font-semibold">底层事件流（排障用）</h3>
              {data && <span className="rounded-full border border-line bg-white px-2 py-0.5 text-[11px] text-muted">
                共 {data.event_page.total} 条{run.status === 'completed' && ' · 正常结束'}
              </span>}
            </div>
            <p className="m-0 mt-0.5 text-xs text-muted">用于定位任务排队阻塞、工具超时或异常中断的时间节点</p>
          </div>
          <Button type="button" compact variant="secondary" aria-expanded={eventsOpen} aria-controls={eventsId}
            onClick={() => setEventVisibility(!eventsOpen)}>
            {eventsOpen ? '收起事件流' : '展开事件流' + (data ? '（' + data.event_page.total + ' 条）' : '')}
          </Button>
        </header>
        <Collapse open={eventsOpen} id={eventsId}>
          {data ? <div className="space-y-3 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-canvas p-2">
              <div role="group" aria-label="事件分类" className="flex flex-wrap gap-1.5">
                {(Object.keys(categories) as Category[]).map(item => <Button key={item} type="button" compact
                  aria-pressed={category === item} variant="secondary" data-segment=""
                  onClick={() => setCategory(item)}>{categories[item]} ({entries.filter(entry =>
                    (item === 'all' || entry.type === item) && (!hideDelta || !isDelta(entry.event))).length})</Button>)}
              </div>
              <input type="search" aria-label="搜索当前页事件" value={search} placeholder="搜索当前页事件…"
                className="m-0 min-w-0 flex-1 rounded-lg border border-line bg-white px-2.5 py-1 text-xs md:max-w-48"
                onChange={event => setSearch(event.target.value)} />
            </div>
            {filtered.length > 0 ? <ol key={after} aria-label="事件记录" tabIndex={0}
              className="scrollbar-subtle m-0 max-h-[260px] list-none divide-y divide-line overflow-y-auto overscroll-contain rounded-xl border border-line p-0">
              {filtered.map(({ event, summary, label, duration }) => <li key={event.sequence}
                className="flex min-w-0 flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-[12.5px]">
                <div className="flex min-w-0 flex-1 basis-56 flex-wrap items-center gap-2.5">
                  <span className="font-mono text-muted">#{event.sequence}</span>
                  <span title={event.kind}>
                    <StatusPill square tone={/错误|失败|中断/.test(label) ? 'danger' : event.kind === 'queued' ? 'neutral' : 'success'}>{label}</StatusPill>
                  </span>
                  {summary && <span title={summary} className="min-w-0 flex-1 truncate text-control">{summary}</span>}
                </div>
                <div className="flex flex-wrap items-center gap-3">
                  <time className="tabular-nums font-mono text-[11px] text-muted" dateTime={event.created_at}>
                    {duration} · {formatTime(event.created_at)}
                  </time>
                  <Button type="button" compact variant="secondary" aria-label={'查看事件 #' + event.sequence + ' 载荷'}
                    onClick={() => setSelected({ title: '事件 #' + event.sequence + ' 原始载荷', event })}>查看载荷</Button>
                </div>
              </li>)}
            </ol> : <p className="m-0 text-xs text-muted">
              {events.length === 0 ? '此页暂无事件。' : hideDelta && events.every(isDelta) ? <>
                此页只有流式碎片。 <Button type="button" variant="secondary" compact onClick={() => setHideDelta(false)}>显示流式碎片</Button>
              </> : '此页没有匹配的事件。'}
            </p>}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="m-0 inline-flex flex-row items-center gap-1.5 text-xs text-control">
                <input type="checkbox" className="m-0 size-4 accent-brand" checked={hideDelta}
                  onChange={event => setHideDelta(event.target.checked)} /> 隐藏流式碎片（delta）
              </label>
              <span className="text-xs text-muted">事件 {events[0]?.sequence ?? 0}–{events.at(-1)?.sequence ?? 0} / {data.event_page.total}</span>
              <div className="flex gap-1.5">
                <Button variant="secondary" compact disabled={records.loading || after === 0}
                  onClick={() => setAfter(Math.max(0, after - 200))}>上一页事件</Button>
                <Button variant="secondary" compact disabled={records.loading || data.event_page.next_after == null}
                  onClick={() => {
                    const next = data.event_page.next_after;
                    const last = events.at(-1);
                    if (next == null || !last) return;
                    setBoundaries(current => ({ ...current, [next]: {
                      raw: last.created_at,
                      withoutDelta: nonDeltaEvents.at(-1)?.created_at ?? current[after]?.withoutDelta,
                    } }));
                    setAfter(next);
                  }}>下一页事件</Button>
              </div>
            </div>
          </div> : <p className="m-0 p-4 text-xs text-muted">{records.error ? '事件记录暂不可用。' : '正在加载事件记录…'}</p>}
        </Collapse>
      </section>
      <section id="diag-artifacts" tabIndex={-1} className={diagnosticCard} aria-labelledby="diag-artifacts-heading">
        <h3 id="diag-artifacts-heading" className="mt-0 mb-3 text-base font-semibold">内部运行资料</h3>
        {data?.artifacts.length ? <ul aria-label="运行资料列表"
          className="scrollbar-subtle m-0 max-h-[240px] list-none divide-y divide-line overflow-y-auto overscroll-contain p-0 pr-1">
          {data.artifacts.map((artifact) => <li key={artifact.id}
            className="flex min-w-0 flex-wrap items-center justify-between gap-2 py-2 text-xs">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="rounded bg-sidebar px-2 py-0.5 font-mono text-control [overflow-wrap:anywhere]">{displayKind(artifact.kind,'运行产物')}</span>
              {artifact.kind !== 'browser_screenshot' && <span className="text-muted">{artifact.length ?? '未知'} 字符</span>}
            </div>
            {artifact.available === false ? <span className="text-muted">正文已过期</span>
              : artifact.kind === 'browser_screenshot' ? <BrowserScreenshotButton runId={run.id} artifactId={artifact.id} />
                : <Link className="button button-secondary button-compact" to={`/runs/${run.id}/artifacts/${artifact.id}`}>查看原文 →</Link>}
          </li>)}
        </ul> : data && <p className="mb-0 text-xs text-muted">没有可查看的内部资料。</p>}
      </section>
      <div className="grid gap-3 md:grid-cols-2">
        <section className="min-w-0 rounded-xl border border-line bg-white p-4">
          <h2 className="mt-0 mb-3 text-sm font-semibold">运行标识与检查点</h2>
          <dl className="m-0 grid grid-cols-[5rem_minmax(0,1fr)] gap-x-2 gap-y-2 text-xs [&_dt]:text-muted [&_dd]:m-0 [&_dd]:font-mono [&_dd]:[overflow-wrap:anywhere]">
            <dt>运行 ID</dt><dd>{run.id}</dd>
            <dt>根任务 ID</dt><dd>{run.root_id}</dd>
            <dt>检查点</dt><dd>{run.checkpoint_id}</dd>
            <dt>调度代次</dt><dd>{run.generation}</dd>
          </dl>
        </section>
        <RuntimeResources resources={data?.resources} continuation={data?.continuation}
          unavailable={data ? undefined : records.error ? '运行依据暂不可用。' : '正在加载运行依据…'} />
      </div>
      {selected && <Dialog title={selected.title} size={'event' in selected ? 'narrow' : undefined}
        neutralBackdrop={'event' in selected} onClose={() => setSelected(undefined)}
        footer={<Button type="button" variant="secondary" compact onClick={() => setSelected(undefined)}>关闭</Button>}>
        {'event' in selected ? <pre className={modalPre}>{JSON.stringify(selected.event, null, 2)}</pre> : <>
          <ErrorBox message={selected.model.error ?? undefined} />
          <h3 className="mt-0 text-sm font-semibold">实际输入</h3>
          <pre className={modalPre}>{JSON.stringify(selected.model.request, null, 2)}</pre>
          <h3 className="mt-4 text-sm font-semibold">实际输出</h3>
          <pre className={modalPre}>{JSON.stringify(selected.model.response, null, 2)}</pre>
        </>}
      </Dialog>}
    </section>
  );
}
