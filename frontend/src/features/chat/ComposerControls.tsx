import { Select } from '../../shared/ui/Select';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import {
  ArrowUp,
  CornerDownLeft,
  BookOpen,
  Check,
  ChevronDown,
  FlaskConical,
  GraduationCap,
  Paperclip,
  Play,
  Plus,
  ShieldCheck,
  SlidersHorizontal,
  Square,
  X,
} from 'lucide-react';
import type { Source } from '../../shared/types/types';
import { useResource } from '../../shared/api/api';
import {
  type BrowserMode,
  type BrowserSettings,
  browserSettingsPath,
  effectiveBrowserMode,
} from '../tools/browserSettings';
import { ConversationMemorySnapshot } from './ConversationMemorySnapshot';
import { KnowledgeMount, type MountProps } from './KnowledgeMount';
import { MaterialPickerDialog } from './MaterialPickerDialog';
import { ModelEffortControl, type ReasoningCapabilities } from './ModelEffortControl';

type Props = {
  conversationId?: string;
  snapshotEligible?: boolean;
  trial?: boolean;
  knowledgeMount?: MountProps;
  onManageMaterials?: () => void;
  onOrganizeKnowledge: () => void;
  composerReady: boolean;
  permission: string;
  reasoning: string;
  model?: string;
  modelEnabled?: boolean;
  settingBusy: boolean;
  changeSetting: (field: 'permission_mode' | 'reasoning_effort', value: string) => void;
  capabilities?: ReasoningCapabilities | null;
  mode: 'ask' | 'preview' | 'direct';
  setMode: (value: 'ask' | 'preview' | 'direct') => void;
  knowledgeOnly: boolean;
  browserMode?: BrowserMode;
  setBrowserMode?: (value: BrowserMode | undefined) => void;
  setKnowledgeOnly: (value: boolean) => void;
  delegation: boolean;
  setDelegation: (value: boolean) => void;
  materials: Source[];
  selected: string[];
  setSelected: (value: string[]) => void;
  disabled: boolean;
  busy: boolean;
  context: ReactNode;
  primary?: { kind: 'stop' | 'resume'; activate: () => void; disabled?: boolean };
  queueing?: boolean;
  editingQueued?: boolean;
  steer?: { activate: () => void; disabled?: boolean };
  onViewResearch?: () => void;
  researchLoading?: boolean;
  onActivateResearch?: () => void;
  onCloseResearch?: () => void;
  researchMode: boolean;
};

const permissionOptions = [
  { value: 'ask', label: '请求批准', desc: '逐次确认修改与外部副作用操作' },
  { value: 'auto_review', label: '替我审批', desc: '独立模型审查具体动作，不确定时仍询问你' },
] as const;

function PermissionControl({
  value,
  disabled,
  onChange,
}: {
  value: string;
  disabled: boolean;
  onChange: (next: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const current = permissionOptions.find((item) => item.value === value) ?? permissionOptions[0];

  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!box.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
        trigger.current?.focus();
      }
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);

  return (
    <div ref={box} className="composer-permission composer-popover-anchor relative shrink-0">
      <button
        ref={trigger}
        type="button"
        disabled={disabled}
        aria-label="执行权限"
        aria-expanded={open}
        title="请求批准：逐次确认修改操作。替我审批：独立模型审查具体动作，共享任务预算；不确定时仍询问你。"
        onClick={() => setOpen((prev) => !prev)}
        className={`inline-flex h-8 cursor-pointer items-center justify-center gap-1 rounded-full border border-line px-2.5 text-xs font-medium transition-colors disabled:opacity-50 max-md:px-2 max-md:text-[11px] max-[480px]:w-[30px] max-[480px]:p-0 ${
          open
            ? 'bg-[#f3f4f6] text-ink'
            : 'bg-transparent text-control hover:bg-[#f3f4f6] hover:text-ink'
        }`}
      >
        <ShieldCheck size={14} className="shrink-0" aria-hidden="true" />
        <span className="max-[480px]:hidden">{current.label}</span>
        <ChevronDown size={12} className="shrink-0 text-muted max-[480px]:hidden" aria-hidden="true" />
      </button>
      {open && (
        <div
          role="listbox"
          aria-label="执行权限选项"
          className="composer-popover absolute bottom-[calc(100%+10px)] left-0 z-20 grid w-[min(264px,calc(100vw-32px))] gap-0.5 rounded-2xl border border-[#e8eaed] bg-white p-1.5 shadow-[0_10px_30px_rgba(15,23,42,0.1)]"
        >
          {permissionOptions.map((item) => {
            const active = item.value === current.value;
            return (
              <button
                key={item.value}
                type="button"
                role="option"
                aria-selected={active}
                onClick={() => {
                  onChange(item.value);
                  setOpen(false);
                  trigger.current?.focus();
                }}
                className={`flex w-full cursor-pointer items-start justify-between gap-2 rounded-xl border-0 px-2.5 py-2 text-left transition-colors ${
                  active ? 'bg-[#eef5f2] text-brand' : 'bg-transparent text-ink hover:bg-[#f3f4f6]'
                }`}
              >
                <span className="min-w-0">
                  <strong className="block text-xs font-semibold">{item.label}</strong>
                  <span className="mt-0.5 block text-[11px] font-normal text-muted">
                    {item.desc}
                  </span>
                </span>
                {active && <Check size={14} className="mt-0.5 shrink-0" aria-hidden="true" />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** 常用控制常驻底栏，其余选项按需展开；收起菜单保留已选设置。 */
export function ComposerControls(props: Props) {
  const [open, setOpen] = useState(false);
  const [settings, setSettings] = useState(false);
  const [pickingMaterials, setPickingMaterials] = useState(false);
  const browser = useResource<BrowserSettings>(
    settings && props.setBrowserMode ? browserSettingsPath : null,
  );
  const defaultBrowser = effectiveBrowserMode(browser.data);
  const attachAllowed = Boolean(
    browser.data?.local_attach_enabled && browser.data.deployment?.local_attach_available,
  );
  const unavailableAttach = props.browserMode === 'attach' && !attachAllowed && !!browser.data;
  const browserMode = props.browserMode ?? defaultBrowser;
  const container = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  const menuItemClass =
    'flex w-full cursor-pointer items-center gap-2.5 rounded-lg border-0 bg-transparent px-2.5 py-2 text-left text-[13px] font-medium text-ink transition-colors hover:bg-[#f3f4f6] hover:no-underline disabled:cursor-not-allowed disabled:opacity-45';

  const openMaterials = () => {
    trigger.current?.focus();
    setOpen(false);
    setPickingMaterials(true);
  };

  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!container.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
        trigger.current?.focus();
      }
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);

  return (
    <>
      {props.selected.length > 0 && (
        <div className="composer-attachments mb-1.5 flex flex-wrap gap-1.5" aria-label="已关联材料">
          <button
            type="button"
            onClick={openMaterials}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-line bg-canvas px-2.5 py-1 text-xs font-medium text-control transition-colors hover:bg-[#eceef0] hover:text-ink"
          >
            <Paperclip size={13} aria-hidden="true" /> {props.selected.length} 份材料
          </button>
        </div>
      )}

      <div className="composer-toolbar mt-1.5 flex flex-nowrap items-center justify-between gap-1.5 max-md:gap-[3px]">
        <div className="composer-toolbar-left flex min-w-0 items-center gap-1.5 max-md:gap-[3px]">
          <div ref={container} className="composer-menu composer-popover-anchor relative shrink-0">
            <Button
              ref={trigger}
              type="button"
              className={`quiet button-quiet icon-button size-8 shrink-0 rounded-full border-line p-1.5 text-control hover:bg-[#f3f4f6] hover:text-ink max-md:h-8 max-md:w-[30px] ${
                open ? 'bg-[#f3f4f6] text-ink' : 'bg-transparent'
              }`}
              aria-label="更多设置与材料"
              aria-expanded={open}
              aria-controls="composer-extra-options"
              onClick={() => setOpen(!open)}
            >
              <Plus size={18} strokeWidth={1.9} />
            </Button>

            {open && (
              <div
                id="composer-extra-options"
                className="composer-popover absolute bottom-[calc(100%+10px)] left-0 z-20 grid w-[min(328px,calc(100vw-32px))] gap-0.5 rounded-2xl border border-[#e8eaed] bg-white p-1.5 shadow-[0_10px_30px_rgba(15,23,42,0.09)]"
                role="region"
                aria-label="更多设置与材料"
              >
                <div className="px-2.5 pt-1.5 pb-1 text-[11px] font-medium text-muted">添加</div>
                <button
                  type="button"
                  className={menuItemClass}
                  aria-label="文件和文件夹"
                  onClick={openMaterials}
                >
                  <Paperclip size={15} className="shrink-0 text-control" aria-hidden="true" />
                  <span className="shrink-0">文件和文件夹</span>
                  <span className="truncate text-xs font-normal text-muted" aria-hidden="true">
                    选择或就地导入材料
                  </span>
                </button>
                <button
                  type="button"
                  className={menuItemClass}
                  aria-label="整理成知识"
                  disabled={!props.composerReady}
                  onClick={() => {
                    setOpen(false);
                    props.onOrganizeKnowledge();
                  }}
                >
                  <BookOpen size={15} className="shrink-0 text-control" aria-hidden="true" />
                  <span className="shrink-0">整理成知识</span>
                  <span className="truncate text-xs font-normal text-muted" aria-hidden="true">
                    将讨论提炼为知识草稿
                  </span>
                </button>
                <Link
                  className={menuItemClass}
                  aria-label="建立学习任务"
                  to={
                    props.conversationId
                      ? `/learning?conversation_id=${encodeURIComponent(props.conversationId)}`
                      : '/learning'
                  }
                  onClick={() => setOpen(false)}
                >
                  <GraduationCap size={15} className="shrink-0 text-control" aria-hidden="true" />
                  <span className="shrink-0">建立学习任务</span>
                  <span className="truncate text-xs font-normal text-muted" aria-hidden="true">
                    按专题梳理与巩固
                  </span>
                </Link>

                <div className="px-2.5 pt-2 pb-1 text-[11px] font-medium text-muted">模式与设置</div>
                {props.onViewResearch && (
                  <button
                    type="button"
                    className={menuItemClass}
                    aria-label="查看研发简报"
                    onClick={() => {
                      trigger.current?.focus();
                      setOpen(false);
                      props.onViewResearch?.();
                    }}
                  >
                    <FlaskConical size={15} className="shrink-0 text-control" aria-hidden="true" />
                    <span className="shrink-0">查看研发简报</span>
                    <span className="truncate text-xs font-normal text-muted" aria-hidden="true">
                      展开本会话研发面板
                    </span>
                  </button>
                )}
                {props.onActivateResearch && (
                  <button
                    type="button"
                    className={menuItemClass}
                    aria-label="研发模式"
                    disabled={props.researchLoading}
                    onClick={() => {
                      setOpen(false);
                      props.onActivateResearch?.();
                    }}
                  >
                    <FlaskConical size={15} className="shrink-0 text-control" aria-hidden="true" />
                    <span className="shrink-0">研发模式</span>
                    <span className="truncate text-xs font-normal text-muted" aria-hidden="true">
                      以研究目标启动深度调研
                    </span>
                  </button>
                )}
                <button
                  type="button"
                  className={menuItemClass}
                  aria-label="本次任务设置"
                  onClick={() => {
                    trigger.current?.focus();
                    setOpen(false);
                    setSettings(true);
                  }}
                >
                  <SlidersHorizontal size={15} className="shrink-0 text-control" aria-hidden="true" />
                  <span className="shrink-0">本次任务设置</span>
                  <span className="truncate text-xs font-normal text-muted" aria-hidden="true">
                    知识变更、浏览器与记忆快照
                  </span>
                </button>
              </div>
            )}

            {settings && (
              <Dialog
                title="本次任务设置"
                onClose={() => setSettings(false)}
                footer={
                  <Button type="button" className="rounded-full" onClick={() => setSettings(false)}>
                    完成
                  </Button>
                }
              >
                <div className="grid gap-3.5">
                  <div>
                    <span className="mb-1.5 block text-xs font-semibold text-muted">知识变更</span>
                    <div
                      role="radiogroup"
                      aria-label="知识变更"
                      className="grid grid-cols-3 gap-1 rounded-full border border-line bg-[#f3f4f6] p-1"
                    >
                      {(
                        [
                          ['ask', '需要时询问'],
                          ['preview', '先看草稿'],
                          ['direct', '本次直接保存'],
                        ] as const
                      ).map(([value, label]) => (
                        <button
                          key={value}
                          type="button"
                          role="radio"
                          aria-checked={props.mode === value}
                          onClick={() => props.setMode(value)}
                          className={`cursor-pointer rounded-full border-0 px-2 py-1.5 text-xs font-medium transition-colors ${
                            props.mode === value
                              ? 'bg-white text-brand shadow-[0_1px_2px_rgba(15,23,42,0.08)]'
                              : 'bg-transparent text-control hover:text-ink'
                          }`}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="grid gap-2">
                    <label className="check m-0 flex-row items-center justify-between gap-3 rounded-xl border border-[#eef0f2] bg-[#fcfcfd] px-3 py-2.5 font-normal">
                      <span className="min-w-0">
                        <strong className="block text-xs font-semibold text-ink">仅使用知识库</strong>
                        <span className="block text-[11px] text-muted">
                          开启后暂停联网搜索与动态浏览器取证
                        </span>
                      </span>
                      <input
                        type="checkbox"
                        aria-label="仅使用知识库"
                        checked={props.knowledgeOnly}
                        onChange={(e) => props.setKnowledgeOnly(e.target.checked)}
                      />
                    </label>
                    <label className="check m-0 flex-row items-center justify-between gap-3 rounded-xl border border-[#eef0f2] bg-[#fcfcfd] px-3 py-2.5 font-normal">
                      <span className="min-w-0">
                        <strong className="block text-xs font-semibold text-ink">
                          允许子Agent分工
                        </strong>
                        <span className="block text-[11px] text-muted">
                          复杂多源调研可委派只读子角色并行检索
                        </span>
                      </span>
                      <input
                        type="checkbox"
                        aria-label="允许子Agent分工"
                        checked={props.delegation}
                        onChange={(e) => props.setDelegation(e.target.checked)}
                      />
                    </label>
                  </div>

                  {props.setBrowserMode && (
                    <div className="min-w-0 rounded-xl border border-[#eef0f2] bg-canvas p-3">
                      <label className="m-0 text-xs font-semibold text-ink">
                        动态浏览器取证（本次任务）
                        <Select
                          aria-label="本次任务浏览器模式"
                          className="mt-1.5 rounded-xl"
                          value={browserMode}
                          disabled={
                            props.knowledgeOnly ||
                            props.trial ||
                            (!browser.data?.deployment?.browser_enabled && !unavailableAttach)
                          }
                          onValueChange={(nextValue) => {
                            const value = nextValue as BrowserMode;
                            props.setBrowserMode?.(value);
                          }}
                        >
                          <Select.Option value="launch">
                            容器隔离浏览器{defaultBrowser === 'launch' ? '（默认）' : ''}
                          </Select.Option>
                          {unavailableAttach && (
                            <Select.Option value="attach" disabled>
                              本机浏览器已停用，请重新选择
                            </Select.Option>
                          )}
                          {attachAllowed && (
                            <Select.Option value="attach">
                              本机可见浏览器 · CDP{defaultBrowser === 'attach' ? '（默认）' : ''}
                            </Select.Option>
                          )}
                        </Select>
                      </label>
                      {(props.knowledgeOnly ||
                        props.trial ||
                        !browser.data?.deployment?.browser_enabled) && (
                        <p className="mt-2 mb-0 text-xs text-muted">
                          {props.knowledgeOnly
                            ? '仅知识库模式下暂停联网和动态浏览器取证。'
                            : props.trial
                              ? '试用案例使用固定材料。'
                              : browser.loading
                                ? '正在读取部署状态…'
                                : '当前部署未启用动态浏览器取证。'}
                        </p>
                      )}
                    </div>
                  )}

                  {props.conversationId && (
                    <div className="flex justify-end">
                      <Link
                        className="text-xs font-medium text-brand hover:underline"
                        to={`/tools?conversation_id=${props.conversationId}#execution-rules`}
                      >
                        命令规则 ↗
                      </Link>
                    </div>
                  )}
                </div>

                <ConversationMemorySnapshot
                  key={props.conversationId}
                  conversationId={props.conversationId}
                  enabled={props.snapshotEligible ?? Boolean(props.conversationId)}
                  trial={props.trial}
                />
              </Dialog>
            )}

            {pickingMaterials && (
              <MaterialPickerDialog
                conversationId={props.conversationId}
                materials={props.materials}
                initialSelected={props.selected}
                composerReady={props.composerReady}
                busy={props.busy}
                onApply={(next) => props.setSelected(next)}
                onClose={() => setPickingMaterials(false)}
              />
            )}
          </div>

          {props.knowledgeMount && <KnowledgeMount {...props.knowledgeMount} />}

          <PermissionControl
            value={props.permission}
            disabled={props.settingBusy}
            onChange={(next) => props.changeSetting('permission_mode', next)}
          />

          {props.researchMode && (
            <Button
              type="button"
              className="button-quiet rounded-full bg-[#eef5f2] px-2.5 text-xs text-brand hover:bg-[#e2efe9]"
              aria-label="关闭研发模式"
              onClick={props.onCloseResearch}
            >
              <span className="max-[480px]:hidden">研发模式</span> <X size={13} />
            </Button>
          )}
        </div>

        <div className="composer-toolbar-right ml-auto flex min-w-0 shrink-0 items-center justify-end gap-1.5 max-md:gap-[3px]">
          {props.context}

          <ModelEffortControl
            model={props.model}
            modelEnabled={props.modelEnabled}
            reasoning={props.reasoning}
            capabilities={props.capabilities}
            disabled={props.settingBusy}
            onChangeReasoning={(value) => props.changeSetting('reasoning_effort', value)}
          />

          {props.steer && <Button type="button" variant="secondary" compact
            className="h-8 shrink-0 rounded-full px-2.5 text-xs text-brand max-md:px-1.5 max-[480px]:size-[30px] max-[480px]:justify-center max-[480px]:p-0"
            aria-label="插话引导当前任务" title="插话引导（Alt+Enter）" disabled={props.steer.disabled}
            onClick={props.steer.activate}><CornerDownLeft size={14} aria-hidden="true" /><span className="max-[480px]:hidden">插话</span></Button>}
          {props.primary ? <Button type="button"
            className={`icon-button size-8 shrink-0 rounded-full p-1.5 ${props.primary.kind === 'stop' ? 'border-[#f3c8c4]! bg-[#fdf2f2]! text-[#a03e36]!' : ''}`}
            disabled={props.primary.disabled} onClick={props.primary.activate}
            aria-label={props.primary.kind === 'stop' ? '停止当前任务' : '继续任务'}
            title={props.primary.kind === 'stop' ? '立即停止当前任务' : '从检查点继续任务'}>
            {props.primary.kind === 'stop' ? <Square size={13} fill="currentColor" aria-hidden="true" /> : <Play size={15} fill="currentColor" aria-hidden="true" />}
          </Button> : <Button
            className="send icon-button size-8 shrink-0 rounded-full p-1.5"
            disabled={props.disabled}
            type="submit"
            aria-label={props.editingQueued ? '保存排队修改' : props.researchMode ? '开始研发' : props.queueing ? '加入排队' : '发送'}
            title={props.busy ? '提交中…' : props.queueing ? 'Enter 加入排队' : 'Enter 发送，Shift + Enter 换行'}
          >
            {props.editingQueued ? <Check size={17} /> : <ArrowUp size={18} strokeWidth={2.2} />}
          </Button>}
        </div>
      </div>
    </>
  );
}
