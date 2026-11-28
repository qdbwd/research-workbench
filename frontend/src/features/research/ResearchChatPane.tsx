import { useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { ExternalLink, FlaskConical } from 'lucide-react';
import { useResource } from '../../shared/api/api';
import { returnLinkState } from '../../shared/ui/Workbench';
import type { Run } from '../../shared/types/types';
import { LiveRunPanel } from '../runs/LiveRunPanel';
import { EmbeddedResearchMap } from './ResearchMapPage';
import { ResearchControls } from './ResearchControls';
import {
  displayResearchTitle,
  researchApi,
  researchCapabilities,
  researchPath,
  researchPhases,
  researchStatuses,
  type ResearchTask,
} from './api';
import type { ResearchMap } from './mapApi';

const sections = [
  ['brief', '进展概览'],
  ['map', '研发地图'],
] as const;

/** 会话内轻量研发面板：聚焦高频进度概览与地图快览；完整编辑、实验、分支提交与验收统一在研发工作台进行。 */
export function ResearchChatPane({
  task,
  onChanged,
  activeRun,
  onRunChanged,
  onOpenChat,
  onOpenEvidence,
}: {
  task: ResearchTask;
  onChanged: (task: ResearchTask) => void;
  activeRun?: Run | null;
  onRunChanged?: () => void;
  onOpenChat?: () => void;
  onOpenEvidence?: (id: string, label: string, trigger: HTMLAnchorElement) => void;
}) {
  const location = useLocation();
  const returnToChat = returnLinkState(location, '返回对话');
  const [section, setSection] = useState<(typeof sections)[number][0]>('brief');
  const [mapFocus, setMapFocus] = useState<string>();
  const map = useResource<ResearchMap>(
    `${researchApi(task.id)}/map?revision_id=${encodeURIComponent(task.head.id)}`,
  );
  const { brief, phase } = task.head.state;
  const activeMethods = (task.head.state.active_capabilities ?? []).map(
    (item) => researchCapabilities[item] ?? item,
  );
  const allNodes = map.data?.nodes ?? [];
  const resolvedCount = allNodes.filter((node) => node.status === 'resolved').length;
  const focus = allNodes.find((node) => node.status === 'investigating');
  const supported = allNodes.find(
    (node) => node.conclusion && node.evidence.some((item) => item.available),
  );
  const materialCount = task.head.state.material_refs?.length ?? 0;

  const fields = [
    ['研发目标', brief.goal],
    ['当前焦点议题', focus?.question || researchPhases[phase]],
    ['最新有依据结论', supported?.conclusion],
    ['下一步', brief.next_action],
    ['当前阻塞', brief.blockers],
  ];

  return (
    <div className="mx-auto w-full max-w-5xl p-6 max-md:p-3">
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h1
            className="m-0 text-xl font-semibold text-ink [overflow-wrap:anywhere]"
            title={task.title}
          >
            {displayResearchTitle(task.title, 40)}
          </h1>
          <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs">
            <span className="rounded-full border border-[#cde0d8] bg-[#eef5f2] px-2.5 py-0.5 font-medium text-brand">
              {researchStatuses[task.status] ?? task.status}
            </span>
            <span className="inline-flex items-center gap-1 rounded-full border border-line bg-canvas px-2.5 py-0.5 text-control">
              <FlaskConical size={12} aria-hidden="true" />
              {researchPhases[phase] ?? phase}
            </span>
            <span className="rounded-full border border-line bg-[#f3f4f6] px-2.5 py-0.5 text-control">
              方法：{activeMethods.length ? activeMethods.join(' · ') : '待自动匹配'}
            </span>
            <span className="rounded-full border border-line bg-white px-2.5 py-0.5 text-muted">
              写入 {task.write_branch_name ?? 'main'} · V{task.head.number}
            </span>
          </div>
        </div>
        <Link
          to={researchPath(task.id)}
          state={returnToChat}
          className="button button-secondary rounded-full text-xs"
        >
          <ExternalLink size={13} aria-hidden="true" /> 进入完整工作台
        </Link>
      </div>

      {/* 4 格精简进度条 */}
      <div className="mb-4 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
        <div className="rounded-xl border border-[#eef0f2] bg-canvas px-3.5 py-2.5">
          <div className="text-[11px] text-muted">地图议题</div>
          <div className="mt-0.5 text-sm font-semibold text-ink">
            {resolvedCount} 已解决 / 共 {allNodes.length}
          </div>
        </div>
        <div className="rounded-xl border border-[#eef0f2] bg-canvas px-3.5 py-2.5">
          <div className="text-[11px] text-muted">关联材料</div>
          <div className="mt-0.5 text-sm font-semibold text-ink">{materialCount} 份固定材料</div>
        </div>
        <div className="rounded-xl border border-[#eef0f2] bg-canvas px-3.5 py-2.5">
          <div className="text-[11px] text-muted">当前分支与版本</div>
          <div className="mt-0.5 text-sm font-semibold text-ink">
            {task.write_branch_name ?? 'main'} · V{task.head.number}
          </div>
        </div>
        <div className="rounded-xl border border-[#eef0f2] bg-canvas px-3.5 py-2.5">
          <div className="text-[11px] text-muted">阶段与专业方法</div>
          <div className="mt-0.5 truncate text-sm font-semibold text-brand">
            {activeMethods.length ? activeMethods.join(' · ') : researchPhases[phase] ?? phase}
          </div>
        </div>
      </div>

      <nav aria-label="研发任务页面" className="mb-4 flex flex-wrap items-center justify-between gap-2 border-b border-line pb-2.5">
        <div className="flex flex-wrap gap-1.5">
          {sections.map(([id, label]) => (
            <button
              type="button"
              className={`research-pane-section cursor-pointer rounded-full border px-3.5 py-1 text-xs font-medium transition-colors ${
                section === id
                  ? 'border-[#cde0d8] bg-[#eef5f2] text-brand'
                  : 'border-transparent bg-transparent text-control hover:bg-canvas hover:text-ink'
              }`}
              aria-pressed={section === id}
              key={id}
              onClick={() => {
                setMapFocus(undefined);
                setSection(id);
              }}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-3 text-xs text-muted">
          <Link to={`${researchPath(task.id)}?tab=experiments`} state={returnToChat}>
            独立实验 →
          </Link>
          <Link to={`${researchPath(task.id)}?tab=commits`} state={returnToChat}>
            分支与提交 →
          </Link>
          <Link to={`${researchPath(task.id)}?tab=deliveries`} state={returnToChat}>
            研发成果 →
          </Link>
        </div>
      </nav>

      {activeRun && onRunChanged && (
        <LiveRunPanel
          key={`research-live-${activeRun.id}`}
          initial={activeRun}
          variant="card"
          onChanged={onRunChanged}
          onOpenChat={onOpenChat}
          onOpenEvidence={onOpenEvidence}
        />
      )}

      {section === 'brief' && (
        <section className="rounded-2xl border border-line bg-white p-5">
          <dl className="m-0 grid gap-3.5">
            {fields.map(([label, value]) => (
              <div key={label} className="grid gap-1 sm:grid-cols-[7.5rem_minmax(0,1fr)]">
                <dt className="text-xs font-semibold text-muted">{label}</dt>
                <dd className="m-0 text-sm leading-relaxed whitespace-pre-wrap text-ink [overflow-wrap:anywhere]">
                  {value || <span className="text-xs text-[#9ca3af]">暂无</span>}
                  {label === '最新有依据结论' && supported && (
                    <button
                      type="button"
                      className="button-quiet ml-2 rounded-full text-xs text-brand"
                      onClick={() => {
                        setMapFocus(supported.id);
                        setSection('map');
                      }}
                    >
                      查看地图依据
                    </button>
                  )}
                </dd>
              </div>
            ))}
          </dl>
          {map.error && (
            <p role="status" className="mt-4 text-xs text-control">
              暂时读不到地图结论，请在研发地图重试。
            </p>
          )}
          <div className="mt-4 border-t border-line pt-4">
            <ResearchControls task={task} onChanged={onChanged} />
          </div>
        </section>
      )}

      {section === 'map' && <EmbeddedResearchMap taskId={task.id} initialNodeId={mapFocus} />}
    </div>
  );
}
