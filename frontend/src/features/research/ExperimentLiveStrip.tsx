import { useCallback, useEffect, useState } from 'react';
import { useResource } from '../../shared/api/api';
import { Button } from '../../shared/ui/Button';
import { StatusPill } from '../../shared/ui/StatusPill';
import { companionTab, type PreviewTabSpec } from '../chat/preview/spec';
import { researchApi, researchPath, type ResearchTask } from './api';
import {
  runPath,
  useExperimentUpdates,
  type Attempt,
  type Attempts,
  type RunDetail,
} from './experimentApi';
import { ExperimentDialog } from './ExperimentDialog';
import { PromoteDialog } from './ExperimentExport';
import { bytes } from '../sources/assets';
import { CatalogContext, failures, stages, profileName, type Catalog } from './runtimeContract';
type Kind = 'awaiting' | 'queue' | 'running' | 'failed' | 'export';
const priority: Record<Kind, number> = { awaiting: 0, running: 1, queue: 2, failed: 3, export: 4 };
export function liveKind(r: Attempt): Kind | null {
  if (r.legacy || !r.series_id) return null;
  if (r.status === 'awaiting_approval') return 'awaiting';
  if (r.export_summary?.can_promote) return 'export';
  if (
    r.execution_stage === 'queued' ||
    (r.queue_position != null && ['approved', 'dispatched'].includes(r.status))
  )
    return 'queue';
  if (['running', 'dispatched', 'approved', 'cancel_requested'].includes(r.status))
    return 'running';
  if (r.failure_category && r.failure_category !== 'cancelled') return 'failed';
  return null;
}
export function ExperimentLiveStrip({
  task,
  branch,
  revision,
  readonly,
  openCompanion,
}: {
  task: ResearchTask;
  branch: string;
  revision: string;
  readonly: boolean;
  openCompanion: (spec: PreviewTabSpec) => void;
}) {
  const [tick, bump] = useState(0),
    [dialog, show] = useState<{ id: string; action: 'approve' | 'cancel' | 'export' }>();
  const scope = task.id + ':' + branch;
  const [expandedFor, setExpandedFor] = useState<string | null>(null);
  const expanded = expandedFor === scope;
  const refresh = useCallback(() => bump((v) => v + 1), []);
  useExperimentUpdates(task.id, branch, refresh);
  const data = useResource<Attempts>(
    researchApi(task.id) + '/experiments?' + new URLSearchParams({ branch_id: branch }),
    revision + ':' + tick,
  );
  const detail = useResource<RunDetail>(
    dialog && dialog.action !== 'export' ? runPath(task.id, dialog.id) : null,
    revision + ':' + tick,
  );
  const catalog = useResource<Catalog>(
    data.data?.items?.some((x) => liveKind(x)) ? '/api/research/runtime-profiles' : null,
    revision,
  );
  const items = (data.data?.items ?? []).filter((r) => r.branch_id === branch);
  const rows = items
    .map((r) => ({ r, k: liveKind(r) }))
    .filter((x): x is { r: Attempt; k: Kind } => x.k !== null)
    .sort((a, b) => priority[a.k] - priority[b.k] || Date.parse(b.r.created_at) - Date.parse(a.r.created_at));
  // 每类仅保留最新一轮；操作始终绑定当前会话的分支和轮次。
  const seen = new Set<Kind>();
  const compact = rows.filter(({ k }) => {
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const selected = dialog && items.find((x) => x.id === dialog.id);
  const blocked = readonly || task.viewed_branch_archived ? '当前分支为只读' : '';
  const active = rows.some((x) => x.k === 'queue' || x.k === 'running');
  useEffect(() => {
    if (!active) return;
    const i = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') refresh();
    }, 4000);
    return () => clearInterval(i);
  }, [active, refresh]);
  if (!compact.length) return null;
  function open(r: Attempt) {
    const q = new URLSearchParams({
      tab: 'experiments',
      branch,
      series: r.series_id!,
      attempt: r.id,
      ...(liveKind(r) === 'running' && { view: 'logs' }),
    });
    openCompanion(
      companionTab(
        'research',
        researchPath(task.id) + '?' + q,
        '研发工作台 · ' + task.title,
        '独立实验 · 第 ' + r.iteration_no + ' 轮',
      ),
    );
  }
  return (
    <section aria-label="实验实况" className="grid min-w-0 gap-1.5">
      {(expanded ? compact : compact.slice(0, 1)).map(({ r, k }) => {
        const label =
          k === 'awaiting'
            ? '等待审批'
            : k === 'export'
              ? '新产出可保存'
              : k === 'failed'
                ? (failures[r.failure_category!] ?? '运行异常')
                : k === 'queue'
                  ? (r.queue_pool === 'gpu' ? '显卡排队' : '计算资源排队') +
                    (r.queue_position != null ? '第 ' + r.queue_position + ' 位' : '')
                  : r.execution_stage
                    ? stages[r.execution_stage]
                    : '正在执行';
        const openLabel =
          k === 'awaiting'
            ? '查看详情'
            : k === 'queue'
              ? '查看队列'
              : k === 'failed'
                ? '查看归因'
                : k === 'export'
                  ? '查看榜单'
                  : '查看日志';
        return (
          <article
            key={r.id}
            aria-label={label}
            className="grid min-w-0 gap-1 rounded-xl border border-line bg-canvas px-3 py-2 text-xs"
          >
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <StatusPill
                tone={
                  k === 'failed'
                    ? 'danger'
                    : k === 'awaiting' || k === 'queue'
                      ? 'warning'
                      : 'neutral'
                }
              >
                {label}
              </StatusPill>
              <strong className="min-w-0 [overflow-wrap:anywhere]">
                第 {r.iteration_no} 轮 · {r.hypothesis_delta || r.question}
              </strong>
            </div>
            <span className="min-w-0 text-muted [overflow-wrap:anywhere]">
              {profileName(catalog.data, r.runtime_profile)} ·{' '}
              {k === 'awaiting'
                ? '审批前不会执行，可先审阅 ' + (1 + (r.helper_files?.length ?? 0)) + ' 个代码文件'
                : k === 'queue'
                  ? '等待前一轮释放计算资源'
                  : k === 'export'
                    ? '暂存最长 72 小时 · ' + bytes(r.export_summary?.bytes)
                    : k === 'failed'
                      ? r.failure_hint || '运行已结束，可查看原因'
                      : '输入框保持可用，可随时讨论'}
            </span>
            <div className="flex flex-wrap gap-2">
              {k === 'awaiting' && (
                <Button
                  compact
                  disabled={!!blocked}
                  onClick={() => show({ id: r.id, action: 'approve' })}
                >
                  审阅并决策
                </Button>
              )}
              {k === 'export' && (
                <Button
                  compact
                  disabled={!!blocked}
                  onClick={() => show({ id: r.id, action: 'export' })}
                >
                  保存为数据与模型
                </Button>
              )}
              <Button compact variant="secondary" onClick={() => open(r)}>
                {openLabel}
              </Button>
              {(k === 'running' || k === 'queue') && (
                <Button
                  compact
                  variant="danger"
                  disabled={!!blocked || r.status === 'cancel_requested'}
                  onClick={() => show({ id: r.id, action: 'cancel' })}
                >
                  {k === 'queue' ? '取消排队' : '取消运行'}
                </Button>
              )}
            </div>
          </article>
        );
      })}
      {compact.length > 1 && (
        <Button type="button" compact variant="secondary" className="justify-self-start"
          aria-expanded={expanded} onClick={() => setExpandedFor(expanded ? null : scope)}>
          还有 {compact.length - 1} 项实验实况 · {expanded ? '收起' : '展开全部'}
        </Button>
      )}
      {dialog &&
        selected &&
        (dialog.action === 'export' ? (
          <PromoteDialog
            taskId={task.id}
            run={selected}
            refresh={refresh}
            disabled={blocked}
            onClose={() => show(undefined)}
          />
        ) : detail.data && detail.data.branch_id === branch && detail.data.id === dialog.id ? (
          <CatalogContext.Provider value={catalog.data}>
            <ExperimentDialog
              task={task}
              run={detail.data}
              action={dialog.action}
              disabled={
                blocked ||
                (dialog.action === 'approve'
                  ? task.status !== 'open'
                    ? '当前任务未开放'
                    : !data.data?.enabled
                      ? '当前部署未启用独立实验沙箱'
                      : ''
                  : '')
              }
              rejectDisabled={blocked}
              onConflict={refresh}
              onClose={() => show(undefined)}
              onSuccess={() => {
                show(undefined);
                refresh();
              }}
            />
          </CatalogContext.Provider>
        ) : detail.error ? (
          <span role="alert" className="min-w-0 [overflow-wrap:anywhere]">
            {detail.error}{' '}
            <Button variant="secondary" compact onClick={refresh}>
              重试
            </Button>{' '}
            <Button variant="secondary" compact onClick={() => show(undefined)}>
              关闭
            </Button>
          </span>
        ) : (
          <span role="status">正在读取本轮详情…</span>
        ))}
    </section>
  );
}
