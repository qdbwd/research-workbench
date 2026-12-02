import { useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ChevronDown, Play } from 'lucide-react';
import { ApiError, api, messageOf, send, useResource } from '../../shared/api/api';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { Collapse } from '../../shared/ui/FeatureGuide';
import { ErrorBox } from '../../shared/ui/components';
import { researchApi, type ResearchTask } from './api';

const budgetFields = [
  { key: 'model_requests', label: '模型请求', min: 1, max: 600 },
  { key: 'tool_calls', label: '工具调用', min: 1, max: 2000 },
  { key: 'searches', label: '网页搜索', min: 0, max: 200 },
  { key: 'active_seconds', label: '活跃执行秒数', min: 1, max: 7200 },
] as const;

type Budget = Record<(typeof budgetFields)[number]['key'], number>;

const presets = [
  {
    id: 'short',
    label: '短程探索',
    minutes: 5,
    budgets: { model_requests: 15, tool_calls: 40, active_seconds: 300 },
  },
  {
    id: 'standard',
    label: '标准研发',
    minutes: 15,
    budgets: { model_requests: 40, tool_calls: 120, active_seconds: 900 },
  },
  {
    id: 'deep',
    label: '深度推进',
    minutes: 40,
    budgets: { model_requests: 100, tool_calls: 300, active_seconds: 2400 },
  },
] as const;

type PresetId = (typeof presets)[number]['id'];
const DEFAULT_WEB_SEARCHES = 12;

type Permit = {
  status: 'active' | 'paused' | 'recovery_required' | 'exhausted' | 'revoked';
  reason: string | null;
  run_id: string | null;
  budgets: Budget;
  usage: Omit<Budget, 'active_seconds'> & { active_ms: number };
};

const statuses: Record<Permit['status'], string> = {
  active: '自主授权有效',
  paused: '已暂停',
  recovery_required: '等待你恢复',
  exhausted: '原授权额度已耗尽',
  revoked: '原授权已结束',
};

export function ResearchAutonomy({ task, onChanged, showTrigger = true }: {
  task: ResearchTask;
  onChanged: (task: ResearchTask) => void;
  showTrigger?: boolean;
}) {
  const formId = useId();
  const [open, setOpen] = useState(false);
  const [goalExpanded, setGoalExpanded] = useState(false);
  const [limitsExpanded, setLimitsExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [preset, setPreset] = useState<PresetId>('standard');
  const [allowWeb, setAllowWeb] = useState(false);
  const [budgets, setBudgets] = useState<Budget>({
    ...presets[1].budgets,
    searches: 0,
  });
  const pending = useRef<{ signature: string; operationId: string } | null>(null);
  const base = researchApi(task.id);
  const permit = useResource<Permit | null>(open ? base + '/autonomy' : null, refresh);
  const authorization = permit.data;
  const state = authorization?.status;

  useEffect(() => {
    if (!open || state !== 'active') return;
    const timer = window.setInterval(() => setRefresh(value => value + 1), 5000);
    return () => window.clearInterval(timer);
  }, [open, state]);

  function selectPreset(id: PresetId) {
    const found = presets.find((item) => item.id === id) ?? presets[1];
    setPreset(found.id);
    setBudgets((prev) => ({
      ...found.budgets,
      searches: allowWeb ? (prev.searches > 0 ? prev.searches : DEFAULT_WEB_SEARCHES) : 0,
    }));
  }

  function toggleWeb(checked: boolean) {
    setAllowWeb(checked);
    setBudgets((prev) => ({
      ...prev,
      searches: checked ? (prev.searches > 0 ? prev.searches : DEFAULT_WEB_SEARCHES) : 0,
    }));
  }

  const canGrant = !state || state === 'exhausted' || state === 'revoked';
  const canResume = state === 'recovery_required';
  const editable = task.status === 'open';

  async function confirm() {
    if (busy || (!canGrant && !canResume)) return;
    const request = {
      action: canResume ? 'resume' : 'grant',
      expected_control_version: task.control_version,
      expected_revision_id: task.head.id,
      ...(canGrant ? { budgets } : {}),
    };
    const signature = JSON.stringify(request);
    if (pending.current?.signature !== signature) {
      pending.current = { signature, operationId: crypto.randomUUID() };
    }
    setBusy(true);
    setError('');
    try {
      const result = await send<{ task: ResearchTask }>(base + '/autonomy', {
        ...request, operation_id: pending.current.operationId,
      });
      pending.current = null;
      onChanged(result.task);
      setRefresh(value => value + 1);
    } catch (failure) {
      setError(messageOf(failure));
      if (failure instanceof ApiError && failure.status === 409) {
        pending.current = null;
        setRefresh(value => value + 1);
        try {
          onChanged(await api<ResearchTask>(base));
        } catch (readFailure) {
          setError(messageOf(readFailure));
        }
      }
    } finally {
      setBusy(false);
    }
  }

  if (!editable && !open) return null;
  const { brief } = task.head.state;
  const showAction = editable && !permit.error && (!permit.loading || permit.data) && (canGrant || canResume);
  return (
    <>
      {editable && showTrigger && <Button type="button" className="button-secondary h-7 rounded-full px-2.5 text-xs text-brand" onClick={() => {
        setError('');
        setGoalExpanded(false);
        setOpen(true);
        setLimitsExpanded(false);
      }}><Play size={13} strokeWidth={1.75} aria-hidden="true" /> 自主推进</Button>}
      {open && <Dialog title="自主推进" size="compact" icon={<Play size={14} strokeWidth={1.75} />}
        subtitle={`基于简报 V${task.head.number} 与已关联材料，在安全上限内自动推进并记录证据`}
        busy={busy} onClose={() => setOpen(false)}
        footer={<>
          <Button type="button" className="button-secondary rounded-full px-4 py-1.5 text-xs" disabled={busy}
            onClick={() => setOpen(false)}>{showAction ? '取消' : '关闭'}</Button>
          {showAction && <Button type="submit" form={formId} className="rounded-full px-4 py-1.5 text-xs" disabled={busy}>
            {busy ? '正在提交…' : canResume ? '按原额度恢复' : '开始自主推进'}
          </Button>}
        </>}>
        <form id={formId} onSubmit={event => { event.preventDefault(); void confirm(); }} className="grid gap-4">
          <div className="rounded-xl border border-line bg-sidebar px-3.5 py-2.5">
            <div className="flex items-center justify-between gap-2 text-[11px] font-medium">
              <span className="text-muted">当前目标范围 · 简报 V{task.head.number}</span>
              <button type="button" className="button button-secondary button-compact" aria-expanded={goalExpanded}
                aria-controls={`${formId}-goal`} onClick={() => setGoalExpanded((value) => !value)}>
                {goalExpanded ? '收起' : '展开全文'}
              </button>
            </div>
            <div id={`${formId}-goal`} className={`mt-1 text-xs leading-relaxed [overflow-wrap:anywhere] ${goalExpanded ? '' : 'line-clamp-2'}`}>
              <span className="block font-medium">{brief.goal}</span>
              {brief.scope && <span className="block">范围 · {brief.scope}</span>}
              {brief.constraints && <span className="block">约束 · {brief.constraints}</span>}
              {brief.acceptance_criteria && <span className="block">验收 · {brief.acceptance_criteria}</span>}
            </div>
          </div>
          {permit.loading && !permit.data && <p role="status">正在读取授权状态…</p>}
          {authorization && <div className="grid gap-1 text-sm">
            <strong role="status">{statuses[authorization.status]}</strong>
            {authorization.reason && <span>{authorization.reason}</span>}
            {budgetFields.map(({ key, label }) => <span key={key}>{label} · {
              key === 'active_seconds' ? Math.ceil(authorization.usage.active_ms / 1000) : authorization.usage[key]
            } / {authorization.budgets[key]}</span>)}
            {authorization.run_id && <Link className="button button-secondary button-compact" to={`/runs/${encodeURIComponent(authorization.run_id)}`}>查看最近一次运行</Link>}
          </div>}
          {showAction && canGrant && <div className="grid gap-3">
            <fieldset disabled={busy} className="m-0 grid gap-2 border-0 p-0">
              <legend className="mb-2 px-0 text-xs font-semibold">{state ? '选择新一段推进档位' : '选择推进档位'}</legend>
              <div className="grid grid-cols-3 gap-2.5">
                {presets.map((item) => (
                  <label key={item.id} className="m-0 min-w-0 cursor-pointer gap-0">
                    <input type="radio" name="autonomy-preset" className="peer sr-only" checked={preset === item.id}
                      onChange={() => selectPreset(item.id)} />
                    <span className="flex h-full flex-col gap-1 rounded-xl border border-line px-2.5 py-2.5 text-xs font-normal transition-colors hover:border-brand/50 peer-checked:border-brand peer-checked:bg-[#f4faf7] peer-checked:text-brand peer-checked:ring-1 peer-checked:ring-brand/20 peer-focus-visible:outline-2 peer-focus-visible:outline-brand">
                      <span className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs font-semibold">
                        {item.label}
                        {item.id === 'standard' && <span className="rounded-full bg-[#eef5f2] px-1.5 text-[10px] text-brand">推荐</span>}
                      </span>
                      <span className="mt-auto text-[11px] text-ink">约 {item.minutes} 分钟</span>
                      <span className="text-[10px] text-muted">模型 {item.budgets.model_requests} 次 · 工具 {item.budgets.tool_calls} 次</span>
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>

            <div className="flex items-center justify-between gap-4 rounded-xl border border-line px-3.5 py-2.5">
              <div className="min-w-0">
                <div id={`${formId}-web`} className="text-xs font-semibold">允许联网搜索</div>
                <div id={`${formId}-web-hint`} className="mt-0.5 text-[11px] text-muted">关闭后仅使用已关联材料与知识库</div>
              </div>
              <button type="button" role="switch" aria-checked={allowWeb} aria-labelledby={`${formId}-web`}
                aria-describedby={`${formId}-web-hint`} disabled={busy} onClick={() => toggleWeb(!allowWeb)}
                className={`inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full p-0.5 transition-colors ${allowWeb ? 'bg-brand' : 'bg-[#d1d5db]'}`}>
                <span className={`size-4 rounded-full bg-white shadow-sm transition-transform ${allowWeb ? 'translate-x-4' : ''}`} aria-hidden="true" />
              </button>
            </div>

            <div className="rounded-xl border border-line bg-canvas px-3.5 py-2.5 text-xs">
              <Button type="button" variant="secondary" compact className="w-full justify-between text-left"
                aria-expanded={limitsExpanded} aria-controls={`${formId}-limits`} onClick={() => setLimitsExpanded(value => !value)}>
                <span>查看或调整安全上限 <span className="block text-[11px] font-normal text-muted">
                  模型 {budgets.model_requests} 次 · 工具 {budgets.tool_calls} 次 · 搜索 {budgets.searches} 次 · {budgets.active_seconds < 60 ? `${budgets.active_seconds} 秒` : `${Math.round(budgets.active_seconds / 60)} 分钟`}
                </span></span>
                <ChevronDown size={14} strokeWidth={1.75} className={`shrink-0 text-brand transition-transform ${limitsExpanded ? 'rotate-180' : ''}`} aria-hidden="true" />
              </Button>
              <Collapse open={limitsExpanded} id={`${formId}-limits`}>
              <div className="mt-3 grid grid-cols-2 gap-2.5 border-t border-line pt-3">
                {budgetFields.map(({ key, label, min, max }) => (
                  <label key={key} className="m-0 gap-0.5 rounded-lg border border-line bg-white px-2.5 py-1.5 text-[11px] font-normal text-muted">
                    {label}
                    <input
                      name={key}
                      type="number"
                      required
                      disabled={busy}
                      min={min}
                      max={max}
                      value={budgets[key]}
                      className="rounded border-0 p-0 text-xs font-semibold text-ink"
                      onChange={(event) => {
                        const nextValue = Number(event.target.value);
                        setBudgets((prev) => ({ ...prev, [key]: nextValue }));
                        if (key === 'searches') setAllowWeb(nextValue > 0);
                      }}
                    />
                  </label>
                ))}
              </div>
              </Collapse>
            </div>
          </div>}
          <ErrorBox message={error || permit.error} />
        </form>
      </Dialog>}
    </>
  );
}
