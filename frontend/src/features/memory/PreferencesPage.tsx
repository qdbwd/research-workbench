import { MoreActions } from '../../shared/ui/ActionDisclosure';
import { Check, Plus, RotateCcw, Trash2, UserRound } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ApiError, api, messageOf, send, useResource } from '../../shared/api/api';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { Select } from '../../shared/ui/Select';
import { StatusPill } from '../../shared/ui/StatusPill';
import { ErrorBox, Loading } from '../../shared/ui/components';
import { DetailDialog } from '../../shared/ui/Workbench';
import { useWorkspace } from '../../shared/state/workspace';
import { CuratorPanel } from '../evolution/CuratorPanel';
import {
  EvolutionSettingsDialog, ManualReviewDialog, type EvolutionSettings,
} from '../evolution/EvolutionDialogs';
import {
  LearningJourneyList, PendingCount, TimelineEmpty, evolutionTabClass, useEvolutionChanges,
} from '../evolution/LearningJourneyList';
import {
  ProtectionControls, type ProtectionLevel,
} from '../evolution/ProtectionControls';
import { SlotCapacityBar, slotLabels, type MemorySlot } from '../evolution/SlotCapacityBar';
import { CategoryManager, CategorySelect, type MemoryCategory } from './MemoryCategories';

type Preference = {
  id: string;
  revision: number;
  content: string;
  scope: 'global' | 'topic';
  topic: string;
  status: 'active' | 'pending' | 'inactive' | 'deleted';
  category?: string;
  memory_slot?: MemorySlot;
  protection_level?: ProtectionLevel;
  display_category_id?: string | null;
  classification?: { status: string; source: string; error?: string; run_id?: string };
  needs_review?: boolean;
  trashed_at?: string | null;
  source: {
    kind: string;
    quote?: string;
    conversation_id?: string;
    merged_from?: { id: string; before_revision: number }[];
  };
  evidence?: { id: string; quote: string; context_key?: string }[];
};

const statusLabel = { active: '已生效', pending: '待确认', inactive: '已停用', deleted: '回收站' };
const statusTone = { active: 'success', pending: 'warning', inactive: 'neutral', deleted: 'danger' } as const;

function remainingTrashDays(trashedAt?: string | null): number {
  if (!trashedAt) return 30;
  const parsed = Date.parse(trashedAt);
  if (Number.isNaN(parsed)) return 30;
  const remainingMs = 30 * 86_400_000 - Math.max(0, Date.now() - parsed);
  return Math.max(0, Math.min(30, Math.ceil(remainingMs / 86_400_000)));
}
const categoryLabel: Record<string, string> = {
  preference: '表达偏好', background: '用户背景', behavior: '协作习惯',
  cognitive: '思考与学习习惯', goal: '持续目标', correction: '明确纠正',
};
const sourceLabels: Record<string, string> = {
  manual: '手动设置', explicit: '用户明确表达', inferred: '根据对话推测', evolution_review: '后台复盘',
};
const readerCategories = new Set(['preference', 'behavior', 'cognitive', 'correction']);
const displayId = (row: Preference) => row.display_category_id === undefined
  ? 'memory-category-' + (row.category ?? 'preference') : (row.display_category_id ?? '');
const slotOf = (row: Preference) => row.memory_slot ?? 'user';
const mergeable = (row: Preference) =>
  ['active', 'pending'].includes(row.status) && row.protection_level !== 'locked';
const compatible = (row: Preference, other: Preference) =>
  (row.category ?? 'preference') === (other.category ?? 'preference')
  && slotOf(row) === slotOf(other) && row.scope === other.scope && row.topic === other.topic;

const classificationMessage: Record<string, string> = {
  model_disabled: '模型调用已关闭，原文已保存。可点「编辑」手动选类别，或启用模型后重试。',
  request_failed: '分类请求未成功，原文已保存。',
  invalid_result: '分类结果无效，原文已保存。',
  catalog_changed: '类别目录已变化，本次分类未应用。',
  model_changed: '模型配置已变化，请重新分类。',
};
const fieldClass = 'm-0 min-w-0 gap-[5px] text-xs font-medium text-control';
const inputClass = 'h-8 px-2.5 py-0 text-[13px]';
const textareaClass = 'min-h-[82px] px-2.5 py-2 text-[13px] leading-relaxed';
const compactSelect = 'w-full [&>button]:min-h-8 [&>button]:rounded-lg [&>button]:py-1';
const quiet = 'button-quiet min-h-8';
const rowLink = 'button button-secondary button-compact min-h-8';
const warningBar = 'flex flex-wrap items-center justify-between gap-2 rounded-md border-l-[3px] border-[#c0a76b] bg-[#fef3c7] px-3 py-2 text-[12.5px] text-[#6b5218]';

function draftOf(row: Preference) {
  return {
    content: row.content, scope: row.scope, topic: row.topic,
    memory_slot: slotOf(row), display_category_id: displayId(row) || null,
  };
}

/** 草稿以开始编辑时的修订为基准。后台刷新只更新阅读态，不替换未保存输入。 */
function PreferenceCard({
  row: incoming, rows, categories, onChanged, editing, onEdit, tracing, onTrace,
  selected, mergeDisabled, onSelect,
}: {
  row: Preference;
  rows: Preference[];
  categories: MemoryCategory[];
  onChanged: () => void;
  editing: boolean;
  onEdit: (open: boolean) => void;
  tracing: boolean;
  onTrace: () => void;
  selected: boolean;
  mergeDisabled: boolean;
  onSelect: (selected: boolean) => void;
}) {
  const [base, setBase] = useState(incoming);
  const [draft, setDraft] = useState(() => draftOf(incoming));
  const [replace, setReplace] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  const [confirmPurge, setConfirmPurge] = useState(false);
  const writing = useRef(false);
  const editorId = useId();
  const traceId = useId();

  const original = draftOf(base);
  const patch = Object.fromEntries(
    Object.entries(draft).filter(([key, value]) => original[key as keyof typeof original] !== value),
  );
  const dirty = Object.keys(patch).length > 0;
  const row = incoming.revision >= base.revision ? incoming : base;
  const superseded = row.revision !== base.revision;
  const protection = row.protection_level ?? 'normal';
  const locked = protection === 'locked';
  const currentSlot = slotOf(row);
  const disabled = busy || dirty || conflict;
  const feedsReader = row.status === 'active' && currentSlot === 'user'
    && readerCategories.has(row.category ?? '');
  const path = '/api/memories/' + row.id;
  const history = useResource<Preference[]>(tracing ? path + '/history' : null, row.revision);
  const evidence = useResource<Preference>(tracing ? path : null, row.revision);
  const candidates = rows.filter(item => item.id !== row.id && item.status === 'active'
    && item.protection_level !== 'locked' && slotOf(item) === currentSlot);
  const replacement = candidates.find(item => item.id === replace);

  if (superseded && !dirty && !conflict) {
    setBase(row);
    setDraft(draftOf(row));
  }

  function setFailure(failure: unknown) {
    setError(messageOf(failure));
    if (failure instanceof ApiError && failure.status === 409) setConflict(true);
  }

  function accept(latest: Preference) {
    setBase(latest);
    setDraft(draftOf(latest));
    setError('');
    setConflict(false);
  }

  function edit(next: Partial<typeof draft>) {
    setDraft(previous => ({ ...previous, ...next }));
    if (selected) onSelect(false);
  }

  async function write(body: Record<string, unknown>, action?: string, closeEditor = false) {
    if (writing.current) return;
    writing.current = true;
    setBusy(true);
    setError('');
    try {
      const payload = { expected_revision: base.revision, ...body };
      if (action) {
        await send(path + '/' + action, payload);
      } else {
        accept(await send<Preference>(path, payload, 'PATCH'));
      }
      if (closeEditor) onEdit(false);
      onChanged();
    } catch (failure) {
      setFailure(failure);
    } finally {
      setBusy(false);
      writing.current = false;
    }
  }

  async function reload() {
    if (writing.current) return;
    writing.current = true;
    setBusy(true);
    try {
      accept(await api<Preference>(path));
      setReplace('');
      onChanged();
    } catch (failure) {
      setFailure(failure);
    } finally {
      writing.current = false;
      setBusy(false);
    }
  }

  async function purge() {
    if (writing.current) return;
    writing.current = true;
    setBusy(true);
    setError('');
    try {
      await send(`${path}/purge?expected_revision=${base.revision}`, undefined, 'DELETE');
      setConfirmPurge(false);
      onChanged();
    } catch (failure) {
      setFailure(failure);
    } finally {
      setBusy(false);
      writing.current = false;
    }
  }

  function toggleEditor() {
    if (editing && !conflict) accept(row);
    onEdit(!editing);
  }

  return (
    <article className={'min-w-0 rounded-xl border bg-white px-[18px] py-[15px] transition-colors [overflow-wrap:anywhere] '
      + (selected || editing ? 'border-brand' : row.status === 'pending' ? 'border-[#fde68a]' : 'border-line')}>
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5 [&>span]:max-w-full [&>span]:whitespace-normal">
          {mergeable(row) && <button type="button" role="checkbox" aria-checked={selected}
            aria-label={'选择合并 ' + row.id} aria-describedby={mergeDisabled && !selected ? 'merge-'+row.id : undefined}
            title={mergeDisabled ? '只可选择用途、槽位、范围和主题兼容的记录，单次最多 10 条' : undefined}
            disabled={disabled || (!selected && mergeDisabled)} onClick={() => onSelect(!selected)}
            className="merge-hit group mr-0.5 grid size-[17px] shrink-0 cursor-pointer place-items-center border-0 bg-transparent p-0 disabled:cursor-not-allowed disabled:opacity-50">
            <span aria-hidden="true" className="grid size-[17px] place-items-center rounded-[5px] border border-[#d1d5db] bg-white text-white group-hover:border-brand group-aria-checked:border-brand group-aria-checked:bg-brand">
            {selected && <Check size={11} strokeWidth={3} aria-hidden="true" />}</span>
          </button>}
          {mergeDisabled && !selected && mergeable(row) && <small id={'merge-'+row.id} className="text-muted">只可选择兼容的记忆，单次最多 10 条。</small>}
          <StatusPill square>{categories.find(item => item.id === displayId(row))?.name
            ?? (row.display_category_id === undefined ? categoryLabel[row.category ?? 'preference'] : '未分类')}</StatusPill>
          {row.status === 'deleted' ? (
            <StatusPill tone="danger">
              {remainingTrashDays(row.trashed_at) > 0
                ? `回收站 · 剩余 ${remainingTrashDays(row.trashed_at)} 天自动清除`
                : '回收站 · 即将自动清除'}
            </StatusPill>
          ) : (
            <StatusPill tone={statusTone[row.status]}>{statusLabel[row.status]}</StatusPill>
          )}

        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {protection && protection !== 'normal' && <span className="text-xs text-control">{locked ? '已锁定' : '已固定'}</span>}
          <span className="text-xs text-muted">r{row.revision}</span>
          {row.status !== 'deleted' && <Button type="button" variant="secondary" compact className="min-h-8"
            aria-expanded={editing} aria-controls={editorId} disabled={locked || busy}
            title={locked ? '请先解锁后再编辑' : undefined} onClick={toggleEditor}>
            {editing ? '收起编辑' : '编辑'}
          </Button>}
          <Button type="button" variant="secondary" compact className={quiet}
            aria-expanded={tracing} aria-controls={traceId} onClick={onTrace}>
            {tracing ? '收起溯源' : '来源与修订'}
          </Button>
        </div>
      </div>

      <p className={'mt-0 mb-2.5 whitespace-pre-wrap text-[14.5px] leading-[1.7] ' + (row.status === 'deleted' ? 'text-muted' : '')}>{row.content}</p>
      {row.source.quote && <blockquote className="mt-0 mb-2.5 rounded-lg border border-line border-l-[3px] border-l-brand bg-canvas px-3 py-[7px] text-[12.5px] text-control">
        原话依据：「{row.source.quote}」
      </blockquote>}
      <div className="mb-2.5 flex flex-wrap items-center gap-1.5 [&>span]:max-w-full [&>span]:whitespace-normal">
        <span className="text-xs text-muted">{slotLabels[currentSlot]} · {row.scope === 'global' ? '适用范围：全局' : '适用主题：' + row.topic}</span>
        {feedsReader && <Link to="/learning?tab=profiles" className="inline-flex items-center max-md:min-h-9 max-md:px-2.5 rounded-full border border-[#cde0d8] bg-[#eef5f2] px-2 py-0.5 text-[11px] font-medium text-brand hover:bg-[#dff0e8]">
          {row.scope === 'global' ? '自动注入读者画像' : '按主题注入读者画像'} ↗
        </Link>}
        {currentSlot === 'system' && row.status === 'active' && <span className="text-xs text-muted">仅 Agent 系统经验（不注入读者画像）</span>}
      </div>
      {row.needs_review && <div className={warningBar + ' mb-2.5'}>
        这条背景或目标已有一段时间未确认，请检查是否仍然适用。
      </div>}
      {locked && <p id={'lock-'+row.id} className="mt-0 mb-2.5 rounded-lg border border-[#f5c2c0] bg-[#fef2f2] px-[11px] py-[7px] text-[12.5px] text-danger">
        {row.status === 'deleted' ? '请先点击「恢复为有效」并在有效列表解除锁定后再彻底删除。' : '已锁定保护，后台复盘与人工编辑均不可改写；请先解锁记忆。'}
      </p>}
      {row.classification?.status === 'pending' && <div role="status"
        className="mb-2.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-canvas px-3 py-2 text-[12.5px] text-control">
        <span>原文已保存，正在等待自动分类结果…</span>
        {row.classification.run_id && <Link className={rowLink} to={'/runs/' + row.classification.run_id}>查看分类任务 ↗</Link>}
      </div>}
      {row.classification && row.classification.status !== 'pending' && !row.display_category_id
        && row.status !== 'deleted' && <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-canvas px-3 py-2 text-[12.5px] text-control">
        <span>{classificationMessage[row.classification.error ?? ''] ?? '分类未完成，原文已保存。'}</span>
        {['paused', 'interrupted'].includes(row.classification.status) && row.classification.run_id
          ? <Link className={rowLink} to={'/runs/' + row.classification.run_id}>分类已暂停，查看任务 ↗</Link>
          : <Button type="button" variant="secondary" compact className="min-h-8"
            disabled={disabled || locked} onClick={() => void write({ request_key: crypto.randomUUID() }, 'classify')}>
            重新分类
          </Button>}
      </div>}
      {row.status === 'pending' && <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2.5 rounded-[10px] border border-[#fde68a] bg-[#fef3c7]/35 px-3 py-2.5">
        <span className="text-[12.5px] font-medium text-[#b45309]">待人工确认生效</span>
        <div className="flex min-w-0 flex-[1_1_280px] items-center justify-end gap-2">
          <Select aria-label="确认时取代" className="min-w-0 flex-1 md:max-w-[260px] [&>button]:min-h-8 [&>button]:py-1"
            value={replacement?.id ?? ''} disabled={disabled || locked} onValueChange={setReplace}
            valueLabel={'取代：' + (replacement ? replacement.content.slice(0, 26) : '不取代其他记忆')}>
            <Select.Option value="">不取代其他记忆</Select.Option>
            {candidates.map(item => <Select.Option key={item.id} value={item.id}>{item.content.slice(0, 70)}</Select.Option>)}
          </Select>
          <Button type="button" compact className="min-h-8" disabled={disabled || locked}
            onClick={() => void write({ status: 'active', ...(replacement ? { supersedes_id: replacement.id } : {}) })}>
            确认生效
          </Button>
        </div>
      </div>}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-dashed border-line pt-[9px] text-xs text-muted">
        <span>来源：{sourceLabels[row.source.kind] ?? row.source.kind}
          {row.source.conversation_id && <> · <Link to={'/chat/' + row.source.conversation_id}>原对话 ↗</Link></>}
        </span>
        <div className="flex flex-wrap items-center gap-1.5">
          {row.status !== 'deleted' && <MoreActions>
          {row.source.merged_from && row.status === 'active' && <Button type="button" variant="secondary" compact
            className="min-h-8" disabled={disabled || locked} onClick={() => void write({}, 'undo-merge')}>撤销合并</Button>}
          {<ProtectionControls noun="记忆" level={protection} compact showModeLabels
            disabled={disabled} onChange={level => void write({ protection_level: level })} />}
          {(row.status === 'active' || row.status === 'inactive') && <Button type="button" variant="secondary"
            compact className="min-h-8" disabled={disabled || locked}
            onClick={() => void write({ status: row.status === 'active' ? 'inactive' : 'active' })}>
            {row.status === 'active' ? '停用' : '重新启用'}
          </Button>}
          {<Button type="button" variant="danger" compact className="min-h-8"
            disabled={disabled || locked} onClick={() => void write({ status: 'deleted' })}>移入回收站</Button>}
          </MoreActions>}
          {row.status === 'deleted' && <>
            <Button type="button" variant="secondary" compact className="min-h-8"
              disabled={disabled}
              onClick={() => void write({}, 'restore')}>
              <RotateCcw size={13} aria-hidden="true" /> 恢复为有效
            </Button>
            <Button type="button" variant="danger" compact className="min-h-8"
              aria-describedby={locked?'lock-'+row.id:undefined} disabled={disabled || locked} title={locked ? '已锁定记忆请先恢复并解锁后再彻底删除' : undefined}
              onClick={() => setConfirmPurge(true)}>
              <Trash2 size={13} aria-hidden="true" /> 彻底删除
            </Button>
          </>}
        </div>
      </div>

      {confirmPurge && <Dialog title="彻底删除这条记忆？" size="narrow" neutralBackdrop busy={busy}
        onClose={() => setConfirmPurge(false)} footer={<>
          <Button type="button" variant="secondary" compact disabled={busy} onClick={() => setConfirmPurge(false)}>取消</Button>
          <Button type="button" variant="danger" compact disabled={busy} onClick={() => void purge()}>确认彻底删除</Button>
        </>}>
        <p className="m-0 text-[13px] leading-relaxed text-control">
          将从数据库物理删除该记忆及其全部修订历史与来源证据，此操作不可恢复；关联的待审核复盘建议会自动置为已被替代。
        </p>
        <ErrorBox message={error} />
      </Dialog>}

      {(editing || dirty || conflict || error) && <div id={editorId} className="mt-3 grid gap-3 border-t border-line pt-3.5">
        <ErrorBox message={error} />
        {(conflict || (dirty && (!editing || superseded))) && <div className={warningBar}>
          <span>{dirty
            ? conflict || superseded
              ? '有未保存的修改；服务器已有新修订，本地草稿已保留。'
              : '有未保存的修改，本地草稿已保留。'
            : '服务器已有新修订，请刷新后再操作'}</span>
          <div className="flex flex-wrap gap-2">
            {!editing && dirty && <Button type="button" variant="secondary" compact className={quiet}
              disabled={busy} onClick={() => onEdit(true)}>继续编辑</Button>}
            <Button type="button" variant="secondary" compact className={quiet} disabled={busy}
              onClick={() => void reload()}>{dirty ? '放弃本地修改并重新加载' : '重新加载最新修订'}</Button>
          </div>
        </div>}
        {editing && <form className="grid gap-3" onSubmit={event => {
          event.preventDefault();
          if (!busy && !locked && dirty && draft.content.trim()
            && (draft.scope === 'global' || draft.topic.trim())) void write(patch, undefined, true);
        }}>
          {dirty && !conflict && !superseded && <p className="m-0 text-xs text-brand">有未保存的修改，已临时禁用快捷操作。</p>}
          <label className={fieldClass}>记忆正文
            <textarea aria-label={'记忆正文 ' + row.id} className={textareaClass} required maxLength={2000}
              disabled={busy || locked} value={draft.content} onChange={e => edit({ content: e.target.value })} />
          </label>
          <div className="grid gap-2.5 md:grid-cols-3">
            <CategorySelect className={fieldClass} categories={categories}
              value={draft.display_category_id ?? ''} disabled={busy || locked}
              onChange={value => edit({ display_category_id: value || null })} />
            <label className={fieldClass}>记忆槽位
              <Select className={compactSelect} value={draft.memory_slot} disabled={busy || locked}
                onValueChange={value => edit({ memory_slot: value as MemorySlot })}>
                <Select.Option value="user">{slotLabels.user}</Select.Option>
                <Select.Option value="system">{slotLabels.system}</Select.Option>
              </Select>
            </label>
            <label className={fieldClass}>适用范围
              <Select className={compactSelect} value={draft.scope} disabled={busy || locked}
                onValueChange={value => edit(value === 'global' ? { scope: 'global', topic: '' } : { scope: 'topic' })}>
                <Select.Option value="global">全局</Select.Option>
                <Select.Option value="topic">指定主题</Select.Option>
              </Select>
            </label>
          </div>
          {draft.scope === 'topic' && <label className={fieldClass}>指定主题名称（必填）
            <input className={inputClass} placeholder="例如：支付网关压测" required maxLength={200}
              disabled={busy || locked} value={draft.topic} onChange={e => edit({ topic: e.target.value })} />
          </label>}
          <div className="flex flex-wrap items-center justify-between gap-2.5 pt-1">
            <span className="text-xs text-muted">按修订 r{base.revision} 乐观锁提交；展示类别独立于底层语义类别</span>
            <div className="flex gap-2">
              <Button type="button" variant="secondary" compact className="min-h-8" disabled={busy}
                onClick={() => { accept(row); onEdit(false); }}>取消</Button>
              <Button type="submit" compact className="min-h-8"
                disabled={busy || locked || !dirty || !draft.content.trim() || (draft.scope === 'topic' && !draft.topic.trim())}>
                保存修改
              </Button>
            </div>
          </div>
        </form>}
      </div>}

      {tracing && <div id={traceId} className="mt-3 grid gap-2.5 rounded-[10px] border border-line bg-canvas px-3.5 py-3 text-[12.5px]">
        <div>
          <h4 className="mb-1 text-xs font-semibold">来源证据</h4>
          <ErrorBox message={evidence.error} />
          {evidence.loading && !evidence.data && <Loading />}
          {evidence.data && <ul className="scrollbar-subtle m-0 max-h-[110px] list-disc space-y-1.5 overflow-y-auto pl-[18px] text-control">
            {evidence.data.evidence?.length ? evidence.data.evidence.map(item => <li key={item.id}>
              {item.quote || '人工记录，没有对应的聊天原话。'}
              {item.context_key?.startsWith('conversation:') && <> · <Link to={'/chat/' + item.context_key.slice(13)}>来源对话 ↗</Link></>}
            </li>) : <li>{row.source.quote || '人工记录，没有对应的聊天原话。'}</li>}
          </ul>}
        </div>
        <div>
          <h4 className="mb-1 text-xs font-semibold">不可变修订历史（滚动查看）</h4>
          <ErrorBox message={history.error} />
          {history.loading && !history.data && <Loading />}
          {history.data && <ol className="scrollbar-subtle m-0 max-h-[200px] space-y-1.5 overflow-y-auto text-control">
            {history.data.map(item => <li key={item.revision} className="flex flex-wrap items-center justify-between gap-2">
              <span>修订 r{item.revision} · {statusLabel[item.status]} · {item.content}</span>
              {row.status !== 'deleted' && item.revision !== row.revision && <Button type="button" variant="secondary"
                compact className={quiet} disabled={disabled || locked}
                onClick={() => void write({ target_revision: item.revision }, 'rollback')}>恢复 r{item.revision}</Button>}
            </li>)}
          </ol>}
        </div>
      </div>}
    </article>
  );
}

function CreateMemoryDialog({
  slot, categories, changed,
}: {
  slot: MemorySlot;
  categories: MemoryCategory[];
  changed: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [memorySlot, setMemorySlot] = useState(slot);
  const [scope,setScope] = useState('global');
  const [topic,setTopic] = useState('');
  const [invalid,setInvalid] = useState(false);
  const [content, setContent] = useState('');
  const [category, setCategory] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const form = useId();

  function changeOpen(next: boolean) {
    if (next) {
      setMemorySlot(slot);
      setError('');
    }
    setOpen(next);
  }

  async function create() {
    if (busy || !content.trim()) return;
    if(scope==='topic' && !topic.trim()){setInvalid(true);return;}
    setBusy(true);
    setError('');
    try {
      await send('/api/memories', {
        content, display_category_id: category || null, memory_slot: memorySlot, scope, topic: scope === 'topic' ? topic.trim() : '',
      });
      setContent('');
      setTopic('');setScope('global');setInvalid(false);
      setCategory('');
      setOpen(false);
      changed();
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy(false);
    }
  }

  return <DetailDialog title="新增长期记忆" open={open} onOpenChange={changeOpen} primary
    size="narrow" neutralBackdrop busy={busy}
    trigger={<><Plus size={14} aria-hidden="true" /> 新增记忆</>}
    footer={<>
      <Button type="button" variant="secondary" compact className="min-h-8" disabled={busy} onClick={() => setOpen(false)}>取消</Button>
      <Button type="submit" form={form} compact className="min-h-8" disabled={busy || !content.trim()}>保存新增</Button>
    </>}>
    <form id={form} className="grid gap-3" onSubmit={event => { event.preventDefault(); void create(); }}>
      <ErrorBox message={error} />
      <label className={fieldClass}>记忆内容
        <textarea className={textareaClass} value={content} required disabled={busy} maxLength={2000}
          placeholder="例如：讲新概念时，先解释要解决的问题，再给一个生产案例。"
          onChange={event => setContent(event.target.value)} />
      </label>
      <div className="grid gap-2.5 md:grid-cols-2">
        <label className={fieldClass}>适用范围
          <Select aria-label="适用范围" value={scope} onValueChange={v=>{setScope(v);setInvalid(false);}} disabled={busy}>
            <Select.Option value="global">全局</Select.Option><Select.Option value="topic">仅指定主题</Select.Option>
          </Select></label>
        {scope==='topic' && <label className={fieldClass}>指定主题名称<input value={topic} disabled={busy} aria-invalid={invalid && !topic.trim()}
          onChange={e=>setTopic(e.target.value)} maxLength={200} />{invalid&&!topic.trim()&&<span className="text-danger">请输入指定主题名称。</span>}</label>}
        <label className={fieldClass}>记忆槽位
          <Select className={compactSelect} value={memorySlot} disabled={busy}
            onValueChange={value => setMemorySlot(value as MemorySlot)}>
            <Select.Option value="user">用户画像（user）</Select.Option>
            <Select.Option value="system">环境与系统知识（system）</Select.Option>
          </Select>
        </label>
        <CategorySelect className={fieldClass} automatic value={category} disabled={busy}
          categories={categories} onChange={setCategory} />
      </div>
      <p className="m-0 text-xs text-muted">
        展示类别仅用于归类整理，分类失败不影响正文保存。手动新增到「用户画像」槽位的记忆默认归入表达偏好，生效后会参与对话与学习模式读者画像。「环境与系统知识」仅用于 Agent 工作经验。
      </p>
    </form>
  </DetailDialog>;
}

type Tab = 'memory' | 'review' | 'curator';

export function PreferencesPage() {
  const { version, refresh } = useWorkspace();
  const [params, setParams] = useSearchParams();
  const rawTab = params.get('tab');
  const tab: Tab = rawTab === 'review' || rawTab === 'journey' ? 'review' : rawTab === 'curator' ? 'curator' : 'memory';
  const kind = params.get('kind');
  const initialKind = kind === 'memory' || kind === 'skill' ? kind : 'all';
  const chooseTab = (next: Tab) => {
    const search = new URLSearchParams(params);
    if (next === 'memory') search.delete('tab');
    else search.set('tab', next);
    if (next !== 'review') search.delete('kind');
    setParams(search, { replace: true });
  };

  const [tick, setTick] = useState(0);
  const poll = useCallback(() => setTick(value => value + 1), []);
  const revision = version + ':' + tick;
  const [slot, setSlot] = useState<MemorySlot | 'all'>('all');
  const [memView, setMemView] = useState<'active' | 'trash'>('active');
  const [emptyTrashOpen, setEmptyTrashOpen] = useState(false);
  const [emptyTrashBusy, setEmptyTrashBusy] = useState(false);
  const [emptyTrashError, setEmptyTrashError] = useState('');
  const [emptyTrashPreview, setEmptyTrashPreview] = useState<{ matched: number; skipped_locked: number } | null>(null);
  const [trashNotice, setTrashNotice] = useState('');
  const [dialog, setDialog] = useState<'settings' | 'review' | 'categories' | null>(null);
  const [editingId, setEditingId] = useState('');
  const [traceId, setTraceId] = useState('');
  const [query, setQuery] = useState('');
  const [topic, setTopic] = useState('');
  const [searchPath, setSearchPath] = useState<string | null>(null);
  const [selected, setSelected] = useState<Record<string, number>>({});
  const [mergeContent, setMergeContent] = useState('');
  const [mergeBusy, setMergeBusy] = useState(false);
  const [mergeError, setMergeError] = useState('');
  const categories = useResource<MemoryCategory[]>('/api/memory-categories', revision);
  const rows = useResource<Preference[]>('/api/memories?include_deleted=true', revision);
  const matches = useResource<Preference[]>(searchPath, revision);
  const settings = useResource<EvolutionSettings>('/api/evolution/settings', revision);
  const reviewChanges = useEvolutionChanges('review', tab === 'review', revision);
  const curatorChanges = useEvolutionChanges('curator', tab === 'curator', revision);

  const needsClassification = rows.data?.some(row => row.classification?.status === 'pending') ?? false;
  useEffect(() => {
    if (!needsClassification) return;
    const timer = setInterval(poll, 3000);
    return () => clearInterval(timer);
  }, [needsClassification, poll]);

  function changed() {
    poll();
    refresh();
  }

  function clearSelection() {
    setSelected({});
    setMergeContent('');
    setMergeError('');
  }

  function selectSlot(value: MemorySlot | 'all') {
    setSlot(value === slot ? 'all' : value);
    clearSelection();
    chooseTab('memory');
  }

  const allRows = rows.data ?? [];
  const activeCount = allRows.filter(row => row.status !== 'deleted').length;
  const trashCount = allRows.filter(row => row.status === 'deleted').length;
  const sourceRows = memView === 'trash'
    ? allRows.filter(row => row.status === 'deleted')
    : (searchPath ? (matches.data ?? []) : allRows.filter(row => row.status !== 'deleted'));
  const visibleRows = rows.data || (memView === 'active' && searchPath && matches.data)
    ? sourceRows.filter(row =>
      (slot === 'all' || slotOf(row) === slot) && (
        memView === 'trash' || Boolean(searchPath) || (
          row.content.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())
          && row.topic.toLocaleLowerCase().includes(topic.trim().toLocaleLowerCase())
        )
      ),
    )
    : undefined;
  const picked = allRows.filter(row => row.status !== 'deleted' && selected[row.id] === row.revision && mergeable(row));
  const selection = Object.fromEntries(picked.map(row => [row.id, row.revision]));

  async function openEmptyTrash() {
    setEmptyTrashError('');
    setEmptyTrashPreview(null);
    setEmptyTrashOpen(true);
    try {
      const preview = await send<{ matched: number; skipped_locked?: number }>(
        '/api/memories/trash/empty',
        { dry_run: true },
      );
      setEmptyTrashPreview({
        matched: preview.matched ?? 0,
        skipped_locked: preview.skipped_locked ?? 0,
      });
    } catch (failure) {
      setEmptyTrashError(messageOf(failure));
    }
  }

  async function confirmEmptyTrash() {
    if (emptyTrashBusy) return;
    setEmptyTrashBusy(true);
    setEmptyTrashError('');
    try {
      const res = await send<{ deleted?: number; purged?: number; skipped_locked?: number }>(
        '/api/memories/trash/empty',
        { dry_run: false },
      );
      const deletedCount = res.deleted ?? res.purged ?? 0;
      const skippedLocked = res.skipped_locked ?? 0;
      setEmptyTrashOpen(false);
      setTrashNotice(
        skippedLocked > 0
          ? `已彻底删除 ${deletedCount} 条回收站记忆，跳过 ${skippedLocked} 条已锁定记忆。`
          : `已清空回收站，彻底删除 ${deletedCount} 条记忆。`,
      );
      changed();
    } catch (failure) {
      setEmptyTrashError(messageOf(failure));
    } finally {
      setEmptyTrashBusy(false);
    }
  }

  async function merge() {
    if (mergeBusy || !mergeContent.trim() || picked.length < 2 || picked.length > 10) return;
    setMergeBusy(true);
    setMergeError('');
    try {
      await send('/api/memories/merge', { revisions: selection, content: mergeContent });
      clearSelection();
      changed();
    } catch (failure) {
      setMergeError(messageOf(failure));
    } finally {
      setMergeBusy(false);
    }
  }

  return (
    <>
      <header className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <h1 className="m-0 text-[22px] font-bold tracking-[-0.01em]">记忆与进化</h1>
        <div className="flex flex-wrap items-center gap-2">
          <Link to="/learning?tab=profiles" className="max-md:min-h-9 button button-secondary button-compact min-h-8">
            <UserRound size={14} strokeWidth={1.8} aria-hidden="true" /> 学习风格与偏好 ↗
          </Link>
          <Button type="button" variant="secondary" compact className="min-h-8 max-md:min-h-9" onClick={() => setDialog('review')}>立即复盘</Button>
          <Button type="button" variant="secondary" compact className="min-h-8 max-md:min-h-9" disabled={!settings.data?.slots}
            onClick={() => setDialog('settings')}>自进化设置</Button>
          <Button type="button" variant="secondary" compact className="min-h-8 max-md:min-h-9" onClick={() => setDialog('categories')}>管理类别</Button>
        </div>
      </header>
      <section aria-label="记忆槽位与自进化状态" className="mb-4 rounded-xl border border-line bg-white p-3.5">
        <ErrorBox message={settings.error} />
        <div className="grid gap-3 md:grid-cols-2">
          {settings.data?.slots && (['user', 'system'] as const).map(key => (
            <SlotCapacityBar key={key} slot={key} usage={settings.data!.slots[key]}
              selected={slot === key} onSelect={() => selectSlot(key)} />
          ))}
        </div>
        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
          {settings.data?.slots && <span>
            自动后台复盘 {settings.data.auto_review_enabled ? '已开启' : '已关闭'} · 记忆自动写入{' '}
            {settings.data.memory_auto_write ? '已开启' : '已关闭（需人工审核）'} · 技能自动发布{' '}
            {settings.data.skill_auto_write ? '已开启' : '已关闭'} · 今日复盘{' '}
            {settings.data.daily_used} / {settings.data.daily_budget_requests} 次，剩余{' '}
            {settings.data.daily_remaining} 次
          </span>}
          {slot !== 'all' && <Button type="button" variant="secondary" compact className={quiet}
            onClick={() => selectSlot('all')}>全部槽位</Button>}
        </div>
      </section>

      <nav aria-label="记忆与进化视图" className="max-md:border-0 mb-[18px] flex flex-wrap gap-1 max-md:gap-1.5 border-b border-line">
        <button type="button" className={evolutionTabClass} aria-pressed={tab === 'memory'} onClick={() => chooseTab('memory')}>记忆清单</button>
        <button type="button" className={evolutionTabClass} aria-pressed={tab === 'review'}
          aria-description={reviewChanges.pendingCount ? '待审核 ' + reviewChanges.pendingCount + ' 条' : undefined}
          onClick={() => chooseTab('review')}>
          复盘中心 <PendingCount count={reviewChanges.pendingCount} />
        </button>
        <button type="button" className={evolutionTabClass} aria-pressed={tab === 'curator'}
          aria-description={curatorChanges.pendingCount ? '待审核 ' + curatorChanges.pendingCount + ' 条' : undefined}
          onClick={() => chooseTab('curator')}>
          周期整理 <PendingCount count={curatorChanges.pendingCount} />
        </button>
      </nav>
      {tab === 'review' && <LearningJourneyList initialKind={initialKind} records={reviewChanges}
        version={revision} refreshed={changed} poll={poll} />}
      {tab === 'curator' && <CuratorPanel version={revision} refresh={changed} records={curatorChanges} />}
      <section hidden={tab !== 'memory'} aria-label="记忆清单">
        <ErrorBox message={rows.error || categories.error || matches.error} />
        {trashNotice && <p role="status" className="mb-3 text-xs text-brand">{trashNotice}</p>}
        <div className="mb-3.5 flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-line bg-canvas px-3.5 py-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <div role="tablist" aria-label="记忆清单视图"
              className="inline-flex rounded-[9px] border border-line bg-white p-[3px] gap-0.5">
              <button type="button" role="tab" aria-selected={memView === 'active'}
                onClick={() => { setMemView('active'); setTrashNotice(''); }}
                className={'cursor-pointer rounded-full border px-2.5 py-1 text-xs '
                  + (memView === 'active' ? 'border-[#cde0d8] bg-[#eef5f2] font-semibold text-brand' : 'border-transparent bg-white font-medium text-control hover:bg-canvas')}>
                有效记忆（{activeCount}）
              </button>
              <button type="button" role="tab" aria-selected={memView === 'trash'}
                onClick={() => { setMemView('trash'); setSearchPath(null); clearSelection(); setTrashNotice(''); }}
                className={'cursor-pointer rounded-full border px-2.5 py-1 text-xs '
                  + (memView === 'trash' ? 'border-[#cde0d8] bg-[#eef5f2] font-semibold text-brand' : 'border-transparent bg-white font-medium text-control hover:bg-canvas')}>
                回收站（{trashCount}）
              </button>
            </div>
            {memView === 'active' && <form className="flex min-w-0 flex-wrap items-center gap-2"
              onSubmit={event => {
                event.preventDefault();
                if (!query.trim()) { setSearchPath(null); return; }
                const search = new URLSearchParams({ query: query.trim(), topic: topic.trim(), limit: '20' });
                setSearchPath('/api/memories/search?' + search.toString());
              }}>
              <input aria-label="查找相关记忆" className={inputClass + ' md:w-[200px]'} placeholder="检索记忆正文关键词…"
                value={query} onChange={event => { setQuery(event.target.value); setSearchPath(null); }} maxLength={500} />
              <input aria-label="适用主题（可选）" className={inputClass + ' md:w-[140px]'} placeholder="适用主题（可选）"
                value={topic} onChange={event => { setTopic(event.target.value); setSearchPath(null); }} maxLength={200} />
              <Button type="submit" variant="secondary" compact className="min-h-8" disabled={!query.trim() && !topic.trim()}>检索</Button>
              {(searchPath || query || topic) && <Button type="button" variant="secondary" compact className={quiet}
                onClick={() => { setQuery(''); setTopic(''); setSearchPath(null); }}>重置</Button>}
            </form>}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {memView === 'trash' && trashCount > 0 && (
              <Button type="button" variant="danger" compact className="min-h-8" onClick={() => void openEmptyTrash()}>
                一键清空回收站
              </Button>
            )}
            <CreateMemoryDialog slot={slot === 'all' ? 'user' : slot} categories={categories.data ?? []} changed={changed} />
          </div>
        </div>
        {memView === 'trash' && (
          <div className="mb-3.5 rounded-[10px] border border-[#fde68a] bg-[#fffbeb] px-3.5 py-2.5 text-[12.5px] leading-relaxed text-[#92400e]">
            回收站内的记忆不再注入对话，满 <strong>30 天自动从数据库彻底物理清除</strong>；你也可以立即恢复或彻底删除。
          </div>
        )}

        {picked.length >= 2 && <form className="mb-3.5 grid gap-2.5 rounded-xl border border-[#cde0d8] bg-[#eef5f2] px-4 py-3.5"
          onSubmit={event => { event.preventDefault(); void merge(); }}>
          <div className="flex flex-wrap items-center justify-between gap-2 text-[13px] font-semibold text-brand">
            <span>已选 {picked.length} 条兼容记忆准备合并</span>
            <Button type="button" variant="secondary" compact className={quiet} disabled={mergeBusy}
              onClick={clearSelection}>取消选择</Button>
          </div>
          <ErrorBox message={mergeError} />
          <textarea aria-label="合并后的内容" className={textareaClass} required maxLength={2000} disabled={mergeBusy}
            placeholder="输入合并后的精炼记忆正文…" value={mergeContent} onChange={event => setMergeContent(event.target.value)} />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-control">原文与来源保留，合并后支持随时点击「撤销合并」。单次最多合并 10 条。</span>
            <Button type="submit" compact className="min-h-8" disabled={mergeBusy || !mergeContent.trim()}>确认合并</Button>
          </div>
        </form>}
        {(searchPath ? matches.loading : rows.loading) && !visibleRows && <Loading />}
        {visibleRows?.length === 0 && <div className="rounded-xl border border-line bg-white">
          <TimelineEmpty title={memView === 'trash'
            ? (slot !== 'all' ? '回收站中没有匹配的记忆' : '回收站为空')
            : (searchPath || query || topic || slot !== 'all' ? '当前筛选下没有匹配的记忆' : '还没有长期记忆')}>
            {memView === 'trash'
              ? '已移入回收站的记忆会在这里保留 30 天，期间可随时恢复或彻底删除。'
              : (searchPath || query || topic || slot !== 'all' ? '尝试清空关键词或切换顶部记忆槽位。' : '可点右上角「新增记忆」手动添加，或在对话纠偏后由后台复盘提炼。')}
          </TimelineEmpty>
        </div>}
        <div className="grid gap-3">
          {visibleRows?.map(row => <PreferenceCard key={row.id} row={row} rows={rows.data ?? []}
            categories={categories.data ?? []} onChanged={changed}
            editing={editingId === row.id} onEdit={open => setEditingId(open ? row.id : '')}
            tracing={traceId === row.id} onTrace={() => setTraceId(traceId === row.id ? '' : row.id)}
            selected={selection[row.id] === row.revision}
            mergeDisabled={mergeBusy || picked.length >= 10 || (picked.length > 0 && !compatible(row, picked[0]))}
            onSelect={check => setSelected(previous => {
              const next = { ...previous };
              if (check) next[row.id] = row.revision;
              else delete next[row.id];
              return next;
            })} />)}
        </div>
      </section>

      {emptyTrashOpen && <Dialog title="清空记忆回收站？" size="narrow" neutralBackdrop busy={emptyTrashBusy}
        onClose={() => setEmptyTrashOpen(false)} footer={<>
          <Button type="button" variant="secondary" compact disabled={emptyTrashBusy} onClick={() => setEmptyTrashOpen(false)}>取消</Button>
          <Button type="button" variant="danger" compact disabled={emptyTrashBusy || !emptyTrashPreview?.matched}
            onClick={() => void confirmEmptyTrash()}>
            {emptyTrashBusy ? '正在清空…' : '确认彻底清空'}
          </Button>
        </>}>
        <div className="space-y-2.5 text-[13px]">
          <p className="m-0 leading-relaxed text-control">
            将从数据库物理删除回收站中所有未锁定记忆及其历史修订与证据，操作不可恢复。
          </p>
          <div className="rounded-xl border border-line bg-canvas p-3 text-xs" role="status">
            {emptyTrashPreview ? <>
              本次预计彻底删除 <strong>{emptyTrashPreview.matched} 条</strong>
              {emptyTrashPreview.skipped_locked > 0 && <> · 跳过 {emptyTrashPreview.skipped_locked} 条已锁定记忆</>}
            </> : emptyTrashError ? '未能读取回收站统计。' : '正在核对回收站记录…'}
          </div>
          <ErrorBox message={emptyTrashError} />
        </div>
      </Dialog>}
      {dialog === 'settings' && settings.data && <EvolutionSettingsDialog key={settings.data.revision}
        data={settings.data} onClose={() => setDialog(null)} onReload={changed}
        onSaved={() => { changed(); setDialog(null); }} />}
      {dialog === 'review' && <ManualReviewDialog onClose={() => setDialog(null)}
        onQueued={() => { setDialog(null); chooseTab('review'); changed(); }} />}
      {dialog === 'categories' && <CategoryManager categories={categories.data ?? []}
        onChanged={changed} onClose={() => setDialog(null)} />}
    </>
  );
}
