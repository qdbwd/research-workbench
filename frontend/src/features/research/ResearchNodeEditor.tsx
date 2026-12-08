import { Select } from '../../shared/ui/Select';
import { useId, useRef, useState } from 'react';
import { ApiError, messageOf, send, useResource } from '../../shared/api/api';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { ErrorBox } from '../../shared/ui/components';
import { researchApi, type ResearchTask } from './api';
import { nodeStatuses, type MapEvidence, type ResearchMap, type ResearchNode } from './mapApi';

export type ResearchNodeDraft = {
  values: Record<string, FormDataEntryValue>;
  evidenceIds: string[];
  binding: { revision: string; control: number };
};

export function ResearchNodeEditor({ task, map, node, onSaved, onClose, onConflict, parentId, remove = false,
  inline = false, draft, onDraft }: {
  task: ResearchTask;
  map: ResearchMap;
  node: ResearchNode | null;
  onSaved: (map: ResearchMap) => void;
  parentId?: string;
  onClose: () => void;
  onConflict: () => void;
  remove?: boolean;
  inline?: boolean;
  draft?: ResearchNodeDraft;
  onDraft?: (draft: ResearchNodeDraft) => void;
}) {
  const formId = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [binding] = useState(draft?.binding ?? { revision: map.revision_id, control: task.control_version });
  const [offset, setOffset] = useState(0);
  const [evidenceIds, setEvidenceIds] = useState(draft?.evidenceIds ?? node?.evidence_ids ?? []);
  const pending = useRef<{ signature: string; key: string } | null>(null);
  const base = researchApi(task.id) + '/map';
  const targetBranchId = map.branch_id ?? task.head?.branch_id;
  const writingBranchId = task.write_branch_id ?? task.main_branch_id;
  const branchQuery = targetBranchId && targetBranchId !== writingBranchId
    ? `&branch_id=${encodeURIComponent(targetBranchId)}`
    : '';
  const catalog = useResource<{ items: MapEvidence[]; next_offset: number | null }>(
    remove ? null : `${base}/evidence?offset=${offset}${branchQuery}`,
  );
  const evidence = new Map((node?.evidence ?? []).map(item => [item.id, item]));
  for (const item of catalog.data?.items ?? []) evidence.set(item.id, item);
  const field = (name: string, initial?: string | null) => String(draft?.values[name] ?? initial ?? '');
  const stale = binding.revision !== map.revision_id || binding.control !== task.control_version;
  const title = remove ? '移除研究主题' : node ? '编辑研究主题' : '新增研究主题';

  function remember(ids: string[], overrides: Record<string, FormDataEntryValue> = {}) {
    if (onDraft && formRef.current) onDraft({
      values: { ...Object.fromEntries(new FormData(formRef.current)), ...overrides },
      evidenceIds: ids, binding,
    });
  }

  async function save(form: HTMLFormElement) {
    if (busy || (inline && stale)) return;
    const values = new FormData(form);
    const read = (name: string) => String(values.get(name) ?? '').trim();
    const parentId = read('parent_id') || null;
    const operation = remove ? { action: 'remove', node_id: node?.id } : {
      action: 'save', node: {
        id: node?.id, question: read('question'), parent_id: parentId, required: Boolean(values.get('required')),
        status: read('status'), criteria: read('criteria'), conclusion: read('conclusion'), ruled_out: read('ruled_out'),
        reason: read('assessment'), details: read('details'), evidence_ids: evidenceIds, related: node?.related ?? [],
      },
    };
    const body = {
      expected_revision_id: binding.revision, expected_control_version: binding.control,
      ...(targetBranchId && targetBranchId !== writingBranchId ? { branch_id: targetBranchId } : {}),
      reason: read('change_reason'), operation,
    };
    const signature = JSON.stringify(body);
    if (pending.current?.signature !== signature) {
      pending.current = { signature, key: crypto.randomUUID() };
    }
    setBusy(true);
    setError('');
    try {
      const result = await send<{ map: ResearchMap }>(base, { ...body, operation_id: pending.current.key });
      onSaved(result.map);
    } catch (failure) {
      setError(messageOf(failure));
      if (failure instanceof ApiError && (failure.code === 'map_conflict' || failure.code === 'map_unavailable')) {
        pending.current = null;
        onConflict();
      }
    } finally {
      setBusy(false);
    }
  }

  const actions = <>
      <Button type="button" className="button-secondary" disabled={busy} onClick={onClose}>
        {inline && stale ? '载入最新内容' : '取消'}
      </Button>
      <Button type="submit" disabled={busy || (inline && (stale || !draft))} form={formId} className={remove ? 'bg-danger text-white' : ''}>
        {remove ? '确认移除' : inline ? '保存修改' : '保存主题'}
      </Button>
    </>;
  const form = <form ref={formRef} id={formId} aria-label={inline ? title : undefined}
    className="grid min-w-0 gap-3 [&_label]:m-0"
    onChange={() => remember(evidenceIds)} onSubmit={event => {
      event.preventDefault();
      void save(event.currentTarget);
    }}>
      {remove && <p>将《{node?.question}》从当前地图移除。原版本可以继续查看。</p>}
      {!remove && <>
        <label className="grid gap-1 text-sm font-semibold">具体问题
          <input name="question" defaultValue={field('question', node?.question)} required minLength={3} maxLength={300} autoFocus={!inline} />
        </label>
        <label className="grid gap-1 text-sm font-semibold">解决标准（可选）
          <textarea name="criteria" defaultValue={field('criteria', node?.criteria)} maxLength={1200} rows={2} />
        </label>
        <div className="grid grid-cols-2 gap-3 max-[420px]:grid-cols-1">
          <label className="grid gap-1 text-sm font-semibold">上级主题
            <Select name="parent_id" defaultValue={field('parent_id', node?.parent_id ?? parentId)}
              onValueChange={value => remember(evidenceIds, { parent_id: value })}>
              <Select.Option value="">顶层主题</Select.Option>
              {map.nodes.filter(item => item.id !== node?.id).map(item => (
                <Select.Option key={item.id} value={item.id}>{item.question}</Select.Option>
              ))}
            </Select>
          </label>
          <label className="grid gap-1 text-sm font-semibold">状态
            <Select name="status" defaultValue={field('status', node?.status ?? 'open')}
              onValueChange={value => remember(evidenceIds, { status: value })}>
              {Object.entries(nodeStatuses).map(([key, label]) => <Select.Option key={key} value={key}>{label}</Select.Option>)}
            </Select>
          </label>
        </div>
        <label className="flex flex-row items-center gap-2 text-sm">
          <input type="checkbox" name="required" defaultChecked={draft ? Boolean(draft.values.required) : node?.required ?? true} />
          是上级主题必须解决的依赖
        </label>
        {[
          { name: 'conclusion', label: '结论', initial: node?.conclusion, maxLength: 4000 },
          { name: 'ruled_out', label: '已排除方向 / 踩坑记录（可选）', initial: node?.ruled_out, maxLength: 2000 },
          { name: 'assessment', label: '判断理由', initial: node?.reason, maxLength: 1200 },
          { name: 'details', label: '详情记录', initial: node?.details, maxLength: 4000 },
        ].map(({ name, label, initial, maxLength }) => <label key={name} className="grid gap-1 text-sm font-semibold">
          {label}<textarea name={name} defaultValue={field(name, initial)} maxLength={maxLength} rows={2} />
        </label>)}
        <fieldset className="grid max-h-48 gap-2 overflow-auto rounded-lg border border-line p-2.5 text-sm">
          <legend className="font-semibold">已读证据 · 已选 {evidenceIds.length} 项</legend>
          {[...evidence.values()].map(item => <label key={item.id} className="flex flex-row items-start gap-2">
            <input type="checkbox" checked={evidenceIds.includes(item.id)} disabled={
              !evidenceIds.includes(item.id) && (!item.available || evidenceIds.length >= 12)
            } onChange={event => {
              const checked = event.target.checked;
              event.stopPropagation();
              const next = checked ? [...evidenceIds, item.id] : evidenceIds.filter(id => id !== item.id);
              setEvidenceIds(next);
              remember(next);
            }} />
            <span className="min-w-0 [overflow-wrap:anywhere]">
              {item.title ?? '固定来源'}{item.available ? ` · ${item.quote}` : ' · 已无法读取'}
            </span>
          </label>)}
          {!evidence.size && <span className="text-control">{catalog.loading ? '正在读取证据…' : '这项研发还没有已读证据。'}</span>}
          <ErrorBox message={catalog.error} />
          <div className="flex gap-2">
            {offset > 0 && <Button type="button" className="button-secondary text-xs" onClick={() => setOffset(Math.max(0, offset - 25))}>上一页</Button>}
            {catalog.data?.next_offset != null && <Button type="button" className="button-secondary text-xs"
              onClick={() => setOffset(catalog.data!.next_offset!)}>下一页</Button>}
          </div>
        </fieldset>
      </>}
      <label className="grid gap-1 text-sm font-semibold">变更理由（可选）
        <textarea name="change_reason" defaultValue={field('change_reason')} maxLength={1000} rows={2} />
      </label>
      <ErrorBox message={error} />
      {inline && <>
        {stale && <p className="m-0 text-sm text-control" role="status">
          研究进展已变化。当前输入已保留，载入最新内容会重置表单。
        </p>}
        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line pt-3">{actions}</div>
      </>}
    </form>;

  return inline ? form : <Dialog title={title} busy={busy} onClose={onClose} footer={actions}>{form}</Dialog>;
}
