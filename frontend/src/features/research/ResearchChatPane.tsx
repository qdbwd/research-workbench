import { useId, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { ExternalLink, Pause } from 'lucide-react';
import { messageOf, send } from '../../shared/api/api';
import { Button } from '../../shared/ui/Button';
import { ErrorBox } from '../../shared/ui/components';
import { returnLinkState } from '../../shared/ui/Workbench';
import type { Run } from '../../shared/types/types';
import { EmbeddedResearchMap } from './ResearchMapPage';
import { ResearchBrief } from './ResearchBrief';
import { displayResearchTitle, researchPath, researchPhases, type ResearchTask } from './api';

const sections = [['brief', '进展概览'], ['map', '研发地图']] as const;
type Section = (typeof sections)[number][0];
type TopicRequest = { id: string };

const activeRunLabels: Record<string, string> = {
  running: '后台运行中',
  queued: '后台排队中',
  waiting_input: '等待回复',
  waiting_children: '等待子任务',
};

export function ResearchChatPane({
  task, conversationId, activeRun, onRunChanged, onOpenChat, requestedTopic,
}: {
  task: ResearchTask;
  conversationId?: string;
  activeRun?: Run | null;
  onRunChanged?: () => void;
  onOpenChat?: () => void;
  onOpenEvidence?: (id: string, label: string, trigger: HTMLAnchorElement) => void;
  requestedTopic?: TopicRequest;
}) {
  const location = useLocation();
  const tabsId = useId();
  const [view, setView] = useState<{ section: Section; request?: TopicRequest; node?: string }>({ section: 'brief' });
  const [pausing, setPausing] = useState(false);
  const [pauseError, setPauseError] = useState('');
  const externalTopic = requestedTopic && view.request !== requestedTopic ? requestedTopic.id : undefined;
  const section = externalTopic ? 'map' : view.section;
  const node = externalTopic ?? view.node;
  const choose = (next: Section, node?: string) => setView({ section: next, request: requestedTopic, node });
  const phase = researchPhases[task.head.state.phase];
  const branchId = task.conversation_branch_id ?? task.viewed_branch_id ?? task.head.branch_id ?? task.write_branch_id ?? task.main_branch_id;
  const branchName = task.conversation_branch_name ?? task.viewed_branch_name ?? task.write_branch_name ?? 'main';
  const showLiveStrip = Boolean(activeRun && activeRun.status in activeRunLabels);
  const canPauseRun = Boolean(activeRun && (activeRun.status === 'running' || activeRun.status === 'queued'));

  async function pauseRun() {
    if (!activeRun || pausing) return;
    setPausing(true);
    setPauseError('');
    try {
      await send(`/api/runs/${encodeURIComponent(activeRun.id)}/pause`);
      onRunChanged?.();
    } catch (failure) {
      setPauseError(messageOf(failure));
    } finally {
      setPausing(false);
    }
  }

  return <div className={`mx-auto w-full px-7 py-5 max-md:p-3 ${section === 'map' ? 'max-w-[1200px]' : 'max-w-[836px]'}`}>
    {showLiveStrip && activeRun && (
      <div
        role="status"
        aria-label="后台运行状态"
        className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-[10px] border border-[#cde0d8] bg-[#eef5f2] px-3 py-1.5 text-xs text-brand"
      >
        <div className="flex min-w-0 items-center gap-2">
          <span className="size-2 shrink-0 rounded-full bg-[#16a34a] shadow-[0_0_0_3px_rgba(22,163,74,0.18)]" aria-hidden="true" />
          <strong className="shrink-0">{activeRunLabels[activeRun.status]}</strong>
          <span className="min-w-0 truncate text-control">
            {activeRun.tool_calls ? `已调用 ${activeRun.tool_calls} 步工具` : '正在推进当前研发分支'}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {onOpenChat && <Button type="button" variant="secondary" compact onClick={onOpenChat}>切回对话</Button>}
          {canPauseRun && (
            <Button type="button" variant="secondary" compact disabled={pausing} onClick={() => void pauseRun()}>
              <Pause size={12} aria-hidden="true" /> {pausing ? '暂停中…' : '暂停'}
            </Button>
          )}
        </div>
      </div>
    )}
    <ErrorBox message={pauseError} />
    <header className="mb-3.5 flex flex-wrap items-center justify-between gap-2.5">
      <div className="min-w-0">
        <h2 className="m-0 text-[17px] font-semibold [overflow-wrap:anywhere]">{displayResearchTitle(task.title, 60)}</h2>
        <p className="mt-0.5 mb-0 text-xs text-muted">分支 {branchName} · {phase} · {task.head.state.material_refs?.length ?? 0} 份固定材料</p>
      </div>
      <div className="flex flex-wrap gap-2">
        <Link to={branchId && (branchId !== task.main_branch_id || (task.write_branch_id && task.write_branch_id !== task.main_branch_id))
          ? `${researchPath(task.id)}?branch=${encodeURIComponent(branchId)}`
          : researchPath(task.id)} state={returnLinkState(location, '返回对话')}
          className="button button-secondary button-compact text-xs">进入完整工作台 <ExternalLink size={13}/></Link>
        {onOpenChat && <Button type="button" variant="secondary" compact onClick={onOpenChat}>回到对话</Button>}
      </div>
    </header>
    <div role="tablist" aria-label="研发任务页面" className="mb-3.5 flex gap-4 border-b border-line"
      onKeyDown={(event) => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const next = event.key === 'Home' ? 'brief' : event.key === 'End' ? 'map' : section === 'brief' ? 'map' : 'brief';
        choose(next);
        document.getElementById(`${tabsId}-${next}`)?.focus();
      }}>
      {sections.map(([id, label]) => <button key={id} type="button" role="tab" id={`${tabsId}-${id}`}
        className="border-b-2 border-transparent px-1 py-2 text-[13px] text-control aria-selected:border-brand aria-selected:font-semibold aria-selected:text-brand"
        aria-selected={section === id} tabIndex={section === id ? 0 : -1} aria-controls={`${tabsId}-panel`}
        onClick={() => choose(id)}>{label}</button>)}
    </div>
    <div role="tabpanel" id={`${tabsId}-panel`} aria-labelledby={`${tabsId}-${section}`}>
      {section === 'brief'
        ? <ResearchBrief brief={task.head.state.brief} initialGoal={task.initial_goal} phase={phase}
            topic={task.current_topic} onOpenTopic={(id) => choose('map', id)} />
        : <EmbeddedResearchMap key={`${branchId}:${node ?? 'map'}`} taskId={task.id} branchId={branchId}
            activeConversationId={conversationId} initialNodeId={node} onChanged={onRunChanged} />}
    </div>
  </div>;
}
