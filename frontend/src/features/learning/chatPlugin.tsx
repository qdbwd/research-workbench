import { BookOpen, Check, ChevronDown, ExternalLink, X } from 'lucide-react';
import { Link, useSearchParams } from 'react-router-dom';
import { useResource } from '../../shared/api/api';
import { Button } from '../../shared/ui/Button';
import { useEffect, useRef, useState } from 'react';
import type { ComposerAddon } from '../chat/ComposerControls';
import type { ComposerSession, ComposerState } from '../chat/drafts/session';
import type { DraftData } from '../chat/drafts/store';
import type { LearningTask } from './LearningPage';

const policies = [
  { value: 'preview', label: '先看草稿（推荐）', description: '生成草稿供你审阅' },
  { value: 'ask', label: '需要时询问', description: '变更正式知识前征询意见' },
  { value: 'direct', label: '本次直接保存', description: '无结构性影响时经发布校验保存' },
] satisfies { value: DraftData['mode']; label: string; description: string }[];

function PublicationPolicyMenu({ value, onChange }: { value: DraftData['mode']; onChange: (mode: DraftData['mode']) => void }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    box.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus();
    const outside = (event: PointerEvent) => {
      if (!box.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);
  function close() {
    setOpen(false);
    trigger.current?.focus();
  }
  const current = policies.find((policy) => policy.value === value);
  return <div ref={box} className="composer-popover-anchor relative">
    <Button ref={trigger} type="button" variant="secondary" compact aria-label="知识变更确认策略"
      aria-haspopup="menu" aria-expanded={open} className="!h-[26px] rounded-full !px-2 text-[11.5px]"
      onClick={() => setOpen(!open)}>{current?.label.replace('（推荐）', '')} <ChevronDown size={12} /></Button>
    {open && <div role="menu" aria-label="知识变更确认策略"
      className="composer-popover absolute right-0 bottom-[calc(100%+8px)] z-30 w-[248px] rounded-2xl border border-line bg-white p-1.5 shadow-[0_12px_32px_rgba(15,23,42,0.11)]"
      onKeyDown={(event) => {
        if (event.key === 'Escape') { event.preventDefault(); close(); return; }
        if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const items = Array.from(event.currentTarget.querySelectorAll('button'));
        const index = items.indexOf(event.target as HTMLButtonElement);
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
          : (index + items.length + (event.key === 'ArrowDown' ? 1 : -1)) % items.length;
        items[next]?.focus();
      }}>
      {policies.map((policy) => <button key={policy.value} type="button" role="menuitemradio"
        aria-checked={value === policy.value} className={`flex w-full items-center justify-between gap-2 rounded-[9px] px-2.5 py-2 text-left hover:bg-canvas ${value === policy.value ? 'bg-[#eef5f2] text-brand' : 'text-ink'}`}
        onClick={() => { onChange(policy.value); close(); }}>
        <span><strong className="block text-xs font-medium">{policy.label}</strong>
          <span className="block text-[11px] text-muted">{policy.description}</span></span>
        {value === policy.value && <Check className="shrink-0" size={14} />}
      </button>)}
    </div>}
  </div>;
}

export function useLearningChat(conversationId: string | undefined, revision: string, state: ComposerState, session: ComposerSession) {
  const [params, setParams] = useSearchParams();
  useEffect(() => {
    if (conversationId || params.get('mode') !== 'learning' || !state.ready || state.record?.pending || state.record?.deleted) return;
    if (!state.data.knowledgeMode) session.edit({ knowledgeMode: true, mode: 'preview', researchMode: undefined });
    const next = new URLSearchParams(params);
    next.delete('mode');
    setParams(next, { replace: true });
  }, [conversationId, params, session, setParams, state.data.knowledgeMode, state.ready, state.record]);
  const base = '/learning' + (conversationId ? '?conversation_id=' + encodeURIComponent(conversationId) : '');
  const tasks = useResource<LearningTask[]>(conversationId && state.data.knowledgeMode
    ? '/api/learning-tasks?conversation_id=' + encodeURIComponent(conversationId) : null, revision);
  const active = tasks.data?.find((task) => task.selected && task.status === 'active');
  const menu: ComposerAddon = {
    label: '知识与学习', description: '整理入库、专题梳理与学习巩固', icon: BookOpen,
    disabled: !state.ready || Boolean(state.record?.pending || state.record?.deleted),
    activate: () => {
      if (!state.data.knowledgeMode) session.edit({ knowledgeMode: true, mode: 'preview', researchMode: undefined });
    },
  };
  const topBannerSlot = state.data.knowledgeMode && (
    <section aria-label="知识与学习" className="flex w-full min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1.5 py-0.5 text-xs">
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        <span className="size-2 shrink-0 rounded-full bg-brand" />
        <strong className="min-w-0 truncate">{active?.title || '知识与学习'}</strong>
        {active && <span className="shrink-0 text-[11px] text-muted">
          {active.units.filter((unit) => unit.status === 'published').length}/{active.units.length} 单元
          {typeof active.memory_count === 'number' ? ` · ${active.memory_count} 条记忆` : ''}
        </span>}
      </div>
      <div className="ml-auto flex min-w-0 flex-wrap items-center gap-[5px]">
        <PublicationPolicyMenu value={state.data.mode} onChange={(mode) => session.edit({ mode })} />
        <Link className="button button-secondary button-compact !h-[26px] rounded-full !px-2 text-[11.5px]"
          to={active ? '/learning/' + encodeURIComponent(active.id) : base}>学习页 <ExternalLink size={12} /></Link>
        <Button type="button" variant="secondary" compact className="size-[26px] !rounded-full !p-0"
          aria-label="退出知识与学习" onClick={() => session.edit({ knowledgeMode: undefined, mode: 'ask' })}><X size={13} /></Button>
      </div>
    </section>
  );
  return { menu, topBannerSlot };
}
