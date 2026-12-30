import { ExecutionSettings } from './ExecutionSettings';
import { useId, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { ApiError, api, messageOf, send, useResource } from '../../shared/api/api';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { ErrorBox } from '../../shared/ui/components';
import { researchApi, researchPhases } from './api';
import type { ResearchPhase, ResearchTask } from './api';

const descriptions: Record<ResearchPhase, string> = {
  exploration: '对齐目标、硬约束与验收标准',
  investigation: '拆子议题、先宽后深、并行派工',
  validation: '交叉核对正反证据、边界与实验',
  synthesis: '查漏补缺、结构化结论与固定交付',
};
const stageNumbers = ['①', '②', '③', '④'];
const promptInfo: Record<ResearchPhase, { meta: string; summary: string }> = {
  exploration: {
    meta: '内置模板参考 open_deep_research clarify_with_user & write_research_brief',
    summary: '帮用户从模糊诉求重建真实目标、硬约束与验收标准；先查已有材料再提问（最多聚焦决定方向的 1–3 个问题）；简报成型且建好初始问题骨架后自动推进至调研拆解。',
  },
  investigation: {
    meta: '内置模板参考 Anthropic Multi-Agent Effort Scaling / 委派纪律 + open_deep_research + deep-research',
    summary: '将主目标拆为正交子议题写入研究地图；按复杂度执行 Effort Scaling 与精准子智能体并行委派；坚持先宽后深、一手原文优先，每获关键事实立即沉淀固定证据。',
  },
  validation: {
    meta: '内置模板参考 Anthropic 核查原则 + DeerFlow Phase 3 + 本仓不可读片段与实验规范',
    summary: '中立客观地对核心结论做交叉核对与边界检验（既可证实也可证伪）；主动排查反例、版本前提与代价风险；区分「不可读片段」与「原文未提及」；必要时发起最小可判别实验。',
  },
  synthesis: {
    meta: '内置模板参考 open_deep_research final_report_generation + DeerFlow Phase 4 交付清单',
    summary: '交付前逐项对账研究地图必答议题与证据覆盖度；输出面向决策的精炼结构化 Markdown 成果；严禁在综合期新增未查证事实；精准核对 来源版本与正文对象链接 后交卷。',
  },
};


export function ResearchFocus({ task, branchId, initialPhase, onClose, onSaved, onRefresh, onTaskSynced }: {
  task: ResearchTask;
  branchId?: string;
  initialPhase?: ResearchPhase;
  onClose: () => void;
  onSaved: (task: ResearchTask) => void;
  onRefresh: () => void;
  onTaskSynced?: (task: ResearchTask) => void;
}) {
  const formId = useId();
  const promptId = useId();
  const current = task.head.state;
  const [phase, setPhase] = useState(initialPhase ?? current.phase);
  const [pinned, setPinned] = useState(current.phase_pinned ?? false);
  const [instructions, setInstructions] = useState(current.custom_instructions ?? '');
  const [expanded, setExpanded] = useState(false);
  const [help, setHelp] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [stale, setStale] = useState(false);
  const [savedTask, setSavedTask] = useState<ResearchTask | null>(null);
  const [settingsError, setSettingsError] = useState('');
  const [settingsNotice, setSettingsNotice] = useState('');
  const [settingsStale, setSettingsStale] = useState(false);
  const [pendingGlobalSync, setPendingGlobalSync] = useState(false);
  const [latestSettings, setLatestSettings] = useState<Settings | null>(null);
  const attempt = useRef<{ signature: string; id: string } | null>(null);
  const methods = task.workbench?.stage_prompts;
  const [drafts, setDrafts] = useState<Partial<Record<ResearchPhase, string>>>({});
  const [sync, setSync] = useState(false);
  const hasPromptEdits = Object.keys(drafts).length > 0;
  const settings = useResource<Settings>(sync && hasPromptEdits ? settingsUrl : null);
  const currentSettings = latestSettings ?? settings.data;
  const text = drafts[phase] ?? methods?.[phase] ?? '';
  const [base, setBase] = useState(task.head.id);
  const [controlVersion, setControlVersion] = useState(task.control_version);

  function buildGlobalStages(settingsData: Settings) {
    // 绝不拿老任务冻结模板覆写未编辑阶段，始终以最新全局默认补齐未编辑项。
    return Object.fromEntries(
      (Object.keys(researchPhases) as ResearchPhase[]).map((key) => [
        key,
        drafts[key] ?? settingsData.methods[key],
      ]),
    );
  }

  async function resetStage() {
    setBusy(true);
    try {
      const data = currentSettings ?? await api<Settings>(settingsUrl);
      setLatestSettings(data);
      setDrafts({ ...drafts, [phase]: data.defaults[phase] });
      setPendingGlobalSync(false);
    } catch (failure) { setError(messageOf(failure)); }
    finally { setBusy(false); }
  }

  async function refreshGlobalSettings() {
    if (busy) return;
    setBusy(true);
    setSettingsError('');
    try {
      const fresh = await api<Settings>(settingsUrl);
      setLatestSettings(fresh);
      setSettingsStale(false);
      setSettingsNotice(`已刷新全局默认至最新修订（v${fresh.revision}），可点击「仅重试同步全局默认」完成同步。`);
    } catch (failure) {
      setSettingsError(`刷新全局默认版本失败（${messageOf(failure)}）`);
    } finally {
      setBusy(false);
    }
  }

  async function retryGlobalSync() {
    if (busy || !currentSettings || !savedTask || !hasPromptEdits) return;
    if (Object.values(drafts).some(value => !value.trim() || value.length > 10000)) {
      setSettingsError('请检查各阶段提示词，每段需填写 1 至 10000 字。');
      return;
    }
    setBusy(true);
    setSettingsError('');
    try {
      await patchSettings(currentSettings.revision, buildGlobalStages(currentSettings));
      setPendingGlobalSync(false);
      setSettingsStale(false);
      setSettingsNotice('');
      onSaved(savedTask);
    } catch (failure) {
      setSettingsStale(failure instanceof ApiError && failure.status === 409);
      setSettingsNotice('');
      setSettingsError(`本任务阶段设置已保存，但全局默认模板同步失败（${messageOf(failure)}）`);
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    if (busy || stale) return;
    if (Object.values(drafts).some(value => !value.trim() || value.length > 10000)) {
      setError('请检查各阶段提示词，每段需填写 1 至 10000 字。');
      return;
    }
    const shouldSyncGlobal = sync && hasPromptEdits;
    if (shouldSyncGlobal && !currentSettings) return;
    const targetBranch = branchId ?? task.head.branch_id;
    const writingBranch = task.write_branch_id ?? task.main_branch_id;
    const body = {
      ...(hasPromptEdits ? { stage_prompts: drafts } : {}),
      phase, pinned, custom_instructions: instructions.trim(),
      ...(targetBranch && targetBranch !== writingBranch ? { branch_id: targetBranch } : {}),
      ...(methods?.version === 1 && current.active_capabilities?.length
        ? { capabilities: current.active_capabilities } : {}),
      expected_revision_id: base,
      expected_control_version: controlVersion,
    };
    const signature = JSON.stringify(body);
    if (attempt.current?.signature !== signature) attempt.current = { signature, id: crypto.randomUUID() };
    setBusy(true);
    setError('');
    setSettingsError('');
    setSettingsNotice('');
    try {
      const saved = await send<ResearchTask>(researchApi(task.id) + '/focus', {
        ...body, operation_id: attempt.current.id,
      });
      // 第一步落库成功即同步父组件与本地任务基线，防止后续关闭遗留过期 head.id。
      setSavedTask(saved);
      setBase(saved.head.id);
      setControlVersion(saved.control_version);
      onTaskSynced?.(saved);
      if (shouldSyncGlobal && currentSettings) {
        try {
          await patchSettings(currentSettings.revision, buildGlobalStages(currentSettings));
          setPendingGlobalSync(false);
          setSettingsStale(false);
        } catch (failure) {
          setPendingGlobalSync(true);
          setSettingsStale(failure instanceof ApiError && failure.status === 409);
          setSettingsError(`本任务阶段设置已保存，但全局默认模板同步失败（${messageOf(failure)}）`);
          return;
        }
      }
      onSaved(saved);
    } catch (failure) {
      setError(messageOf(failure));
      setStale(failure instanceof ApiError && failure.status === 409);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog title="阶段纠偏与任务偏好" size="wide" onClose={onClose} busy={busy}
      headerActions={<Button className="button-secondary button-compact rounded-full" aria-label="阶段与方法说明"
        aria-expanded={help} onClick={() => setHelp(!help)}>机制说明 ?</Button>}
      footer={<>
        <Button type="button" className="button-secondary" disabled={busy} onClick={onClose}>
          {pendingGlobalSync ? '关闭' : '取消'}
        </Button>
        {stale
          ? <Button type="button" className="button-secondary" onClick={onRefresh}>核对最新版本</Button>
          : pendingGlobalSync
            ? <>
              <Button type="button" className="button-secondary" disabled={busy} onClick={() => void refreshGlobalSettings()}>
                刷新最新全局版本
              </Button>
              <Button type="button" disabled={busy || settingsStale || !currentSettings} onClick={() => void retryGlobalSync()}>
                {busy ? '正在同步…' : '仅重试同步全局默认'}
              </Button>
            </>
            : <Button type="submit" form={formId} disabled={busy || (sync && hasPromptEdits && !currentSettings)}>
                {busy ? '正在保存…' : '保存设置'}
              </Button>}
      </>}>
      {help && <p className="mb-4 rounded-xl border border-[#cde0d8] bg-[#eef5f2] p-3.5 text-xs text-control">
        <strong>职责分层</strong> · 助手默认按证据进度自动推进四个阶段。锁定后由你决定何时切换。领域研究方法在「智能体设置 → 技能管理」维护。
      </p>}
      <form id={formId} className="grid gap-4" onSubmit={(event) => { event.preventDefault(); void save(); }}>
        <section className="grid gap-2.5" aria-label="研发阶段控制">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <strong className="text-[13px]">1. 研发阶段控制</strong>
            <div className="flex flex-wrap gap-1 rounded-lg border border-line bg-canvas p-0.5" role="group" aria-label="阶段模式">
              <Button type="button" className={pinned ? 'button-secondary button-compact' : 'button-compact'} disabled={busy}
                aria-pressed={!pinned} onClick={() => setPinned(false)}>由助手自动推进（默认）</Button>
              <Button type="button" className={pinned ? 'button-compact' : 'button-secondary button-compact'} disabled={busy}
                aria-pressed={pinned} onClick={() => setPinned(true)}>手动指定并锁定阶段</Button>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-4">
            {(Object.keys(researchPhases) as ResearchPhase[]).map((key, index) =>
              <button key={key} type="button" disabled={busy} aria-pressed={phase === key}
                className={`cursor-pointer rounded-xl border p-3 text-left ${phase === key ? 'border-brand bg-[#eef5f2] text-brand ring-1 ring-brand' : 'border-line bg-white hover:border-brand'}`}
                onClick={() => setPhase(key)}>
                <span className="block text-[13px] font-semibold">{stageNumbers[index]} {researchPhases[key]}</span>
                <span className="mt-0.5 block text-[11.5px] text-control">{descriptions[key]}</span>
              </button>
            )}
          </div>
          <div className="grid gap-2 rounded-xl border border-line bg-canvas p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="rounded-full border border-[#cde0d8] bg-[#eef5f2] px-2.5 py-0.5 text-xs font-semibold text-brand">
                当前阶段内核 · {researchPhases[phase]}
              </span>
              <Button type="button" className="button-secondary button-compact text-xs" aria-expanded={expanded} aria-controls={promptId}
                onClick={() => setExpanded(!expanded)}>
                {expanded ? '收起完整提示词' : '展开完整提示词'} <ChevronDown size={13} aria-hidden="true" className={expanded ? 'rotate-180' : ''} />
              </Button>
            </div>
            {methods?.version !== 1 && <>
              <span className="text-[11.5px] text-muted">{promptInfo[phase].meta}</span>
              <p className="m-0 text-xs text-control">{promptInfo[phase].summary}</p>
            </>}
            {expanded && <>
              {methods?.version === 1 && <p className="text-xs">旧版方法包。编辑后将以全局模板补齐未编辑的阶段。</p>}
              <textarea id={promptId} aria-label="阶段提示词" rows={9} maxLength={10000}
                className="w-full min-w-0 text-xs leading-relaxed" disabled={busy || stale || !methods}
                value={text} onChange={event => {
                  setDrafts({ ...drafts, [phase]: event.target.value });
                  if (pendingGlobalSync) setPendingGlobalSync(false);
                }} />
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span>{text.length} / 10000 字</span>
                <Button type="button" compact variant="secondary" disabled={busy || stale || !methods}
                  onClick={() => void resetStage()}>恢复当前阶段内置默认</Button>
              </div>
            </>}
            {(expanded || sync) && <div className="flex flex-wrap items-center gap-2 text-xs">
              <label className="flex items-center gap-2 text-xs">
                <input type="checkbox" checked={sync && hasPromptEdits} disabled={busy || stale || !methods || !hasPromptEdits}
                  onChange={event => {
                    setSync(event.target.checked);
                    if (!event.target.checked) {
                      setPendingGlobalSync(false);
                      setSettingsError('');
                      setSettingsNotice('');
                      setSettingsStale(false);
                    }
                  }} />
                同时保存为新建研发任务的全局默认
              </label>
              {!hasPromptEdits && <span className="text-muted">（编辑任一阶段提示词后可同步为全局默认）</span>}
            </div>}
            <ErrorBox message={settings.error} />
          </div>
        </section>
        <section className="grid gap-2 border-t border-line pt-3">
          <label htmlFor={formId + '-instructions'} className="m-0 text-[13px] font-semibold">2. 本任务补充指令（可选）</label>
          <textarea id={formId + '-instructions'} rows={3} maxLength={2000} value={instructions} disabled={busy}
            placeholder="只写本次任务的特殊约束或侧重，例如：优先核对生产压测原始数据。"
            onChange={(event) => {
              setInstructions(event.target.value);
              if (pendingGlobalSync) setPendingGlobalSync(false);
            }} />
        </section>
        {settingsNotice && <p role="status" className="m-0 rounded-xl border border-[#cde0d8] bg-[#eef5f2] px-3.5 py-2 text-xs text-brand">{settingsNotice}</p>}
        <ErrorBox message={settingsError} />
        <ErrorBox message={error} />
      </form>
    </Dialog>
  );
}

type Settings = {
  revision: number;
  methods: Record<ResearchPhase | 'common', string>;
  defaults: Settings['methods'];
  updated_at: string | null;
};
const settingsUrl = '/api/research-methods/settings';
function patchSettings(revision: number, methods: Record<string, string>) {
  return send<Settings>(settingsUrl, { expected_revision: revision, methods }, 'PATCH');
}

export function DefaultPrompts({ onNotice }: { onNotice?: (text: string) => void } = {}) {
  const [open, setOpen] = useState(false);
  const [notice, setNotice] = useState('');
  const notify = onNotice ?? setNotice;
  return <>
    <Button type="button" variant="secondary" compact className="rounded-full text-xs" onClick={() => {
      notify('');
      setOpen(true);
    }}>研发全局设置</Button>
    {notice && <p role="status" className="m-0 rounded-xl bg-[#eef5f2] px-3 py-2 text-xs text-brand">{notice}</p>}
    {open && <SettingsDialog close={() => setOpen(false)}
      onSaved={() => notify('长程推进偏好已保存（将应用于新开启或下次续跑的任务）')} />}
  </>;
}

const settingsStageLabels: Record<ResearchPhase | 'common', string> = {
  ...researchPhases,
  common: '通用纪律',
};

function SettingsDialog({ close, onSaved }: { close: () => void; onSaved: () => void }) {
  const [tab,selectTab]=useState<'methods'|'execution'>('methods');
  const [executionBusy,setExecutionBusy]=useState(false);
  const [stale,setStale]=useState(false);
  const [reload, setReload] = useState(0);
  const { data, error, loading } = useResource<Settings>(tab==='methods'?settingsUrl:null, reload);
  const [phase, setPhase] = useState<ResearchPhase | 'common'>('exploration');
  const [draft, setDraft] = useState<Settings['methods']>();
  const [failure, setFailure] = useState('');
  const [busy, setBusy] = useState(false);
  const values = draft ?? data?.methods;
  const invalidStages = values
    ? (Object.keys(settingsStageLabels) as (ResearchPhase | 'common')[]).filter(
        (key) => !values[key]?.trim() || values[key].length > 10000,
      )
    : [];
  async function save() {
    if (stale || !values || !data || invalidStages.length > 0) return;
    setBusy(true);
    setFailure('');
    try { await patchSettings(data.revision, values); close(); }
    catch (e) { setFailure(messageOf(e));setStale(e instanceof ApiError&&e.status===409); }
    finally { setBusy(false); }
  }
  return <Dialog title="研发全局设置" size="wide" busy={busy || executionBusy} onClose={close} footer={tab==='methods'&&<>
    <Button variant="secondary" disabled={busy || !data || loading} onClick={() => setDraft(data?.defaults)}>恢复全部内置默认</Button>
    <Button disabled={busy || stale || loading || !values || invalidStages.length > 0}
      onClick={() => void save()}>保存全局默认</Button>
  </>}>
    <div data-research-controls className="mb-4 flex flex-wrap gap-1 rounded-xl bg-canvas p-1" role="group" aria-label="研发全局设置分区">{(['methods','execution'] as const).map(t=><Button key={t} variant="secondary" compact aria-pressed={tab===t} disabled={busy || executionBusy} className="aria-pressed:!bg-[#eef5f2] aria-pressed:!text-brand" onClick={()=>selectTab(t)}>{t==='methods'?'默认阶段提示词':'长程推进偏好'}</Button>)}</div>
    {tab==='execution'?<ExecutionSettings close={close} onBusyChange={setExecutionBusy} onSaved={onSaved}/>:<>
    <p className="text-sm text-muted">保存后仅影响新建研发任务。已创建的任务继续使用各自固定的提示词。</p>
    <div className="mb-3 flex flex-wrap gap-2">
      {([...Object.keys(researchPhases), 'common'] as (ResearchPhase | 'common')[]).map(key =>
        <Button key={key} compact variant="secondary" className="aria-pressed:!bg-[#eef5f2] aria-pressed:!text-brand" aria-pressed={phase === key}
          onClick={() => setPhase(key)}>{settingsStageLabels[key]}</Button>)}
    </div>
    {values && !loading && <>
      <textarea aria-label="默认提示词正文" rows={12} className="w-full text-sm" disabled={busy} maxLength={10000}
        value={values[phase]} onChange={event => setDraft({ ...values, [phase]: event.target.value })} />
      <p className="text-xs text-muted">{values[phase].length} / 10000 字</p>
      {invalidStages.length > 0 && (
        <p role="alert" className="m-0 text-xs text-danger">
          以下阶段正文不能为空且须在 10000 字以内：{invalidStages.map((key) => settingsStageLabels[key]).join('、')}
        </p>
      )}
    </>}
    <ErrorBox message={failure || error} />
    {(failure || error) && <Button variant="secondary" onClick={() => {
      setDraft(undefined); setStale(false);setFailure(''); setReload(reload + 1);
    }}>放弃修改并重新加载</Button>}</>}
  </Dialog>;
}
