import { useId, useState } from 'react';
import { Check, Info } from 'lucide-react';
import { Button } from '../../shared/ui/Button';
import { Dialog, DialogSteps, useDialogStepHost } from '../../shared/ui/Dialog';
import { useFeatureGuide } from '../../shared/ui/FeatureGuide';
import { Select } from '../../shared/ui/Select';
import { StatusPill } from '../../shared/ui/StatusPill';
import { CapabilityDetails } from './CapabilityDetails';
import { capabilityGroup, capabilityName, capabilitySummary, type CapabilityChoice } from './capabilities';

export { capabilityName, type CapabilityChoice } from './capabilities';

const allGroups = '全部分组';

/** 选择器只维护前端草稿，实际权限由后端计算。 */
function ExistingLayer({children}: {children: import('react').ReactNode}) { return <>{children}</>; }
export function CapabilitySelector({
  title, options, selected, onChange, disabled = false, description, emptyText = '尚未选择',
  buttonLabel, triggerOnly = false, compactTrigger = !triggerOnly, globalSwitch = false,
}: {
  title: string;
  options: CapabilityChoice[];
  selected: string[];
  onChange?: (value: string[]) => void;
  disabled?: boolean;
  description?: string;
  emptyText?: string;
  buttonLabel?: string;
  triggerOnly?: boolean;
  compactTrigger?: boolean;
  globalSwitch?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState(allGroups);
  const [draft, setDraft] = useState<string[]>([]);
  const [detail, setDetail] = useState<CapabilityChoice | null>(null);
  const inputPrefix = useId();
  const guide = useFeatureGuide('使用说明', {
    purpose: '统一开关内置工具或技能，既可收口安全边界，也能减少无关工具占用的提示词长度。',
    steps: [
      '内置工具随应用提供，不需要时直接停用即可；外部 MCP 与技能可在各自管理页删除。',
      '勾选调整后请点击页面上的「保存」使策略生效；停用工具会立即限制进行中任务的后续调用。',
    ],
  });

  const inheritedStep = useDialogStepHost();
  const DetailLayer = inheritedStep ? ExistingLayer : DialogSteps;
  const current = globalSwitch && open ? draft : selected;
  const chosenIds = new Set(current);
  const choices: CapabilityChoice[] = [
    ...options,
    ...current
      .filter(id => !options.some(row => row.id === id))
      .map(id => ({ id, name: id, unavailable_reason: '目录中已不存在，可取消选择。' })),
  ];
  const chosen = choices.filter(row => chosenIds.has(row.id));
  const grouped = new Map<string, CapabilityChoice[]>();
  for (const row of onChange ? choices : chosen) {
    const group = capabilityGroup(row);
    const rows = grouped.get(group);
    if (rows) rows.push(row);
    else grouped.set(group, [row]);
  }
  const groupFilter = grouped.has(filter) ? filter : allGroups;
  const term = query.trim().toLowerCase();
  const visibleGroups = [...grouped.entries()].flatMap(([group, rows]) => {
    if (groupFilter !== allGroups && groupFilter !== group) return [];
    const visible = rows.filter(row =>
      [row.id, row.name, row.display_name, row.description, row.summary, capabilityName(row), capabilitySummary(row)]
        .some(value => value?.toLowerCase().includes(term)));
    return visible.length ? [{ group, rows, visible }] : [];
  });

  function changeSelection(next: string[]) {
    if (globalSwitch) setDraft(next);
    else onChange?.(next);
  }

  const trigger = <Button type="button" variant="secondary" compact={compactTrigger}
    disabled={disabled} onClick={() => {
      setQuery('');
      setFilter(allGroups);
      setDraft(selected);
      setOpen(true);
    }}>
    {buttonLabel ?? (onChange ? '选择' + title : '查看' + title)}
  </Button>;

  return <>
    {triggerOnly ? trigger : (
      <section aria-label={title} className="min-w-0 space-y-2.5 rounded-xl border border-line bg-white p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <strong className="text-[13.5px]">{title}</strong>
            <StatusPill tone={chosen.length ? 'success' : 'neutral'}>
              {onChange ? '已选 ' : ''}{selected.length} 项
            </StatusPill>
          </div>
          {trigger}
        </div>
        {description && <p className="m-0 text-xs text-muted">{description}</p>}
        <div className="flex flex-wrap gap-1.5">
          {chosen.slice(0, 4).map(row => (
            <span key={row.id} className="rounded-lg border border-line bg-canvas px-2.5 py-1 text-xs text-control">
              {capabilityName(row)}{row.members && '（' + row.members.length + '）'}
            </span>
          ))}
          {chosen.length > 4 && <span className="py-1 text-xs text-muted">另 {chosen.length - 4} 项</span>}
          {!chosen.length && <span className="text-xs text-muted">{emptyText}</span>}
        </div>
      </section>
    )}
    {open && <Dialog title={title} size="wide" onClose={() => setOpen(false)}
      headerActions={globalSwitch && guide.trigger}
      footerStart={globalSwitch ? '已启用 ' + current.length + ' / ' + choices.length + ' 项' :
        (onChange ? '已选 ' : '') + current.length + ' 项'}
      footer={<>
        {globalSwitch && <Button type="button" variant="secondary" onClick={() => setOpen(false)}>取消</Button>}
        <Button type="button" disabled={globalSwitch && disabled} onClick={() => {
          if (globalSwitch && (draft.length !== selected.length || selected.some(id => !chosenIds.has(id)))) {
            onChange?.(draft);
          }
          setOpen(false);
        }}>完成</Button>
      </>}>
      <DetailLayer>{globalSwitch && guide.panel}
      <div className="mb-4 flex items-center gap-2 md:gap-3">
        <input type="search" aria-label={'搜索' + title} placeholder="搜索名称、用途或函数名…"
          className="min-w-0 flex-1 rounded-xl border-line px-3.5 py-2 text-[13px]"
          value={query} onChange={event => setQuery(event.target.value)}
          onKeyDown={event => { if (event.key === 'Enter') event.preventDefault(); }} />
        <Select aria-label="分组筛选" className="w-36 shrink-0 md:w-52" value={groupFilter}
          valueLabel={groupFilter === allGroups ? '筛选：全部分组' : '分组：' + groupFilter} onValueChange={setFilter}>
          <Select.Option value={allGroups}>{allGroups}</Select.Option>
          {[...grouped.keys()].map(group => <Select.Option value={group} key={group}>{group}</Select.Option>)}
        </Select>
      </div>
      <div className="scrollbar-subtle max-h-[420px] space-y-4 overflow-y-auto overscroll-contain pr-1"
        role="region" aria-label="能力分组列表" tabIndex={0}>
        {visibleGroups.map(({ group, rows, visible }) => {
          // 搜索只收窄展示，整组开关仍作用于该组全部可编辑项。
          const editable = rows.filter(row => !row.disabled);
          const allOn = editable.every(row => chosenIds.has(row.id));
          const enabledCount = rows.filter(row => chosenIds.has(row.id)).length;
          return <section key={group} aria-label={group} className="space-y-2.5 rounded-xl border border-line bg-canvas/70 p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <strong className="text-[13px]">{group}</strong>
                <StatusPill>{enabledCount} / {rows.length} {globalSwitch ? '已启用' : '已选'}</StatusPill>
              </div>
              {onChange && <Button type="button" compact variant="secondary"
                disabled={disabled || !editable.length} onClick={() => {
                  const next = new Set(current);
                  for (const row of editable) {
                    if (allOn) next.delete(row.id);
                    else next.add(row.id);
                  }
                  changeSelection([...next]);
                }}>{allOn && editable.length > 0 ? '整组停用' : '整组启用'}</Button>}
            </div>
            <div className="grid gap-2.5 md:grid-cols-2">
              {visible.map(row => {
                const active = chosenIds.has(row.id);
                const name = capabilityName(row);
                const summary = capabilitySummary(row);
                const inputId = inputPrefix + '-' + row.id;
                return <article key={row.id} className={'flex min-w-0 items-start gap-2.5 rounded-xl border bg-white px-3.5 py-3 transition-colors hover:border-brand/50 ' + (active ? 'border-[#cde0d8]' : 'border-line')}>
                  {onChange ? <input id={inputId} type="checkbox" aria-label={name} checked={active}
                    className="mt-0.5 size-4 shrink-0 accent-brand" disabled={disabled || row.disabled}
                    onChange={event => changeSelection(event.target.checked
                      ? [...current, row.id] : current.filter(id => id !== row.id))} />
                    : <Check size={16} className="mt-1 shrink-0 text-brand" aria-hidden="true" />}
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
                      {onChange ? <label htmlFor={inputId} className={'m-0 block text-[13.5px] font-semibold break-words ' +
                        (disabled || row.disabled ? 'cursor-not-allowed text-muted' : 'cursor-pointer')}>{name}</label>
                        : <strong className="text-[13.5px] break-words">{name}</strong>}
                      <StatusPill tone={row.disabled ? 'warning' : active ? 'success' : 'neutral'}>
                        {row.disabled ? row.status || '不可选' : globalSwitch ?
                          (active ? '已启用' : '已停用') : (active ? '已选' : '未选')}
                      </StatusPill>
                    </div>
                    {name !== row.name && <code className="mt-0.5 block break-all text-[11px] text-muted">{row.name}</code>}
                    {summary && <p className="m-0 mt-1 text-xs leading-relaxed text-control break-words">{summary}</p>}
                    {row.unavailable_reason && <p className="m-0 mt-1 text-xs text-[#965b26]">{row.unavailable_reason}</p>}
                  </div>
                  <Button type="button" compact variant="secondary" className="shrink-0 px-1.5!"
                    aria-label={'查看' + name + '详情'} onClick={() => setDetail(row)}>
                    <Info size={14} aria-hidden="true" />
                  </Button>
                </article>;
              })}
            </div>
          </section>;
        })}
        {!visibleGroups.length && <p className="m-0 py-8 text-center text-[12.5px] text-muted">没有匹配的项目。</p>}
      </div>
      {!inheritedStep && detail && <CapabilityDetails choice={detail} onClose={() => setDetail(null)} />}
      </DetailLayer>
    </Dialog>}
    {inheritedStep && detail && <CapabilityDetails choice={detail} onClose={() => setDetail(null)} />}
  </>;
}
