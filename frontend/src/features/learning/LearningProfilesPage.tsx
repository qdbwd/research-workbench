import { ChevronDown } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, messageOf, send, useResource } from '../../shared/api/api';
import { Button } from '../../shared/ui/Button';
import { useFeatureGuide } from '../../shared/ui/FeatureGuide';
import { Select } from '../../shared/ui/Select';
import { StatusPill } from '../../shared/ui/StatusPill';
import { ErrorBox, Loading, Markdown } from '../../shared/ui/components';
import { DetailDialog } from '../../shared/ui/Workbench';
import type { LearningTask } from './LearningPage';

type Profile = {
  id: string;
  task_id: string | null;
  revision: number;
  content: string;
  enabled: boolean;
  source: { kind: string; filename?: string };
  sha256: string;
};
type Preview = { id: string; content: string; sha256: string; notice: string };
type Effective = {
  default: string;
  profiles: Profile[];
  automatic: { id: string; revision: number; content: string; category: string }[];
  task_configuration?: Record<
    string,
    { value: string; source: { kind: string; message_id?: string } }
  >;
};

const configurationLabels: Record<string, string> = {
  purpose: '用途',
  background: '自述基础',
  focus: '重点',
  detail: '详略与讲解方式',
  examples: '例子要求',
  output: '成果要求',
};

function TaskConfigurationEditor({ task, changed }: { task: LearningTask; changed: () => void }) {
  const [values, setValues] = useState<Record<string, string>>(
    Object.fromEntries(
      Object.keys(configurationLabels).map((key) => [key, task.configuration?.[key]?.value ?? '']),
    ),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return (
    <section className="card mb-5.5 rounded-[11px] border border-line bg-white p-6.5 max-md:p-4.5">
      <h2>本任务具体要求</h2>
      <p className="muted text-muted small text-xs">
        这些要求只用于本任务，不自动提升为通用偏好，也不覆盖上方人工文档。
      </p>
      <ErrorBox message={error} />
      {Object.entries(configurationLabels).map(([key, label]) => (
        <label key={key}>
          {label}
          <textarea
            value={values[key]}
            maxLength={3000}
            rows={2}
            onChange={(event) => setValues({ ...values, [key]: event.target.value })}
          />
          {task.configuration?.[key]?.source.message_id &&
            (task.conversation_id && task.conversation_available !== false ? (
              <Link
                className="button button-secondary button-compact max-md:min-h-9"
                to={`/chat/${task.conversation_id}`}
              >
                查看真实对话来源
              </Link>
            ) : (
              <span className="text-xs text-muted">原对话已删除</span>
            ))}
        </label>
      ))}
      <Button
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setError('');
          try {
            await send(`/api/learning-tasks/${task.id}/configuration`, {
              expected_revision: task.revision,
              changes: Object.fromEntries(
                Object.entries(values).map(([key, value]) => [key, value || null]),
              ),
            });
            changed();
          } catch (error) {
            setError(messageOf(error));
          } finally {
            setBusy(false);
          }
        }}
      >
        保存本任务要求
      </Button>
    </section>
  );
}

function TaskConfigurationPanel({ taskId, onChanged }: { taskId: string; onChanged: () => void }) {
  const [tick, setTick] = useState(0);
  const resource = useResource<LearningTask>(`/api/learning-tasks/${taskId}`, tick);
  return (
    <>
      <ErrorBox message={resource.error} />
      {resource.loading && <Loading />}
      {resource.data && (
        <TaskConfigurationEditor
          key={`${taskId}:${resource.data.revision}`}
          task={resource.data}
          changed={() => {
            setTick((value) => value + 1);
            onChanged();
          }}
        />
      )}
      {resource.data && (
        <ConfigurationReuse
          key={`reuse:${taskId}:${resource.data.revision}`}
          task={resource.data}
          changed={() => {
            setTick((value) => value + 1);
            onChanged();
          }}
        />
      )}
      <Button variant="secondary" compact onClick={() => setTick((value) => value + 1)}>
        重新加载任务要求（放弃未保存修改）
      </Button>
    </>
  );
}

function ConfigurationReuse({ task, changed }: { task: LearningTask; changed: () => void }) {
  const tasks = useResource<LearningTask[]>('/api/learning-tasks');
  const [sourceId, setSourceId] = useState(task.id);
  const history = useResource<LearningTask[]>(`/api/learning-tasks/${sourceId}/history`);
  const [revision, setRevision] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const selected = history.data?.find((row) => String(row.revision) === revision);
  return (
    <DetailDialog className="mb-5" title="比较、恢复或复用任务要求">
      <p>
        选择固定版本后预览；应用会替换本任务具体要求。不会复制任务进度、预算、授权或人工角色正文。人工正文可以通过上方导入、导出复用。
      </p>
      <ErrorBox message={error || tasks.error || history.error} />
      <label>
        来源任务
        <Select
          value={sourceId}
          onValueChange={(nextValue) => {
            setSourceId(nextValue);
            setRevision('');
          }}
        >
          {tasks.data?.map((row) => (
            <Select.Option key={row.id} value={row.id}>
              {row.title}
            </Select.Option>
          ))}
        </Select>
      </label>
      <label>
        来源修订
        <Select value={revision} onValueChange={(nextValue) => setRevision(nextValue)}>
          <Select.Option value="">选择要比较的修订</Select.Option>
          {history.data?.map((row) => (
            <Select.Option key={row.revision} value={row.revision}>
              修订 {row.revision}
            </Select.Option>
          ))}
        </Select>
      </label>
      {selected && (
        <>
          <div className="max-w-full overflow-x-auto"><table>
            <thead>
              <tr>
                <th>要求</th>
                <th>当前内容</th>
                <th>选中版本</th>
              </tr>
            </thead>
            <tbody>
              {Object.entries(configurationLabels).map(([key, label]) => (
                <tr key={key}>
                  <td>{label}</td>
                  <td>{task.configuration?.[key]?.value ?? '（无）'}</td>
                  <td>{selected.configuration?.[key]?.value ?? '（无）'}</td>
                </tr>
              ))}
            </tbody>
          </table></div>
          <Button
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              setError('');
              try {
                await send(`/api/learning-tasks/${task.id}/configuration-reuse`, {
                  expected_revision: task.revision,
                  source_task_id: selected.id,
                  source_revision: selected.revision,
                });
                changed();
              } catch (error) {
                setError(messageOf(error));
              } finally {
                setBusy(false);
              }
            }}
          >
            应用已预览的任务要求
          </Button>
        </>
      )}
    </DetailDialog>
  );
}

/** 表单绑定加载时的修订；后台出现新编辑时由服务拒绝覆盖，用户文字仍留在表单。 */
function ProfileEditor({
  profile,
  changed,
  onReload,
}: {
  profile: Profile;
  changed: () => void;
  onReload: () => void;
}) {
  const [content, setContent] = useState(profile.content);
  const [history, setHistory] = useState<Profile[] | null>(null);
  const [compareRevision, setCompareRevision] = useState<number | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const menuRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  async function change(path: string, body: unknown, method = 'POST') {
    setBusy(true);
    setError('');
    try {
      await send(`/api/learning-profiles/${profile.id}${path}`, body, method);
      changed();
    } catch (error) {
      setError(messageOf(error));
    } finally {
      setBusy(false);
    }
  }
  const previous = history?.find((row) => row.revision === compareRevision);
  return (
    <section className="mb-4 grid gap-3 rounded-xl border border-line bg-white p-5 max-md:p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="m-0 text-[15px] font-semibold">
            {profile.task_id ? '本任务个性化偏好' : '我的讲解与追问偏好'}
          </h2>
          <StatusPill tone={profile.enabled ? 'success' : 'neutral'}>
            {profile.enabled ? '已启用' : '已停用'} · 修订 {profile.revision}
          </StatusPill>
          <span className="text-xs text-muted">
            来源：
            {profile.source.kind === 'import'
              ? `导入 ${profile.source.filename}`
              : profile.source.kind === 'default'
                ? '默认空白'
                : '人工编辑'}
          </span>
        </div>
        <div ref={menuRef} className="relative inline-block">
          <button
            type="button"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            disabled={busy}
            onClick={() => setMenuOpen((value) => !value)}
            className="inline-flex min-h-8 cursor-pointer items-center gap-1.5 rounded-lg border border-line bg-white px-2.5 py-1 text-xs font-medium text-ink transition-colors hover:bg-canvas disabled:cursor-not-allowed disabled:opacity-50"
          >
            <span>更多操作</span>
            <ChevronDown size={13} aria-hidden="true" />
          </button>
          {menuOpen && (
            <div
              role="menu"
              aria-label="学习风格更多操作"
              className="absolute left-0 z-30 mt-1.5 min-w-[196px] rounded-[11px] border border-line bg-white p-1.5 shadow-[0_10px_28px_rgba(17,24,39,0.12)] md:right-0 md:left-auto"
            >
              <button
                type="button"
                role="menuitem"
                disabled={busy}
                onClick={() => {
                  setMenuOpen(false);
                  fileInputRef.current?.click();
                }}
                className="flex w-full cursor-pointer items-center rounded-lg border-0 bg-transparent px-2.5 py-2 text-left text-[12.5px] text-ink hover:bg-canvas"
              >
                导入 Markdown 配置…
              </button>
              <a
                role="menuitem"
                href={`/api/learning-profiles/${profile.id}/export`}
                download
                onClick={() => setMenuOpen(false)}
                className="flex w-full items-center rounded-lg border-0 bg-transparent px-2.5 py-2 text-left text-[12.5px] text-ink hover:bg-canvas hover:no-underline"
              >
                导出当前配置
              </a>
              <button
                type="button"
                role="menuitem"
                disabled={busy}
                onClick={async () => {
                  setMenuOpen(false);
                  try {
                    const rows = await api<Profile[]>(
                      `/api/learning-profiles/${profile.id}/history`,
                    );
                    setHistory(rows);
                    setCompareRevision(rows[0]?.revision ?? null);
                  } catch (failure) {
                    setError(messageOf(failure));
                  }
                }}
                className="flex w-full cursor-pointer items-center rounded-lg border-0 bg-transparent px-2.5 py-2 text-left text-[12.5px] text-ink hover:bg-canvas"
              >
                版本历史与恢复
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={busy}
                onClick={() => {
                  setMenuOpen(false);
                  onReload();
                }}
                className="flex w-full cursor-pointer items-center rounded-lg border-0 bg-transparent px-2.5 py-2 text-left text-[12.5px] text-ink hover:bg-canvas"
              >
                重新加载最新配置
              </button>
              <div className="my-1 h-px bg-line" role="separator" />
              <button
                type="button"
                role="menuitem"
                disabled={busy}
                onClick={() => {
                  setMenuOpen(false);
                  void change(
                    '',
                    { expected_revision: profile.revision, enabled: !profile.enabled },
                    'PATCH',
                  );
                }}
                className={
                  'flex w-full cursor-pointer items-center rounded-lg border-0 bg-transparent px-2.5 py-2 text-left text-[12.5px] hover:bg-canvas ' +
                  (profile.enabled ? 'text-danger' : 'text-brand')
                }
              >
                {profile.enabled ? '停用当前自定义风格' : '启用当前自定义风格'}
              </button>
            </div>
          )}
        </div>
      </div>
      <ErrorBox message={error} />
      <label className="m-0 grid gap-1.5 text-xs font-medium text-control">
        <span className="sr-only">人工配置正文</span>
        <textarea
          aria-label="人工配置正文"
          value={content}
          maxLength={20000}
          rows={8}
          className="scrollbar-subtle min-h-[150px] w-full rounded-[10px] border border-line bg-white px-3 py-2.5 text-[13px] leading-relaxed text-ink"
          onChange={(e) => setContent(e.target.value)}
          placeholder={
            profile.task_id
              ? '本任务的用途、范围、自述基础、重点、例子与成果要求。'
              : '例如：先讲清要解决的核心问题，再给 1 个真实反例；每次只提 1 个直击盲区的追问。'
          }
        />
      </label>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs text-muted">
          自动记忆不会覆盖你在这里手写的正文；修改将在下一次学习运行生效。
        </span>
        <Button
          compact
          className="min-h-8 max-md:min-h-9"
          variant={profile.task_id ? 'secondary' : 'primary'}
          disabled={busy}
          onClick={() => void change('', { expected_revision: profile.revision, content }, 'PATCH')}
        >
          保存偏好
        </Button>
      </div>
      <input
        ref={fileInputRef}
        type="file"
        aria-label="导入 Markdown / SKILL.md"
        accept=".md,text/markdown"
        disabled={busy}
        className="sr-only"
        onChange={async (e) => {
          const file = e.target.files?.[0];
          if (!file) return;
          setBusy(true);
          setError('');
          setPreview(null);
          try {
            if (file.size > 80000) throw new Error('文件过大，请使用20000字符以内的配置。');
            setPreview(
              await send<Preview>(`/api/learning-profiles/${profile.id}/import-preview`, {
                expected_revision: profile.revision,
                filename: file.name,
                content: await file.text(),
              }),
            );
          } catch (error) {
            setError(messageOf(error));
          } finally {
            setBusy(false);
            e.target.value = '';
          }
        }}
      />
      {preview && (
        <div className="grid gap-2.5 rounded-xl border border-[#cde0d8] bg-[#eef5f2]/60 p-4">
          <h3 className="m-0 text-sm font-semibold">待应用的导入内容</h3>
          <p className="m-0 text-xs text-control">{preview.notice}</p>
          <p className="m-0 text-xs text-muted">
            仅作为风格说明文本使用；不会执行脚本或开启工具。导入后会替换这一层手写正文。
          </p>
          <div className="rounded-lg border border-line bg-white p-3">
            <Markdown text={preview.content} />
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              compact
              disabled={busy}
              onClick={() =>
                void change('/import-apply', {
                  preview_id: preview.id,
                  expected_hash: preview.sha256,
                })
              }
            >
              确认应用导入
            </Button>
            <Button variant="secondary" compact onClick={() => setPreview(null)}>
              放弃导入
            </Button>
          </div>
        </div>
      )}
      {history && (
        <div className="grid gap-3 rounded-xl border border-line bg-canvas p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="m-0 flex items-start gap-2 text-left text-xs font-medium text-control">
              比较历史版本
              <Select
                className="w-[150px]"
                value={compareRevision ?? ''}
                onValueChange={(nextValue) => setCompareRevision(Number(nextValue))}
              >
                {history.map((row) => (
                  <Select.Option key={row.revision} value={row.revision}>
                    修订 {row.revision}
                  </Select.Option>
                ))}
              </Select>
            </label>
            <Button variant="secondary" compact onClick={() => setHistory(null)}>
              收起历史
            </Button>
          </div>
          {previous && (
            <div className="grid gap-3 md:grid-cols-2">
              <section className="rounded-lg border border-line bg-white p-3.5">
                <h3 className="mt-0 mb-2 text-xs font-semibold text-muted">
                  历史修订 {previous.revision}
                </h3>
                <Markdown text={previous.content || '（无手写偏好）'} />
              </section>
              <section className="rounded-lg border border-line bg-white p-3.5">
                <h3 className="mt-0 mb-2 text-xs font-semibold text-brand">
                  当前修订 {profile.revision}
                </h3>
                <Markdown text={profile.content || '（无手写偏好）'} />
              </section>
            </div>
          )}
          {previous && previous.revision !== profile.revision && (
            <div>
              <Button
                compact
                disabled={busy}
                onClick={() =>
                  void change('/rollback', {
                    expected_revision: profile.revision,
                    target_revision: previous.revision,
                  })
                }
              >
                恢复为修订 {previous.revision} 的内容
              </Button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

function ProfilePanel({ taskId, onChanged }: { taskId?: string; onChanged: () => void }) {
  const [tick, setTick] = useState(0);
  const resource = useResource<Profile>(
    `/api/learning-profiles${taskId ? `?task_id=${encodeURIComponent(taskId)}` : ''}`,
    tick,
  );
  return (
    <>
      <ErrorBox message={resource.error} />
      {resource.loading && <Loading />}
      {resource.data && (
        <ProfileEditor
          key={`${resource.data.id}:${resource.data.revision}`}
          profile={resource.data}
          onReload={() => setTick((value) => value + 1)}
          changed={() => {
            setTick((value) => value + 1);
            onChanged();
          }}
        />
      )}
    </>
  );
}

export function useProfilesGuide() {
  return useFeatureGuide('使用说明', {
    purpose:
      '配置你的个人讲解与追问偏好，会自动传给学习助手和「读者替身」子智能体（后者启停在「智能体设置 → 子智能体」管理）。',
    steps: [
      '在左侧写明偏好的讲解顺序、举例方式或追问深度，保存后下一次学习运行生效。',
      '右侧自动汇总「记忆清单」中的用户画像记忆，无需重复填写；低频的导入、导出与历史版本恢复已收进卡片右上角「更多操作」。',
    ],
  });
}

export function GlobalLearningProfilesPanel() {
  return <ProfilesPanel />;
}

export function TaskLearningProfilesPanel({
  taskId,
  onChanged,
}: {
  taskId: string;
  onChanged?: () => void;
}) {
  return <ProfilesPanel key={taskId} taskId={taskId} onChanged={onChanged} />;
}

function ProfilesPanel({ taskId, onChanged }: { taskId?: string; onChanged?: () => void }) {
  const [tick, setTick] = useState(0);
  const effective = useResource<Effective>(
    `/api/learning-profiles/effective${taskId ? `?task_id=${encodeURIComponent(taskId)}` : ''}`,
    tick,
  );
  const refresh = () => setTick((value) => value + 1);
  return (
    <>
      <div className="grid items-start gap-4 [overflow-wrap:anywhere] lg:grid-cols-[minmax(0,1fr)_320px] max-md:[&_.button]:min-h-9 max-md:[&_button]:min-h-9">
        <div className="min-w-0">
          <ProfilePanel taskId={taskId} onChanged={refresh} />
          {taskId && (
            <TaskConfigurationPanel
              key={`requirements-${taskId}`}
              taskId={taskId}
              onChanged={() => {
                refresh();
                onChanged?.();
              }}
            />
          )}
          <section className="mb-4 grid gap-3 rounded-xl border border-line bg-white p-5 max-md:p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="m-0 text-[15px] font-semibold">
                {taskId ? '本任务完整生效预览' : '完整生效配置预览'}
              </h2>
              <a
                className="button button-secondary button-compact min-h-8"
                href={`/api/learning-profiles/effective/export${taskId ? `?task_id=${encodeURIComponent(taskId)}` : ''}`}
                download
              >
                导出当前完整角色说明
              </a>
            </div>
            <ErrorBox message={effective.error} />
            {effective.loading && <Loading />}
            {effective.data && (
              <div className="grid gap-3 text-[13px]">
                <div className="rounded-lg border border-line bg-canvas p-3.5">
                  <h3 className="mt-0 mb-1.5 text-xs font-semibold text-muted">默认职责</h3>
                  <Markdown text={effective.data.default} />
                </div>
                {effective.data.profiles.map((row) => (
                  <div key={row.id} className="rounded-lg border border-line bg-white p-3.5">
                    <h3 className="mt-0 mb-1.5 text-xs font-semibold text-brand">
                      {row.task_id ? '本任务手写偏好' : '通用手写偏好'} · 修订 {row.revision}
                    </h3>
                    <Markdown text={row.content || '（无手写偏好）'} />
                  </div>
                ))}
                {Object.keys(effective.data.task_configuration ?? {}).length > 0 && (
                  <div className="rounded-lg border border-line bg-canvas p-3.5">
                    <h3 className="mt-0 mb-1.5 text-xs font-semibold text-muted">本任务具体要求</h3>
                    {Object.entries(effective.data.task_configuration ?? {}).map(([key, entry]) => (
                      <p key={key} className="my-1">
                        <strong>{configurationLabels[key] ?? key}：</strong>
                        {entry.value}
                      </p>
                    ))}
                  </div>
                )}
              </div>
            )}
          </section>
        </div>

        <aside className="min-w-0 lg:sticky lg:top-4">
          <section className="grid gap-3 rounded-xl border border-line bg-white p-4">
            <div className="flex items-center justify-between gap-2">
              <h2 className="m-0 text-[14px] font-semibold">自动关联的用户画像记忆</h2>
              <Link className="button button-secondary button-compact min-h-8" to="/memories">
                去维护 ↗
              </Link>
            </div>
            <p className="m-0 text-xs leading-relaxed text-muted">
              只从「用户画像（user）」槽位选择有效长期记忆，全局或按主题注入学习助手与读者替身。「环境与系统知识（system）」仅用于
              Agent 工作经验。
            </p>
            {effective.loading && !effective.data && <Loading />}
            {effective.data &&
              (effective.data.automatic.length > 0 ? (
                <ul className="m-0 grid list-none gap-2 p-0">
                  {effective.data.automatic.map((row) => (
                    <li
                      key={row.id}
                      className="rounded-[10px] border border-line bg-canvas p-2.5 text-xs leading-relaxed text-ink"
                    >
                      <div>{row.content}</div>
                      <div className="mt-1.5">
                        <Link
                          className="text-[11.5px] font-medium text-brand hover:underline"
                          to="/memories"
                        >
                          来源记忆 · 修订 {row.revision} ↗
                        </Link>
                      </div>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="m-0 rounded-[10px] border border-dashed border-line bg-canvas p-3 text-xs text-muted">
                  当前没有自动关联的用户画像记忆，可前往「记忆与进化」添加。
                </p>
              ))}
          </section>
        </aside>
      </div>
    </>
  );
}
