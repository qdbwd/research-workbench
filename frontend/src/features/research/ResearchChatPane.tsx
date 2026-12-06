import { useId, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { ExternalLink } from 'lucide-react';
import { Button } from '../../shared/ui/Button';
import { returnLinkState } from '../../shared/ui/Workbench';
import type { Run } from '../../shared/types/types';
import { LiveRunPanel } from '../runs/LiveRunPanel';
import { EmbeddedResearchMap } from './ResearchMapPage';
import { ResearchBrief } from './ResearchBrief';
import { displayResearchTitle, researchPath, researchPhases, type ResearchTask } from './api';

const sections = [['brief', '进展概览'], ['map', '研发地图']] as const;
type Section = (typeof sections)[number][0];
type TopicRequest = { id: string };

export function ResearchChatPane({
  task, activeRun, onRunChanged, onOpenChat, onOpenEvidence, requestedTopic,
}: {
  task: ResearchTask;
  activeRun?: Run | null;
  onRunChanged?: () => void;
  onOpenChat?: () => void;
  onOpenEvidence?: (id: string, label: string, trigger: HTMLAnchorElement) => void;
  requestedTopic?: TopicRequest;
}) {
  const location = useLocation();
  const tabsId = useId();
  const [view, setView] = useState<{ section: Section; request?: TopicRequest; node?: string }>({ section: 'brief' });
  const externalTopic = requestedTopic && view.request !== requestedTopic ? requestedTopic.id : undefined;
  const section = externalTopic ? 'map' : view.section;
  const node = externalTopic ?? view.node;
  const choose = (next: Section, node?: string) => setView({ section: next, request: requestedTopic, node });
  const phase = researchPhases[task.head.state.phase];
  return <div className="mx-auto w-full max-w-[836px] px-7 py-5 max-md:p-3">
    <header className="mb-3.5 flex flex-wrap items-center justify-between gap-2.5">
      <div className="min-w-0">
        <h2 className="m-0 text-[17px] font-semibold [overflow-wrap:anywhere]">{displayResearchTitle(task.title, 60)}</h2>
        <p className="mt-0.5 mb-0 text-xs text-muted">分支 {task.write_branch_name ?? 'main'} · {phase} · {task.head.state.material_refs?.length ?? 0} 份固定材料</p>
      </div>
      <div className="flex flex-wrap gap-2">
        <Link to={researchPath(task.id)} state={returnLinkState(location, '返回对话')}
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
        : <EmbeddedResearchMap key={node ?? 'map'} taskId={task.id} initialNodeId={node} onChanged={onRunChanged} />}
    </div>
    {activeRun && onRunChanged && <div className="mt-3.5"><LiveRunPanel key={activeRun.id} initial={activeRun} variant="card"
      onChanged={onRunChanged} onOpenChat={onOpenChat} onOpenEvidence={onOpenEvidence} /></div>}
  </div>;
}
