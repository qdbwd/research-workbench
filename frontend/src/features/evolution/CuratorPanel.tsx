import { HistoryCleanupDialog } from '../../shared/ui/HistoryCleanupDialog';
import { Play } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { messageOf, send, useResource } from '../../shared/api/api';
import { Button } from '../../shared/ui/Button';
import { ScrollPanel } from '../../shared/ui/ScrollPanel';
import { StatusPill } from '../../shared/ui/StatusPill';
import { Switch } from '../../shared/ui/Switch';
import { ErrorBox, Loading } from '../../shared/ui/components';
import {
  ChangeCard, ChangeStateSelect, TimelineEmpty, hasChangeState, reasonLabels,
  type ChangeFilter, type Job, type useEvolutionChanges,
} from './LearningJourneyList';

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

/** 查询跨次扫描的建议，只用最近发起的任务追踪扫描进度。 */
export function CuratorPanel({ version, refresh, records }: {
  version: string;
  refresh: () => void;
  records: ReturnType<typeof useEvolutionChanges>;
}) {
  const candidates = useResource<{
    items: Candidate[];
    due: boolean;
    curator_last_run_at: string | null;
  }>('/api/evolution/curator/preview', version);
  const [cleanup, setCleanup] = useState(false);
  const [model, setModel] = useState(false);
  const [submitted, setSubmitted] = useState<Job>();
  const [trackedId,setTrackedId] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [jobTick, setJobTick] = useState(0);
  const [filter, setFilter] = useState<ChangeFilter>('pending_review');
  const jobs = useResource<Job[]>('/api/evolution/jobs?job_type=curator&limit=5', version + ':' + jobTick);
  const inFlight = jobs.data?.find(entry => entry.status === 'pending' || entry.status === 'running');
  const tracked = jobs.data?.find(entry => entry.id === (submitted?.id ?? trackedId));
  const job = tracked ?? inFlight ?? submitted;
  const active = job?.status === 'pending' || job?.status === 'running';
  const key = useRef<{ model: boolean; id: string } | null>(null);
  const lastSettled = useRef<string | undefined>(undefined);
  const refreshRef = useRef(refresh);
  useEffect(() => { refreshRef.current = refresh; }, [refresh]);
  useEffect(()=>{
    if(!inFlight || inFlight.id===trackedId || (tracked && (tracked.status==='pending' || tracked.status==='running'))) return;
    if(submitted && submitted.id!==inFlight.id && (submitted.status==='pending' || submitted.status==='running') && !tracked) return;
    setTrackedId(inFlight.id);
    if(submitted?.id!==inFlight.id)setSubmitted(undefined);
  },[inFlight,trackedId,tracked,submitted]);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setJobTick(value => value + 1), 1800);
    return () => clearInterval(timer);
  }, [active]);
  useEffect(() => {
    if (!job || active || lastSettled.current === job.id) return;
    lastSettled.current = job.id;
    refreshRef.current();
  }, [active, job]);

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
      setSubmitted(result);
      setTrackedId(result.id);
      setJobTick(value => value + 1);
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy(false);
    }
  }

  const visible = records.items.filter(item => hasChangeState(item, filter));
  const candidateItems = candidates.data?.items ?? [];
  const lastRun = candidates.data?.curator_last_run_at;
  return <section aria-label="周期整理" className="grid min-w-0 gap-4">
    <section className="min-w-0 rounded-xl border border-line bg-white px-[18px] py-4">
      <div className="flex flex-wrap items-start justify-between gap-3.5">
        <div className="grid min-w-0 flex-[1_1_360px] gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="m-0 text-base font-semibold">跨会话周期整理（Curator）</h2>
            {candidates.data?.due && <StatusPill tone="success">已到建议整理周期</StatusPill>}
            {candidates.data && <span className="text-xs text-muted">
              {lastRun ? '最近整理：' + new Date(lastRun).toLocaleString('zh-CN') : '尚无周期整理记录'}
            </span>}
          </div>
          <p className="m-0 text-[13px] text-control">
            统一扫描长期记忆（相似度去重、长期未引用复核）与受管技能（失败率偏高、方法重叠、长期未用归档建议）。整理自动保护固定与锁定 与活跃任务引用，所有合并与归档建议均须人工确认。
          </p>
          <Switch checked={model} disabled={busy || active} onChange={setModel}>
            启用模型生成语义合并草稿（默认关闭，离线确定性规则扫描零模型消耗）
          </Switch>
          {active && <p id="curator-running" role="status" className="m-0 text-[12.5px] text-brand">整理任务已入队，正在等待结果。</p>}
          {job?.status === 'completed' && <p role="status" className="m-0 text-[12.5px] text-brand">
            整理完成，请在下方审阅全部待审核建议。
          </p>}
          {job?.status === 'failed' && <p role="status" className="m-0 text-[12.5px] text-danger">整理失败，可手动重新运行。</p>}
          {(job?.status === 'interrupted' || job?.status === 'cancelled') && <p role="status" className="m-0 text-[12.5px] text-control">
            {job.status === 'interrupted' ? '整理任务已中断，可手动重新运行。' : '整理任务已取消。'}
          </p>}
        </div>
        {active && job?.run_id && <Button type="button" compact variant="secondary" disabled={busy} onClick={async()=>{
          if(busy) return;setBusy(true);setError('');
          try{await send('/api/runs/'+encodeURIComponent(job.run_id)+'/cancel');setJobTick(n=>n+1);}
          catch(e){setError(messageOf(e));}finally{setBusy(false);}
        }}>取消整理</Button>}
        <Button type="button" aria-describedby={active ? 'curator-running':undefined} disabled={busy || active} onClick={() => void scan()}>
          <Play size={14} strokeWidth={1.8} aria-hidden="true" /> 运行整理扫描
        </Button>
      </div>
      <ErrorBox message={error || candidates.error || jobs.error || job?.error_message || records.error} />
    </section>

    <ScrollPanel compact title="整理候选预览" count={candidateItems.length} height="max-h-[260px]"
      note="只读本地预扫，点上方「运行整理扫描」生成待审核建议">
      {candidates.loading && !candidates.data && <Loading />}
      {candidates.data && candidateItems.length === 0 && <TimelineEmpty title="暂无符合规则的整理候选">
        记忆与技能状态均健康，无需合并或归档。
      </TimelineEmpty>}
      {candidateItems.map(item => <article key={item.target_kind + ':' + item.action + ':' + item.target_id}
        className="flex min-w-0 flex-wrap items-start justify-between gap-2 px-3.5 py-[11px] hover:bg-canvas [overflow-wrap:anywhere]">
        <div className="min-w-0 flex-[1_1_260px]">
          <div className="mb-[3px] flex flex-wrap items-center gap-1.5">
            <StatusPill square tone={item.target_kind === 'skill' ? 'success' : 'neutral'}>
              {item.target_kind === 'skill' ? '技能' : '记忆'}
            </StatusPill>
            <strong className="text-[13px]">{item.label}</strong>
          </div>
          <p className="m-0 text-xs text-control">
            {reasonLabels[item.reason_code] ?? item.reason_code}
            {item.readonly ? ' · 只读提示' : ''}
            {typeof item.similarity === 'number' ? ' · 相似度 ' + Math.round(item.similarity * 100) + '%' : ''}
          </p>
        </div>
        {item.telemetry && <p className="m-0 text-[11.5px] text-muted">
          读取 {item.telemetry.load_count} 次 · 成功 {item.telemetry.success_run_count} · 失败 {item.telemetry.failed_run_count}
          {' · 纠偏 ' + item.telemetry.correction_count + ' · '}
          {item.telemetry.last_used_at ? '最近使用 ' + new Date(item.telemetry.last_used_at).toLocaleDateString('zh-CN') : '尚无最近使用'}
        </p>}
      </article>)}
    </ScrollPanel>

    {cleanup && <HistoryCleanupDialog title="清理已驳回 / 无效变更记录" scopeKind="curator"
      field="scope" url="/api/evolution/changes/cleanup" scopes={[{value:'non_applied',label:'未生效记录'}]}
      description="仅清理整理历史，不会影响普通复盘、待审核或已生效记录。" confirmLabel="确认清理"
      onClose={()=>setCleanup(false)} onDone={()=>{setCleanup(false);refresh();}}/>}
    <ScrollPanel compact title="周期整理建议与历史" count={visible.length} height="max-h-[480px]"
      actions={<><ChangeStateSelect curator items={records.items} value={filter} onChange={setFilter} />
        <Button compact type="button" variant="subtleDanger" onClick={()=>setCleanup(true)}>清理已驳回 / 无效记录</Button></>}>
      {records.loading && visible.length === 0 ? <Loading /> : visible.length > 0
        ? <div className="grid min-w-0 gap-3 p-3.5">
          {visible.map(change => <ChangeCard key={change.id} change={change} refreshed={refresh} compactDiff />)}
        </div>
        : <TimelineEmpty title={!records.items.length ? '暂无周期整理建议或历史记录'
          : filter === 'pending_review' ? '待审核的周期整理建议已全部处理完毕' : '当前状态下没有周期整理记录'}>
          {Boolean(records.items.length) && '可在右上角状态下拉切换「全部」或「已应用」回看历史整理记录与单项回滚。'}
        </TimelineEmpty>}
    </ScrollPanel>
  </section>;
}
