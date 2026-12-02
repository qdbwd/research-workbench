import { Select } from '../../shared/ui/Select';
import { Button } from '../../shared/ui/Button';
import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, messageOf, send, useResource } from '../../shared/api/api';
import { Empty, ErrorBox, Loading, PageTitle } from '../../shared/ui/components';
import { useWorkspace } from '../../shared/state/workspace';
import { CuratorPanel } from '../evolution/CuratorPanel';
import {
  EvolutionSettingsDialog,
  ManualReviewDialog,
  type EvolutionSettings,
} from '../evolution/EvolutionDialogs';
import {
  LearningJourneyList,
  PendingCount,
  evolutionTabClass,
  type Change,
} from '../evolution/LearningJourneyList';
import {
  ProtectionBadge,
  ProtectionControls,
  type ProtectionLevel,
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
  source: {
    kind: string;
    quote?: string;
    conversation_id?: string;
    conflicts?: string[];
    merged_from?: { id: string; before_revision: number }[];
  };
  source_message_id?: string;
  evidence?: {
    id: string;
    message_id?: string;
    kind: string;
    quote: string;
    context_key?: string;
  }[];
};
const statusLabel = { active: '已生效', pending: '待确认', inactive: '已停用', deleted: '已删除' };
const categoryLabel: Record<string, string> = {
  preference: '表达偏好',
  background: '用户背景',
  behavior: '协作习惯',
  cognitive: '思考与学习习惯',
  goal: '持续目标',
  correction: '明确纠正',
};

const displayId = (row: Preference) =>
  row.display_category_id === undefined
    ? `memory-category-${row.category ?? 'preference'}`
    : (row.display_category_id ?? '');
const classificationMessage: Record<string, string> = {
  model_disabled: '模型调用已关闭，原文已保存。可以手动选择类别，启用模型后也可重试。',
  request_failed: '分类请求未成功，原文已保存。',
  invalid_result: '分类结果无效，原文已保存。',
  catalog_changed: '类别目录已变化，本次分类未应用。',
  model_changed: '模型配置已变化，请重新分类。',
};

/** 修改时附上当前修订号；冲突显示后端原错，用户刷新后才能覆盖较新决定。 */
function PreferenceCard({
  row,
  rows,
  onChanged,
  categories,
}: {
  row: Preference;
  rows: Preference[];
  onChanged: () => void;
  categories: MemoryCategory[];
}) {
  const [base, setBase] = useState(row);
  const [content, setContent] = useState(row.content);
  const [topic, setTopic] = useState(row.topic);
  const [scope, setScope] = useState(row.scope);
  const [category, setCategory] = useState(displayId(row));
  const [memorySlot, setMemorySlot] = useState<MemorySlot>(row.memory_slot ?? 'user');
  const protection = row.protection_level ?? 'normal';
  const locked = protection === 'locked';
  const [replace, setReplace] = useState('');
  const [history, setHistory] = useState<Preference[] | null>(null);
  const [evidence, setEvidence] = useState<Preference['evidence'] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const dirty =
    content !== base.content ||
    scope !== base.scope ||
    topic !== base.topic ||
    category !== displayId(base) ||
    memorySlot !== (base.memory_slot ?? 'user');
  function accept(latest: Preference) {
    setBase(latest);
    setContent(latest.content);
    setScope(latest.scope);
    setTopic(latest.topic);
    setCategory(displayId(latest));
    setMemorySlot(latest.memory_slot ?? 'user');
    setError('');
  }
  // 后台分类/类别删除会推进修订；有本地输入时保留草稿和原修订供冲突校验。
  if (row.revision > base.revision && !dirty) accept(row);
  async function update(patch: Record<string, unknown>) {
    setBusy(true);
    setError('');
    try {
      const latest = await send<Preference>(
        `/api/memories/${row.id}`,
        { expected_revision: base.revision, ...patch },
        'PATCH',
      );
      accept(latest);
      onChanged();
    } catch (error) {
      setError(messageOf(error));
    } finally {
      setBusy(false);
    }
  }
  async function action(name: string, body: Record<string, unknown> = {}) {
    setBusy(true);
    setError('');
    try {
      await send(`/api/memories/${row.id}/${name}`, { expected_revision: base.revision, ...body });
      onChanged();
    } catch (error) {
      setError(messageOf(error));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="card mb-5.5 rounded-[11px] border border-line bg-white p-6.5 max-md:p-4.5">
      <div className="row flex items-center gap-3 between justify-between">
        <strong>
          {categories.find((item) => item.id === displayId(row))?.name ??
            (row.display_category_id === undefined
              ? categoryLabel[row.category ?? 'preference']
              : '未分类')}{' '}
          · {statusLabel[row.status]} · {slotLabels[row.memory_slot ?? 'user']}
        </strong>
        <div className="flex flex-wrap items-center gap-2">
          <ProtectionBadge level={protection} />
          <span className="text-xs text-muted">修订 {row.revision}</span>
        </div>
      </div>
      <p className="muted text-muted small text-xs">
        来源：
        {{
          manual: '手动设置',
          explicit: '用户明确表达',
          inferred: '根据对话推测',
          evolution_review: '后台复盘',
        }[row.source.kind] ?? row.source.kind}
        {row.source.conversation_id && (
          <>
            {' '}
            · <Link to={`/chat/${row.source.conversation_id}`}>原对话</Link>
          </>
        )}
      </p>
      {row.source.quote && <blockquote>{row.source.quote}</blockquote>}
      {row.needs_review && (
        <p className="notice border-l-[3px] border-[#c0a76b] bg-[#f5f0e0] px-4 py-3 text-[13px] [overflow-wrap:anywhere]">
          这条背景或目标已有一段时间未确认，请检查是否仍然适用。
        </p>
      )}
      {locked && (
        <p className="rounded-lg bg-[#fbeae8]/60 p-2 text-sm text-danger">
          已锁定，请先解锁再进行后台复盘或人工编辑。
        </p>
      )}
      {row.status !== 'deleted' && (
        <ProtectionControls
          noun="记忆"
          level={protection}
          disabled={busy || (dirty && !locked)}
          onChange={(level) => void update({ protection_level: level })}
        />
      )}
      <ErrorBox message={error} />
      {row.classification?.status === 'pending' && (
        <p role="status" className="text-sm text-muted">
          原文已保存，正在等待分类结果…
          {row.classification.run_id && (
            <>
              {' '}
              <Link to={`/runs/${row.classification.run_id}`}>查看分类任务</Link>
            </>
          )}
        </p>
      )}
      {row.classification?.error && (
        <p className="text-sm text-muted">
          {classificationMessage[row.classification.error] ?? '分类未完成，原文已保存。'}
        </p>
      )}
      {!row.display_category_id &&
        row.status !== 'deleted' &&
        row.classification &&
        row.classification.status !== 'pending' &&
        (['paused', 'interrupted'].includes(row.classification.status) &&
        row.classification.run_id ? (
          <Link to={`/runs/${row.classification.run_id}`}>分类已暂停，查看任务</Link>
        ) : (
          <Button
            type="button"
            className="button-secondary"
            disabled={busy || dirty || locked}
            onClick={() => void action('classify', { request_key: crypto.randomUUID() })}
          >
            重新分类
          </Button>
        ))}
      {dirty && (
        <p className="text-xs text-muted">
          有未保存的修改
          {base.revision !== row.revision
            ? '；服务器已有新修订，输入已保留，保存时会检查冲突。'
            : '。'}
        </p>
      )}
      {(error || base.revision !== row.revision) && (
        <Button
          type="button"
          className="button-quiet"
          disabled={busy}
          onClick={async () => {
            try {
              accept(await api<Preference>(`/api/memories/${row.id}`));
              onChanged();
            } catch (failure) {
              setError(messageOf(failure));
            }
          }}
        >
          放弃本地修改并重新加载
        </Button>
      )}
      <label>
        记忆内容
        <textarea
          aria-label={`记忆内容 ${row.id}`}
          value={content}
          disabled={busy || locked || row.status === 'deleted'}
          maxLength={2000}
          onChange={(e) => setContent(e.target.value)}
        />
      </label>
      <div className="row flex items-center gap-3 wrap flex-wrap">
        <CategorySelect
          categories={categories}
          value={category}
          onChange={setCategory}
          disabled={busy || locked || row.status === 'deleted'}
        />
        <label>
          记忆槽位
          <Select
            value={memorySlot}
            disabled={busy || locked || row.status === 'deleted'}
            onValueChange={(nextValue) => setMemorySlot(nextValue as MemorySlot)}
          >
            <Select.Option value="user">{slotLabels.user}</Select.Option>
            <Select.Option value="system">{slotLabels.system}</Select.Option>
          </Select>
        </label>
        <label>
          适用范围
          <Select
            value={scope}
            disabled={busy || locked || row.status === 'deleted'}
            onValueChange={(nextValue) => setScope(nextValue as typeof scope)}
          >
            <Select.Option value="global">全局</Select.Option>
            <Select.Option value="topic">指定主题</Select.Option>
          </Select>
        </label>
        {scope === 'topic' && (
          <label>
            主题
            <input
              value={topic}
              maxLength={200}
              disabled={busy || locked || row.status === 'deleted'}
              onChange={(e) => setTopic(e.target.value)}
            />
          </label>
        )}
        {row.status !== 'deleted' && (
          <Button
            disabled={
              busy || locked || !dirty || !content.trim() || (scope === 'topic' && !topic.trim())
            }
            onClick={() =>
              void update({
                ...(content !== base.content ? { content } : {}),
                ...(memorySlot !== (base.memory_slot ?? 'user') ? { memory_slot: memorySlot } : {}),
                ...(category !== displayId(base) ? { display_category_id: category || null } : {}),
                ...(scope !== base.scope || topic !== base.topic
                  ? { scope, topic: scope === 'global' ? '' : topic }
                  : {}),
              })
            }
          >
            保存修改
          </Button>
        )}
      </div>
      {row.status === 'pending' && (
        <div className="row flex items-center gap-3 wrap flex-wrap">
          <label>
            确认时取代
            <Select
              value={replace}
              disabled={busy || locked}
              onValueChange={(nextValue) => setReplace(nextValue)}
            >
              <Select.Option value="">不取代其他记忆</Select.Option>
              {rows
                .filter(
                  (item) =>
                    item.id !== row.id &&
                    item.status === 'active' &&
                    item.protection_level !== 'locked' &&
                    (item.memory_slot ?? 'user') === memorySlot,
                )
                .map((item) => (
                  <Select.Option value={item.id} key={item.id}>
                    {item.content.slice(0, 70)}
                  </Select.Option>
                ))}
            </Select>
          </label>
          <Button
            disabled={busy || dirty || locked}
            onClick={() =>
              void update({ status: 'active', ...(replace ? { supersedes_id: replace } : {}) })
            }
          >
            确认生效
          </Button>
        </div>
      )}
      <div className="row flex items-center gap-3 wrap flex-wrap">
        {row.status === 'active' && (
          <Button
            className="secondary button-secondary"
            disabled={busy || dirty || locked}
            onClick={() => void update({ status: 'inactive' })}
          >
            停用
          </Button>
        )}
        {row.status === 'inactive' && (
          <Button
            className="secondary button-secondary"
            disabled={busy || dirty || locked}
            onClick={() => void update({ status: 'active' })}
          >
            重新启用
          </Button>
        )}
        {row.status !== 'deleted' && (
          <Button
            className="quiet button-quiet"
            disabled={busy || dirty || locked}
            onClick={() => void update({ status: 'deleted' })}
          >
            删除记忆
          </Button>
        )}
        <Button
          className="quiet button-quiet"
          onClick={async () => {
            try {
              setHistory(await api<Preference[]>(`/api/memories/${row.id}/history`));
            } catch (error) {
              setError(messageOf(error));
            }
          }}
        >
          查看修订记录
        </Button>
        <Button
          className="quiet button-quiet"
          onClick={async () => {
            try {
              setEvidence((await api<Preference>(`/api/memories/${row.id}`)).evidence ?? []);
            } catch (error) {
              setError(messageOf(error));
            }
          }}
        >
          查看来源证据
        </Button>
        {row.source.merged_from && row.status === 'active' && (
          <Button
            className="secondary button-secondary"
            disabled={busy || dirty || locked}
            onClick={() => void action('undo-merge')}
          >
            撤销合并
          </Button>
        )}
      </div>
      {evidence && (
        <ul>
          {evidence.map((item) => (
            <li key={item.id}>
              {item.quote || '人工记录，没有对应的聊天原话。'}
              {item.context_key?.startsWith('conversation:') && (
                <>
                  {' '}
                  · <Link to={`/chat/${item.context_key.slice(13)}`}>来源对话</Link>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      {history && (
        <ol>
          {history.map((item) => (
            <li key={item.revision}>
              修订 {item.revision} · {statusLabel[item.status]} · {item.content}
              {row.status !== 'deleted' && item.revision !== row.revision && (
                <Button
                  className="quiet button-quiet"
                  disabled={busy || dirty || locked}
                  onClick={() => void action('rollback', { target_revision: item.revision })}
                >
                  恢复修订 {item.revision}
                </Button>
              )}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

export function PreferencesPage() {
  const { version, refresh } = useWorkspace();
  const [searchParams, setSearchParams] = useSearchParams();
  const [tick, setTick] = useState(0);
  const rawTab = searchParams.get('tab');
  const initialTab: 'memory' | 'review' | 'curator' =
    rawTab === 'review' || rawTab === 'journey'
      ? 'review'
      : rawTab === 'curator'
        ? 'curator'
        : 'memory';
  const rawKind = searchParams.get('kind');
  const initialKind: 'all' | 'memory' | 'skill' =
    rawKind === 'memory' || rawKind === 'skill' ? rawKind : 'all';
  const [tab, setTab] = useState<'memory' | 'review' | 'curator'>(initialTab);
  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);
  function chooseTab(next: 'memory' | 'review' | 'curator') {
    setTab(next);
    const params = new URLSearchParams(searchParams);
    if (next === 'memory') {
      params.delete('tab');
      params.delete('kind');
    } else {
      params.set('tab', next);
      if (next !== 'review') params.delete('kind');
    }
    setSearchParams(params, { replace: true });
  }
  const [slot, setSlot] = useState<MemorySlot | 'all'>('all');
  const [newSlot, setNewSlot] = useState<MemorySlot>('user');
  const [showDeleted, setShowDeleted] = useState(false);
  const [manageCategories, setManageCategories] = useState(false);
  const categories = useResource<MemoryCategory[]>('/api/memory-categories', tick);
  const rows = useResource<Preference[]>(
    `/api/memories?include_deleted=${showDeleted}`,
    `${version}:${tick}`,
  );
  const [content, setContent] = useState('');
  const [category, setCategory] = useState('');
  const [query, setQuery] = useState('');
  const [topic, setTopic] = useState('');
  const [searchPath, setSearchPath] = useState<string | null>(null);
  const matches = useResource<Preference[]>(searchPath, tick);
  const [selected, setSelected] = useState<Record<string, number>>({});
  const [mergedContent, setMergedContent] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = rows.data?.some((row) => row.classification?.status === 'pending') ?? false;
  useEffect(() => {
    if (!pending) return;
    const timer = setInterval(() => setTick((value) => value + 1), 3000);
    return () => clearInterval(timer);
  }, [pending]);
  const changed = () => {
    setTick((value) => value + 1);
    setSelected({});
    refresh();
  };
  const visibleRows = (searchPath ? matches.data : rows.data)?.filter(
    (row) => slot === 'all' || (row.memory_slot ?? 'user') === slot,
  );
  const revision = String(version) + ':' + String(tick);
  function selectSlot(value: MemorySlot | 'all') {
    setSlot(value);
    setSelected({});
    chooseTab('memory');
    if (value !== 'all') setNewSlot(value);
  }
  const [dialog, setDialog] = useState<'settings' | 'review' | null>(null);
  const settings = useResource<EvolutionSettings>('/api/evolution/settings', revision);
  const pendingChanges = useResource<Change[]>(
    '/api/evolution/changes?review_state=pending_review',
    revision,
  );
  const pendingCount =
    pendingChanges.data?.filter((item) => item.review_state === 'pending_review').length ?? 0;
  return (
    <>
      <PageTitle title="记忆与进化">
        <Button type="button" className="button-secondary" onClick={() => setDialog('review')}>
          立即复盘
        </Button>
        <Button
          type="button"
          className="button-secondary"
          disabled={!settings.data?.slots}
          onClick={() => setDialog('settings')}
        >
          自进化设置
        </Button>
        <Button className="button-secondary" onClick={() => setManageCategories(true)}>
          管理类别
        </Button>
      </PageTitle>
      <section
        aria-label="记忆槽位与自进化状态"
        className="mb-4 rounded-xl border border-line bg-white p-3.5"
      >
        <div className="grid gap-3 md:grid-cols-2">
          {settings.data?.slots &&
            (['user', 'system'] as const).map((key) => (
              <SlotCapacityBar
                key={key}
                slot={key}
                usage={settings.data!.slots[key]}
                selected={slot === key}
                onSelect={() => selectSlot(key)}
              />
            ))}
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-control">
          {slot !== 'all' && (
            <Button type="button" className="button-quiet" onClick={() => selectSlot('all')}>
              全部槽位
            </Button>
          )}
          {settings.data?.slots && (
            <span>
              自动后台复盘 {settings.data.auto_review_enabled ? '已开启' : '已关闭'} · 记忆自动写入{' '}
              {settings.data.memory_auto_write ? '已开启' : '已关闭'} · 技能自动发布{' '}
              {settings.data.skill_auto_write ? '已开启' : '已关闭'} · 今日复盘{' '}
              {settings.data.daily_used} / {settings.data.daily_budget_requests} 次，剩余{' '}
              {settings.data.daily_remaining} 次
            </span>
          )}
        </div>
        <ErrorBox message={settings.error} />
      </section>
      {dialog === 'settings' && settings.data && (
        <EvolutionSettingsDialog
          key={settings.data.revision}
          data={settings.data}
          onClose={() => setDialog(null)}
          onReload={changed}
          onSaved={() => {
            changed();
            setDialog(null);
          }}
        />
      )}
      {dialog === 'review' && (
        <ManualReviewDialog
          onClose={() => setDialog(null)}
          onQueued={() => {
            setDialog(null);
            chooseTab('review');
            changed();
          }}
        />
      )}
      <nav aria-label="记忆与进化视图" className="mb-5 flex flex-wrap gap-1 border-b border-line">
        <button
          type="button"
          className={evolutionTabClass}
          aria-pressed={tab === 'memory'}
          onClick={() => chooseTab('memory')}
        >
          记忆清单
        </button>
        <button
          type="button"
          className={evolutionTabClass}
          aria-pressed={tab === 'review'}
          onClick={() => chooseTab('review')}
        >
          复盘中心
          <PendingCount count={pendingCount} />
        </button>
        <button
          type="button"
          className={evolutionTabClass}
          aria-pressed={tab === 'curator'}
          onClick={() => chooseTab('curator')}
        >
          周期整理
        </button>
      </nav>
      {tab === 'review' ? (
        <LearningJourneyList
          allowKindFilter
          initialKind={initialKind}
          version={revision}
          refreshed={changed}
        />
      ) : tab === 'curator' ? (
        <CuratorPanel version={revision} refresh={changed} />
      ) : (
        <>
          <ErrorBox message={error || rows.error || categories.error} />
          <form
            className="card mb-5.5 rounded-[11px] border border-line bg-white p-6.5 max-md:p-4.5"
            onSubmit={async (e) => {
              e.preventDefault();
              setBusy(true);
              setError('');
              try {
                await send('/api/memories', {
                  content,
                  display_category_id: category || null,
                  memory_slot: newSlot,
                  scope: 'global',
                  topic: '',
                });
                setContent('');
                changed();
              } catch (error) {
                setError(messageOf(error));
              } finally {
                setBusy(false);
              }
            }}
          >
            <label>
              新增长期记忆
              <textarea
                value={content}
                disabled={busy}
                maxLength={2000}
                onChange={(e) => setContent(e.target.value)}
                placeholder="例如：讲新概念时，先解释要解决的问题，再给一个例子。"
              />
            </label>
            <label>
              新记忆槽位
              <Select
                value={newSlot}
                disabled={busy}
                onValueChange={(nextValue) => setNewSlot(nextValue as MemorySlot)}
              >
                <Select.Option value="user">{slotLabels.user}</Select.Option>
                <Select.Option value="system">{slotLabels.system}</Select.Option>
              </Select>
            </label>
            <CategorySelect
              value={category}
              onChange={setCategory}
              categories={categories.data ?? []}
              disabled={busy}
              automatic
            />
            <p className="text-xs text-muted">
              可以选择已有类别，也可以留空自动分类。分类失败不会影响正文保存；新类别可在“管理类别”中添加。
            </p>
            <Button disabled={busy || !content.trim()}>新增记忆</Button>
          </form>
          <form
            className="card mb-5.5 rounded-[11px] border border-line bg-white p-6.5 max-md:p-4.5 row flex items-center gap-3 wrap flex-wrap"
            onSubmit={(e) => {
              e.preventDefault();
              setSearchPath(
                `/api/memories/search?query=${encodeURIComponent(query)}&topic=${encodeURIComponent(topic)}&limit=20`,
              );
            }}
          >
            <label>
              查找相关记忆
              <input value={query} onChange={(e) => setQuery(e.target.value)} maxLength={500} />
            </label>
            <label>
              适用主题（可留空）
              <input value={topic} onChange={(e) => setTopic(e.target.value)} maxLength={200} />
            </label>
            <Button disabled={!query.trim()}>检索记忆</Button>
            {searchPath && (
              <Button
                type="button"
                className="quiet button-quiet"
                onClick={() => setSearchPath(null)}
              >
                返回全部记录
              </Button>
            )}
          </form>
          <ErrorBox message={matches.error} />
          <label className="check m-0 flex-row items-center gap-2 font-normal">
            <input
              type="checkbox"
              checked={showDeleted}
              onChange={(e) => setShowDeleted(e.target.checked)}
            />
            显示已删除记录
          </label>
          {(rows.loading || matches.loading) && <Loading />}
          {visibleRows?.length === 0 && (
            <Empty title={searchPath ? '没有匹配的有效记忆' : '还没有长期记忆'}>
              可手动添加，也可以在对话中明确告诉 Agent 你的背景或以后如何配合你。
            </Empty>
          )}
          {visibleRows?.map((row) => (
            <div key={row.id}>
              {['active', 'pending'].includes(row.status) && row.protection_level !== 'locked' && (
                <label className="check m-0 flex-row items-center gap-2 font-normal">
                  <input
                    type="checkbox"
                    aria-label={`选择合并 ${row.id}`}
                    checked={selected[row.id] === row.revision}
                    onChange={(e) =>
                      setSelected((previous) => {
                        const next = { ...previous };
                        if (e.target.checked) next[row.id] = row.revision;
                        else delete next[row.id];
                        return next;
                      })
                    }
                  />
                  选择合并
                </label>
              )}
              <PreferenceCard
                row={row}
                rows={rows.data ?? []}
                categories={categories.data ?? []}
                onChanged={changed}
              />
            </div>
          ))}
          {Object.keys(selected).length >= 2 && (
            <form
              className="card mb-5.5 rounded-[11px] border border-line bg-white p-6.5 max-md:p-4.5"
              onSubmit={async (e) => {
                e.preventDefault();
                setBusy(true);
                setError('');
                try {
                  await send('/api/memories/merge', {
                    revisions: selected,
                    content: mergedContent,
                  });
                  setMergedContent('');
                  changed();
                } catch (error) {
                  setError(messageOf(error));
                } finally {
                  setBusy(false);
                }
              }}
            >
              <p>
                已选 {Object.keys(selected).length}{' '}
                条。仅可合并用途、范围和主题兼容的记录。原文与来源保留，可撤销合并。
              </p>
              <label>
                合并后的内容
                <textarea
                  value={mergedContent}
                  maxLength={2000}
                  onChange={(e) => setMergedContent(e.target.value)}
                />
              </label>
              <Button disabled={busy || !mergedContent.trim() || Object.keys(selected).length > 10}>
                确认合并
              </Button>
              <Button type="button" className="quiet button-quiet" onClick={() => setSelected({})}>
                取消选择
              </Button>
            </form>
          )}
        </>
      )}
      {manageCategories && (
        <CategoryManager
          categories={categories.data ?? []}
          onChanged={changed}
          onClose={() => setManageCategories(false)}
        />
      )}
    </>
  );
}
