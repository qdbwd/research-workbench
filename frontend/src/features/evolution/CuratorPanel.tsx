import { useEffect, useRef, useState } from 'react';
import { messageOf, send, useResource } from '../../shared/api/api';
import { Button } from '../../shared/ui/Button';
import { Empty, ErrorBox, Loading } from '../../shared/ui/components';
import { LearningJourneyList, reasonLabels, type Job } from './LearningJourneyList';

type Candidate = {
  target_id: string;
  target_kind: 'skill' | 'memory';
  action: string;
  label: string;
  reason_code: string;
  similarity?: number;
  readonly?: boolean;
  telemetry?: {
    load_count: number;
    success_run_count: number;
    failed_run_count: number;
    correction_count: number;
    last_used_at: string | null;
  };
};

/** 跨会话周期整理（Curator）面板：预览候选并触发整理扫描，生成的建议需人工审阅。 */
export function CuratorPanel({ version, refresh }: { version: string; refresh: () => void }) {
  const candidates = useResource<{
    items: Candidate[];
    due: boolean;
    curator_last_run_at: string | null;
  }>('/api/evolution/curator/preview', version);
  const [model, setModel] = useState(false);
  const [jobId, setJobId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [jobTick, setJobTick] = useState(0);
  const jobs = useResource<Job[]>(
    jobId ? '/api/evolution/jobs?limit=20' : null,
    `${version}:${jobTick}`,
  );
  const job = jobs.data?.find((entry) => entry.id === jobId);
  const active = Boolean(jobId && (!job || job.status === 'pending' || job.status === 'running'));
  const key = useRef<{ model: boolean; id: string } | null>(null);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setJobTick((value) => value + 1), 1800);
    return () => clearInterval(timer);
  }, [active]);

  async function scan() {
    setBusy(true);
    setError('');
    if (key.current?.model !== model) key.current = { model, id: crypto.randomUUID() };
    try {
      const result = await send<Job>('/api/evolution/curator', {
        request_key: key.current.id,
        use_model_merge: model,
      });
      key.current = null;
      setJobId(result.id);
      refresh();
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="grid min-w-0 gap-4">
      <section className="rounded-xl border border-line bg-white p-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 flex-1 space-y-2">
            <h2 className="m-0 text-base font-semibold">跨会话周期整理（Curator）</h2>
            <p className="m-0 text-sm text-control">
              统一扫描长期记忆（相似度去重、长期未引用复核）与受管技能（失败率偏高、方法重叠、长期未用归档建议）。
              整理保护 Pin、Lock 与有效任务引用，合并和归档建议须经人工确认。
            </p>
            {candidates.data?.due && (
              <p className="m-0 text-xs font-medium text-brand">已到建议整理周期。</p>
            )}
            <label className="check mb-0 flex-row items-center gap-2 text-sm font-normal">
              <input
                type="checkbox"
                checked={model}
                disabled={busy || active}
                onChange={(e) => setModel(e.target.checked)}
              />
              启用模型生成语义合并草稿（默认关闭，离线确定性规则扫描零模型消耗）
            </label>
          </div>
          <Button type="button" disabled={busy || active} onClick={() => void scan()}>
            运行整理扫描
          </Button>
        </div>
        {active && (
          <p role="status" className="mt-3 mb-0 text-sm text-control">
            整理任务已入队，正在等待结果。
          </p>
        )}
        {job?.status === 'completed' && (
          <p role="status" className="mt-3 mb-0 text-sm text-brand">
            整理完成，请在下方审阅生成的建议。
          </p>
        )}
        <ErrorBox message={error || candidates.error || jobs.error || job?.error_message || ''} />
      </section>
      <section aria-label="整理候选预览" className="rounded-xl border border-line bg-white p-5">
        <h3 className="mt-0 mb-3 text-sm font-semibold">整理候选预览</h3>
        {candidates.loading && !candidates.data && <Loading />}
        {candidates.data?.items?.length === 0 && <Empty title="暂无符合规则的候选" />}
        <div className="grid gap-2.5">
          {candidates.data?.items?.map((item) => (
            <article
              key={item.target_kind + item.action + item.target_id}
              className="min-w-0 rounded-lg border border-line bg-canvas p-3 text-sm [overflow-wrap:anywhere]"
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="rounded bg-white px-1.5 py-0.5 text-xs text-control border border-line">
                  {item.target_kind === 'skill' ? '技能' : '记忆'}
                </span>
                <strong>{item.label}</strong>
              </div>
              <p className="my-1 text-xs text-control">
                {reasonLabels[item.reason_code] ?? item.reason_code}
                {item.readonly ? ' · 只读提示' : ''}
                {typeof item.similarity === 'number'
                  ? ` · 相似度 ${Math.round(item.similarity * 100)}%`
                  : ''}
              </p>
              {item.telemetry && (
                <p className="my-1 text-xs text-muted">
                  读取 {item.telemetry.load_count} 次 · 成功 {item.telemetry.success_run_count} · 失败{' '}
                  {item.telemetry.failed_run_count} · 纠偏 {item.telemetry.correction_count} ·{' '}
                  {item.telemetry.last_used_at
                    ? new Date(item.telemetry.last_used_at).toLocaleDateString('zh-CN')
                    : '尚无最近使用'}
                </p>
              )}
            </article>
          ))}
        </div>
      </section>
      <LearningJourneyList
        key={jobId || 'curator'}
        version={`${version}:${jobTick}`}
        refreshed={refresh}
        jobId={jobId || undefined}
        showJobs={false}
        pendingOnly
      />
    </div>
  );
}
