import { useEffect, useId, useRef, useState } from 'react';
import { Check, ChevronDown, Folder, FolderPlus, FolderX } from 'lucide-react';
import type { ConversationProject } from '../../shared/types/types';
import { ConversationProjectDialog } from './ConversationProjectDialog';

const optionClass = 'flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-[#f3f4f6]';

/** 只管理托盘弹层与焦点，草稿与已有会话分别由各自的写入路径保存。 */
export function ComposerProjectPicker({ projectId, projects, disabled, onSelect, onCreated }: {
  projectId: string | null;
  projects: ConversationProject[];
  disabled: boolean;
  onSelect: (id: string | null) => void;
  onCreated: (project: ConversationProject) => void;
}) {
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const popup = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const current = projects.find((project) => project.id === projectId);
  const label = current?.name ?? (projectId ? '所属项目' : '不关联项目');

  useEffect(() => {
    if (!open) return;
    function outside(event: PointerEvent) {
      if (!popup.current?.contains(event.target as Node)) setOpen(false);
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape') return;
      setOpen(false);
      trigger.current?.focus();
    }
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);

  function closePopup() {
    setOpen(false);
    trigger.current?.focus();
  }

  function select(id: string | null) {
    closePopup();
    if (id !== projectId) onSelect(id);
  }

  return (
    <div ref={popup} className="relative min-w-0 shrink-0">
      <button ref={trigger} type="button" aria-label={`项目归属 · ${label}`} aria-expanded={open}
        aria-controls={open ? listId : undefined} disabled={disabled}
        className="inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-lg px-2 py-1 text-xs font-medium text-ink hover:bg-[#e8eaed] disabled:opacity-50"
        onClick={() => setOpen((value) => !value)}>
        <Folder size={14} strokeWidth={1.75} className="shrink-0 text-control" aria-hidden="true" />
        <span className="max-w-[160px] truncate max-md:max-w-[115px]">{label}</span>
        <ChevronDown size={12} strokeWidth={1.75} className="shrink-0 text-muted" aria-hidden="true" />
      </button>
      {open && <div id={listId} role="group" aria-label="选择项目"
        className="absolute bottom-[calc(100%+8px)] left-0 z-30 w-60 max-w-[calc(100vw_-_40px)] rounded-2xl border border-line bg-white p-1.5 text-xs shadow-[0_12px_32px_rgba(15,23,42,0.12)]">
        <div className="max-h-52 overflow-y-auto">
          {projects.map((project) => (
            <button key={project.id} type="button" aria-pressed={project.id === projectId}
              className={`${optionClass} ${project.id === projectId ? 'bg-[#eef5f2] font-medium text-brand' : 'text-ink'}`}
              onClick={() => select(project.id)}>
              <Folder size={14} strokeWidth={1.75} className="shrink-0" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">{project.name}</span>
              {project.id === projectId && <Check size={14} strokeWidth={1.75} aria-hidden="true" />}
            </button>
          ))}
        </div>
        {projects.length > 0 && <div className="my-1 h-px bg-[#f1f3f5]" />}
        <button type="button" className={`${optionClass} text-ink`} onClick={() => { closePopup(); setCreating(true); }}>
          <FolderPlus size={14} strokeWidth={1.75} className="text-control" aria-hidden="true" /> 新建项目
        </button>
        <button type="button" className={`${optionClass} text-control`} aria-pressed={!projectId} onClick={() => select(null)}>
          <FolderX size={14} strokeWidth={1.75} aria-hidden="true" />
          <span className="flex-1">不关联项目</span>
          {!projectId && <Check size={14} strokeWidth={1.75} aria-hidden="true" />}
        </button>
      </div>}
      {creating && <ConversationProjectDialog onClose={() => setCreating(false)} onSaved={(project) => {
        setCreating(false);
        onCreated(project);
      }} />}
    </div>
  );
}
