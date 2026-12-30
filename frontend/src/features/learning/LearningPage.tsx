import { MoreActions } from '../../shared/ui/ActionDisclosure';
import { GlobalLearningProfilesPanel, TaskLearningProfilesPanel, useProfilesGuide } from './LearningProfilesPage';
import { PageTabs } from '../../shared/ui/PageTabs';
import { Select } from '../../shared/ui/Select';
import { ExternalLink, Plus, Trash2 } from 'lucide-react';
import { Dialog } from '../../shared/ui/Dialog';
import { useFeatureGuide } from '../../shared/ui/FeatureGuide';
import { StatusPill } from '../../shared/ui/StatusPill';
import { Button } from '../../shared/ui/Button';
import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { messageOf, send, useResource } from '../../shared/api/api';
import { Empty, ErrorBox, Loading, PageTitle } from '../../shared/ui/components';
import { BackLink } from '../../shared/ui/Workbench';
import { useWorkspace } from '../../shared/state/workspace';
import type { Conversation } from '../../shared/types/types';

type Unit = {
  id?: string;
  key: string;
  title: string;
  goal: string;
  dependencies: string[];
  status?: string;
  model_calls?: number;
  tool_calls?: number;
  searches?: number;
  draft_id?: string | null;
  result_version_id?: string | null;
  stop_reason?: string | null;
};
export type LearningTask = {
  selected?: boolean;
  id: string;
  conversation_id: string | null;
  conversation_available?: boolean;
  revision: number;
  requirements_revision: number;
  title: string;
  goal: string;
  scope: string;
  topic: string;
  mode: 'interactive' | 'delegated';
  status: string;
  auto_publish: boolean;
  configuration?: Record<string, { value: string; source: { kind: string; message_id?: string } }>;
  units: Unit[];
  stop_reason?: string;
  memory_count?: number;
};
const statuses: Record<string, string> = {
  draft: '待明确范围',
  active: '进行中',
  paused: '已暂停',
  waiting: '等待处理',
  completed: '已完成',
  partial: '部分完成',
  cancelled: '已取消',
  pending: '待开始',
  drafting: '整理中',
  reading: '读者追问',
  reviewing: '审读中',
  ready: '待保存',
  published: '已保存',
  blocked: '受阻',
  dependency_blocked: '前置单元受阻',
  awaiting_approval: '等待确认保存',
};

export function useLearningGuide(initiallyOpen = false) {
  return useFeatureGuide('使用说明', {
    purpose: '把长篇资料或专题拆成有序学习单元，通过整理、读者追问和审读沉淀为知识文章。',
    steps: [
      '新建学习任务并挂载资料后，按单元逐步生成草稿、追问盲区并审读打磨。',
      '默认由你确认后再发布到知识库；也可在任务配置里为已确认范围开启通过审读后自动保存。',
    ],
  }, { initiallyOpen });
}

const ended = (status: string) => ['completed', 'cancelled'].includes(status);
const resumable = (status: string) => ['paused', 'waiting', 'partial'].includes(status);

function learningTone(status?: string) {
  if (status === 'blocked' || status === 'dependency_blocked') return 'danger';
  if (status === 'paused' || status === 'waiting' || status === 'awaiting_approval') return 'warning';
  if (status === 'active' || status === 'completed' || status === 'published') return 'success';
  return 'neutral';
}

type Collaboration = {
  id: string;
  unit_id: string;
  role: 'reader' | 'reviewer';
  status: string;
  round: number;
  child_run_id: string | null;
  draft_id: string;
  draft_revision: number;
  requirements_revision: number;
  read_ranges: [number, number][];
  material_length: number;
  error: string | null;
  report: {
    verdict?: string;
    sufficient?: boolean;
    summary?: string;
    questions?: { question: string; reason: string }[];
    findings?: { severity: string; problem: string; location: string; evidence: string }[];
    reader_resolutions?: { question_id: string; resolved: boolean; explanation: string }[];
  };
};

function useActiveRefresh(active: boolean, set: React.Dispatch<React.SetStateAction<number>>) {
  useEffect(() => {
    if (!active) return;
    const tick = () => { if (!document.hidden) set(n=>n+1); };
    let timer: number | undefined;
    const visibility = () => { window.clearInterval(timer);if (!document.hidden) { tick();timer=window.setInterval(tick,3000); } };
    if (!document.hidden) timer=window.setInterval(tick,3000);
    document.addEventListener('visibilitychange',visibility);
    return ()=>{ window.clearInterval(timer);document.removeEventListener('visibilitychange',visibility); };
  },[active,set]);
}

function CollaborationPanel({ taskId }: { taskId: string }) {
  const [tick, setTick] = useState(0);
  const task = useResource<LearningTask>(`/api/learning-tasks/${taskId}`, tick);
  const reports = useResource<Collaboration[]>(`/api/learning-tasks/${taskId}/collaboration`, tick);
  const advances = useResource<
    {
      id: string;
      unit_id: string;
      run_id: string;
      sequence: number;
      status: string;
      reason: string | null;
    }[]
  >(`/api/learning-tasks/${taskId}/advances`, tick);
  useActiveRefresh(task.data?.status === 'active',setTick);
  return (
    <section className="card mb-5.5 rounded-[11px] border border-line bg-white p-6.5 max-md:p-4.5">
      <h2>当前进展与协作记录</h2>
      <ErrorBox message={task.error || reports.error || advances.error} />
      <Button variant="secondary" compact onClick={() => setTick((v) => v + 1)}>
        刷新进展
      </Button>
      {task.data && (
        <p>
          {statuses[task.data.status] ?? task.data.status} · {task.data.stop_reason}
        </p>
      )}
      {task.data?.units.map((unit) => (
        <div
          className="mb-3 rounded-xl border border-line bg-white p-4"
          key={unit.key}
        >
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="m-0 break-words text-sm font-semibold">{unit.title}</h3>
            <StatusPill tone={learningTone(unit.status)}>{statuses[unit.status ?? 'pending'] ?? unit.status}</StatusPill>
          </div>
          <p>{unit.goal}</p>
          <p className="muted text-muted small text-xs">
            本单元累计：{unit.model_calls ?? 0} 次模型请求，{unit.tool_calls ?? 0} 次工具尝试，
            {unit.searches ?? 0} 次搜索。恢复后继续累计。
          </p>
          {(advances.data ?? [])
            .filter((step) => step.unit_id === unit.id)
            .map((step) => (
              <p key={step.id}>
                {task.data?.conversation_available === false ? (
                  <span>第 {step.sequence} 次推进（原会话已删除）</span>
                ) : (
                  <Link className="button button-secondary button-compact" to={`/runs/${step.run_id}`}>第 {step.sequence} 次推进</Link>
                )}{' '}
                · {statuses[step.status] ?? step.status}
                {step.reason ? `：${step.reason}` : ''}
              </p>
            ))}
          {unit.stop_reason && (
            <p className="notice border-l-[3px] border-[#c0a76b] bg-[#fef3c7] px-4 py-3 text-[13px] [overflow-wrap:anywhere]">
              {unit.stop_reason}
            </p>
          )}
          {unit.draft_id && (
            <Link className="button button-secondary button-compact" to={`/knowledge/reviews/${unit.draft_id}`}>查看草稿或保存结果</Link>
          )}
          {(reports.data ?? [])
            .filter((report) => report.unit_id === unit.id)
            .map((report) => (
              <article key={report.id}>
                <h4>
                  {report.role === 'reader' ? '读者追问' : '独立审读'} · 第 {report.round} 轮
                </h4>
                <p className="muted text-muted small text-xs">
                  草稿修订 {report.draft_revision} · 任务要求修订 {report.requirements_revision} ·
                  {report.status === 'completed'
                    ? '已形成报告'
                    : report.status === 'pending'
                      ? '执行中'
                      : '报告未通过程序检查'}
                </p>
                {report.child_run_id && task.data?.conversation_available !== false && (
                  <Link className="button button-secondary button-compact" to={`/runs/${report.child_run_id}`}>查看实际子任务</Link>
                )}
                <p>
                  已提供{' '}
                  {report.read_ranges.reduce((total, [start, end]) => total + end - start, 0)} /{' '}
                  {report.material_length} 字符的固定材料
                </p>
                {report.error && (
                  <p className="notice border-l-[3px] border-[#c0a76b] bg-[#fef3c7] px-4 py-3 text-[13px] [overflow-wrap:anywhere]">
                    {report.error}
                  </p>
                )}
                {report.report.verdict && (
                  <p>
                    {report.report.verdict === 'pass'
                      ? '模型报告通过；正式保存仍检查当前版本与权限。'
                      : '模型建议修订。'}
                  </p>
                )}
                <p>{report.report.summary}</p>
                {report.report.questions?.map((question, index) => (
                  <p key={index}>
                    <strong>{question.question}</strong>
                    <br />
                    {question.reason}
                  </p>
                ))}
                {report.report.findings?.map((finding, index) => (
                  <div key={index}>
                    <p>
                      <strong>
                        {finding.severity === 'blocking' ? '需要处理' : '建议'}：{finding.problem}
                      </strong>
                    </p>
                    <p>
                      位置：{finding.location}；依据：{finding.evidence}
                    </p>
                  </div>
                ))}
                {report.report.reader_resolutions?.map((resolution) => (
                  <p key={resolution.question_id}>
                    {resolution.resolved ? '已回应读者问题' : '读者问题仍未解决'}：
                    {resolution.explanation}
                  </p>
                ))}
              </article>
            ))}
        </div>
      ))}
    </section>
  );
}

function ConversationLearning({ conversationId }: { conversationId: string }) {
  const { version, refresh } = useWorkspace();
  const rows = useResource<LearningTask[]>(
    `/api/learning-tasks?conversation_id=${encodeURIComponent(conversationId)}`,
    version,
  );
  const current = rows.data?.find((row) => row.selected);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  if (!current && !rows.error && !error) return null;
  return (
    <section className="card mb-5.5 rounded-[11px] border border-line bg-white p-6.5 max-md:p-4.5">
      <ErrorBox message={error || rows.error} />
      {current ? (
        <>
          <div className="row flex items-center gap-3 wrap flex-wrap">
            <strong>{current.title}</strong>
            <span>
              {current.mode === 'interactive' ? '交互学习' : '委托整理'} ·{' '}
              {statuses[current.status] ?? current.status}
            </span>
            <Link className="button button-secondary button-compact" to={`/learning/${current.id}`}>框架、进展与运行控制</Link>
            <Link className="button button-secondary button-compact" to={`/learning/${current.id}?tab=profiles`}>学习配置</Link>
          </div>
          {(rows.data?.length ?? 0) > 1 && (
            <label>
              当前学习任务
              <Select
                value={current.id}
                disabled={busy}
                onValueChange={async (nextValue) => {
                  setBusy(true);
                  setError('');
                  try {
                    await send(`/api/learning-tasks/${nextValue}/select`);
                    refresh();
                  } catch (error) {
                    setError(messageOf(error));
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                {rows.data?.map((row) => (
                  <Select.Option key={row.id} value={row.id}>
                    {row.title}
                  </Select.Option>
                ))}
              </Select>
            </label>
          )}
        </>
      ) : null}
    </section>
  );
}

function TaskEditor({ task, changed }: { task: LearningTask; changed: () => void }) {
  const [controlTick, setControlTick] = useState(0);
  const latest = useResource<LearningTask>(`/api/learning-tasks/${task.id}`, controlTick);
  const controlTask = latest.data ?? task;
  useActiveRefresh(controlTask.status === 'active',setControlTick);
  const [title, setTitle] = useState(task.title);
  const [goal, setGoal] = useState(task.goal);
  const [scope, setScope] = useState(task.scope);
  const [topic, setTopic] = useState(task.topic);
  const [mode, setMode] = useState(task.mode);
  const [units, setUnits] = useState(task.units);
  const [autoPublish, setAutoPublish] = useState(task.auto_publish);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const navigate = useNavigate();
  const workspace = useWorkspace();
  async function action(path: string, body?: unknown, method = 'POST') {
    setBusy(true);
    setError('');
    try {
      await send(`/api/learning-tasks/${task.id}${path}`, body, method);
      changed();
      workspace.refresh();
    } catch (error) {
      setError(messageOf(error));
    } finally {
      setBusy(false);
    }
  }
  function editUnit(key: string, patch: Partial<Unit>) {
    setUnits((rows) => rows.map((row) => (row.key === key ? { ...row, ...patch } : row)));
  }
  return (
    <>
      <p>
        {statuses[controlTask.status] ?? controlTask.status} · 要求修订 {task.requirements_revision}
      </p>
      {controlTask.stop_reason && (
        <p className="notice border-l-[3px] border-[#c0a76b] bg-[#fef3c7] px-4 py-3 text-[13px] [overflow-wrap:anywhere]">
          {controlTask.stop_reason}
        </p>
      )}
      {task.conversation_available === false && (
        <p className="notice border-l-[3px] border-[#c0a76b] bg-[#fef3c7] px-4 py-3 text-[13px] [overflow-wrap:anywhere]">
          原会话已删除。学习目标、成果与配置保留，可在新建任务后通过「学习风格与偏好」复用。
        </p>
      )}
      <ErrorBox message={error} />
      <div className="row flex items-center gap-3 wrap flex-wrap">
        <Button variant="secondary"
          disabled={busy || !task.conversation_id || task.conversation_available === false}
          onClick={async () => {
            setBusy(true);
            setError('');
            try {
              await send(`/api/learning-tasks/${task.id}/select`);
              workspace.refresh();
              navigate(`/chat/${task.conversation_id}`);
            } catch (error) {
              setError(messageOf(error));
            } finally {
              setBusy(false);
            }
          }}
        >
          切换到此任务并进入对话
        </Button>
      </div>
      <section className="card mb-5.5 rounded-[11px] border border-line bg-white p-6.5 max-md:p-4.5">
        <h2>任务要求与初始框架</h2>
        <p>
          框架可以在聊天中逐步形成，也可以在此编辑。修改要求会撤回旧范围的自动保存许可，已有成果和累计进度保留。
        </p>
        <label>
          任务标题
          <input value={title} maxLength={300} onChange={(e) => setTitle(e.target.value)} />
        </label>
        <label>
          目标与用途
          <textarea value={goal} maxLength={10000} onChange={(e) => setGoal(e.target.value)} />
        </label>
        <label>
          内容范围与成果要求
          <textarea value={scope} maxLength={10000} onChange={(e) => setScope(e.target.value)} />
        </label>
        <label>
          记忆适用主题
          <input value={topic} maxLength={200} onChange={(e) => setTopic(e.target.value)} />
        </label>
        <label>
          学习模式
          <Select value={mode} onValueChange={(nextValue) => setMode(nextValue as typeof mode)}>
            <Select.Option value="interactive">交互学习：你决定方向，Agent引导</Select.Option>
            <Select.Option value="delegated">委托整理：按确认范围持续推进</Select.Option>
          </Select>
        </label>
        {units.map((unit, index) => (
          <section
            className="mb-3 rounded-xl border border-line bg-white p-4"
            key={unit.key}
          >
            <div className="mb-3 flex flex-wrap items-center gap-2">
              <h3 className="m-0 text-sm font-semibold">知识单元 {index + 1}</h3>
              <StatusPill tone={learningTone(unit.status)}>{statuses[unit.status ?? 'pending'] ?? unit.status}</StatusPill>
            </div>
            <label>
              单元标题
              <input
                value={unit.title}
                maxLength={300}
                onChange={(e) => editUnit(unit.key, { title: e.target.value })}
              />
            </label>
            <label>
              要解决的问题
              <textarea
                value={unit.goal}
                maxLength={10000}
                onChange={(e) => editUnit(unit.key, { goal: e.target.value })}
              />
            </label>
            <label>
              前置单元（可多选）
              <Select
                multiple
                value={unit.dependencies}
                onValueChange={(nextValue) => editUnit(unit.key, {
                    dependencies: nextValue,
                  })
                }
              >
                {units
                  .filter((other) => other.key !== unit.key)
                  .map((other) => (
                    <Select.Option key={other.key} value={other.key}>
                      {other.title || '未命名单元'}
                    </Select.Option>
                  ))}
              </Select>
            </label>
            <Button
              variant="secondary" compact
              disabled={busy}
              onClick={() => setUnits((rows) => rows.filter((row) => row.key !== unit.key))}
            >
              移除此单元
            </Button>
            {unit.stop_reason && <p>{unit.stop_reason}</p>}
            {unit.draft_id && (
              <Link className="button button-secondary button-compact" to={`/knowledge/reviews/${unit.draft_id}`}>查看草稿或保存结果</Link>
            )}
          </section>
        ))}
        <div className="row flex items-center gap-3 wrap flex-wrap">
          <Button
            className="secondary button-secondary"
            disabled={units.length >= 50}
            onClick={() =>
              setUnits((rows) => [
                ...rows,
                {
                  key: crypto.randomUUID(),
                  title: '',
                  goal: '',
                  dependencies: [],
                },
              ])
            }
          >
            添加知识单元
          </Button>
          <Button
            disabled={
              busy ||
              !title.trim() ||
              !goal.trim() ||
              units.some((u) => !u.title.trim() || !u.goal.trim())
            }
            onClick={() =>
              void action(
                '',
                {
                  expected_revision: task.revision,
                  title,
                  goal,
                  scope,
                  topic,
                  mode,
                  units: units.map(({ key, title, goal, dependencies }) => ({
                    key,
                    title,
                    goal,
                    dependencies,
                  })),
                },
                'PATCH',
              )
            }
          >
            保存要求和框架
          </Button>
        </div>
      </section>
      <section className="card mb-5.5 rounded-[11px] border border-line bg-white p-6.5 max-md:p-4.5">
        <h2>确认与运行控制</h2>
        <p>
          确认针对已保存的要求。委托整理需要有限的知识单元；允许自动保存后，仍须通过该版本草稿的独立审读。
        </p>
        <label className="check m-0 flex-row items-center gap-2 font-normal">
          <input
            type="checkbox"
            checked={autoPublish}
            disabled={!task.conversation_id || task.conversation_available === false}
            onChange={(e) => setAutoPublish(e.target.checked)}
          />
          允许在已确认范围内通过审读后自动保存
        </label>
        <div className="row flex items-center gap-3 wrap flex-wrap">
          <Button
            disabled={busy || !task.conversation_id || task.conversation_available === false}
            onClick={() =>
              void action('/confirm', {
                expected_revision: controlTask.revision,
                auto_publish: autoPublish,
              })
            }
          >
            确认已保存的范围
          </Button>
          <Button
            className="secondary button-secondary"
            disabled={busy || controlTask.status !== 'active'}
            onClick={() => void action('/pause', { expected_revision: controlTask.revision })}
          >
            暂停任务
          </Button>
          <Button
            className="secondary button-secondary"
            disabled={
              busy ||
              !task.conversation_id ||
              task.conversation_available === false ||
              !resumable(controlTask.status)
            }
            onClick={() => void action('/resume', { expected_revision: controlTask.revision })}
          >
            继续任务
          </Button>
          <Button
            variant="secondary" compact
            disabled={busy || controlTask.status === 'cancelled'}
            onClick={() => void action('/cancel', { expected_revision: controlTask.revision })}
          >
            取消后续工作
          </Button>
        </div>
      </section>
    </>
  );
}

export function LearningPage() {
  const { taskId } = useParams();
  return <LearningPageContent key={taskId ?? 'list'} taskId={taskId} />;
}

function LearningTaskCard({ task, changed, confirmDelete }: {
  task: LearningTask;
  changed: () => void;
  confirmDelete: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const terminal = ended(task.status);
  const settledUnits = task.units.filter((unit) => unit.status === 'published').length;
  const conversation = task.conversation_available !== false ? task.conversation_id : null;
  async function control(action: 'pause' | 'resume' | 'cancel') {
    setBusy(true);
    setError('');
    try {
      await send(`/api/learning-tasks/${task.id}/${action}`, { expected_revision: task.revision });
      changed();
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy(false);
    }
  }
  return <section className="min-w-0 rounded-xl border border-line bg-white p-4">
    <div className="flex flex-wrap items-start justify-between gap-2.5">
      <div className="min-w-0 flex-1 max-md:basis-full">
        <div className="flex flex-wrap items-center gap-2">
          <StatusPill tone={learningTone(task.status)}>{statuses[task.status] ?? task.status}</StatusPill>
          <h2 className="m-0 text-[14.5px] font-semibold [overflow-wrap:anywhere]">{task.title}</h2>
        </div>
        <p className="mt-1.5 mb-0 text-xs text-muted">
          {settledUnits}/{task.units.length} 单元已保存{task.topic && ' · ' + task.topic}
          {typeof task.memory_count === 'number' && ` · ${task.memory_count} 条关联记忆`}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {conversation && <Link className="button button-secondary button-compact text-xs" to={'/chat/' + conversation}>回到对话 <ExternalLink size={12} /></Link>}
        <Link className="button button-secondary button-compact text-xs" to={'/learning/' + task.id}>查看详情</Link>
        <MoreActions>        {task.status === 'active' && <Button type="button" compact variant="secondary" disabled={busy} onClick={() => void control('pause')}>暂停</Button>}
        {resumable(task.status) && conversation && <Button type="button" compact variant="secondary" disabled={busy}
          onClick={() => void control('resume')}>恢复</Button>}
        {!terminal && <Button type="button" compact variant="secondary" disabled={busy} onClick={() => void control('cancel')}>取消</Button>}
        <Button type="button" compact variant="subtleDanger" disabled={busy || task.status==='active'}
          aria-describedby={task.status==='active'?'task-stop-'+task.id:undefined} onClick={confirmDelete}><Trash2 size={13}/> 删除</Button>
          {task.status==='active' && <small id={'task-stop-'+task.id}>请先暂停任务后再删除</small>}</MoreActions>
      </div>
    </div>
    <p className="mt-2 mb-0 text-[13px] text-control [overflow-wrap:anywhere]">{task.goal}</p>
    {(terminal || !conversation) && <p className="mt-2 mb-0 text-xs text-muted">
      {terminal && '此任务已结束，历史记录仅供查看。'}{!conversation && '原会话已解除关联。'}
    </p>}
    <ErrorBox message={error} />
  </section>;
}

function LearningPageContent({ taskId }: { taskId?: string }) {
  const guide = useLearningGuide();
  const [searchParams, setSearchParams] = useSearchParams();
  const profiles = searchParams.get('tab') === 'profiles';
  const profilesGuide = useProfilesGuide();
  const currentGuide = profiles ? profilesGuide : guide;
  const { state } = useLocation();
  // 从聊天进入时直接打开创建表单，并保留原会话绑定。
  const [creating, setCreating] = useState(() => searchParams.has('conversation_id'));
  const navigate = useNavigate();
  const { version, refresh } = useWorkspace();
  const [tick, setTick] = useState(0);
  const tasks = useResource<LearningTask[]>(taskId ? null : '/api/learning-tasks', tick);
  const detail = useResource<LearningTask>(taskId ? `/api/learning-tasks/${taskId}` : null, tick);
  const conversations = useResource<Conversation[]>(creating && !taskId && !profiles ? '/api/conversations' : null, version);
  const conversationId = searchParams.get('conversation_id') ?? '';
  const listedConversation = conversations.data?.some((row) => row.id === conversationId);
  const [title, setTitle] = useState('');
  const [goal, setGoal] = useState('');
  const [mode, setMode] = useState('interactive');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [deletingId, setDeletingId] = useState<string>();
  const [deletionError, setDeletionError] = useState('');
  const [query, setQuery] = useState('');
  const [statusScope, chooseStatus] = useState('all');
  const visibleTasks = tasks.data?.filter(t => t.title.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()) &&
    (statusScope==='all' || (statusScope==='ended' ? ended(t.status) : !ended(t.status))));
  const selectedTask = taskId ? detail.data : tasks.data?.find(({ id }) => id === deletingId);
  const deleting = selectedTask?.id === deletingId && detail.errorStatus !== 404 ? selectedTask : undefined;
  const deletionLoading = taskId ? detail.loading : tasks.loading;
  const pendingCreate = useRef({ fingerprint: '', key: '', conversationId: '' });
  function closeDeletion() {
    setDeletingId(undefined);
    setDeletionError('');
    setError('');
  }
  function openDeletion(id: string) {
    setError('');
    setDeletingId(id);
    setDeletionError('');
  }
  useEffect(() => {
    if (deletingId && !deleting && !deletionLoading) {
      setDeletingId(undefined);
      setDeletionError('');
    }
  }, [deletingId, deleting, deletionLoading]);
  return (
    <>
      {taskId && <BackLink to="/learning">返回学习与整理</BackLink>}
      <PageTitle title={detail.data?.title ?? '学习与整理'} titleActions={<span className="contents max-md:[&_button]:min-h-9">{currentGuide.trigger}</span>}>
        {profiles && (taskId ?
          <Link className="inline-flex items-center text-sm text-brand max-md:min-h-9" to="/learning?tab=profiles">编辑通用学习偏好 ↗</Link> :
          <Link className="button button-secondary button-compact min-h-8 max-md:min-h-9" to="/subagents">管理读者替身 ↗</Link>)}
        {!taskId && !profiles && <>
          <Button className="max-md:min-h-9" compact onClick={() => navigate('/?draft=' + crypto.randomUUID() + '&mode=learning')}>
            <Plus size={16} aria-hidden="true" />在对话中新建学习
          </Button>
          <Button variant="secondary" compact className="max-md:min-h-9" onClick={() => { setError(''); setCreating(true); }}>
            <Plus size={16} aria-hidden="true" />新建学习整理任务
          </Button>
        </>}
      </PageTitle>
      <PageTabs label={taskId?'学习任务详情':'学习与整理'} active={profiles?'profiles':'tasks'}
        tabs={[{id:'tasks',title:taskId?'框架与进展':'学习任务',badge:!taskId && tasks.data && <StatusPill>{tasks.data.length}</StatusPill>},
          {id:'profiles',title:taskId?'风格与要求':'风格与偏好'}]}
        select={id=>{
          const next=new URLSearchParams(searchParams);
          if(id==='profiles') next.set('tab',id);
          else next.delete('tab');
          setSearchParams(next, { state });
        }} />
      {!profiles && !taskId && <p className="mb-4 text-sm text-muted">新建学习可以从对话的「知识与学习」开始。在这里查看进度、读者追问记录与已结束的任务。</p>}
      {currentGuide.panel}
      <ErrorBox message={(!creating && !deleting ? error : '') || tasks.error || detail.error || conversations.error} />
      {(tasks.loading || detail.loading) && <Loading />}
      {deleting && <Dialog title="删除学习任务" confirmation busy={busy} onClose={closeDeletion} footer={<>
        <Button type="button" variant="secondary" compact disabled={busy} onClick={closeDeletion}>取消</Button>
        <Button type="button" variant="danger" compact disabled={busy || deletionLoading}
          className="min-h-8 border-[#a03e36] bg-[#a03e36] text-white hover:not-disabled:border-[#8b342d] hover:not-disabled:bg-[#8b342d] hover:not-disabled:text-white" onClick={async () => {
          setDeletionError('');
          setBusy(true);
          try {
            await send(`/api/learning-tasks/${deleting.id}`, { expected_revision: deleting.revision }, 'DELETE');
            closeDeletion();
            setTick((value) => value + 1);
            refresh();
            if (taskId) navigate('/learning');
          } catch (failure) {
            setDeletionError(messageOf(failure));
            setTick((value) => value + 1);
          } finally {
            setBusy(false);
          }
        }}>确认删除任务</Button>
      </>}>
        <p className="font-semibold [overflow-wrap:anywhere]">{deleting.title}</p>
        <p>将删除该任务的私有配置和学习进度。已发布知识、草稿、原聊天和全局读者画像会保留。</p>
        <ErrorBox message={deletionError} />
      </Dialog>}
      {profiles ? (taskId ? detail.data && <TaskLearningProfilesPanel taskId={taskId} onChanged={()=>setTick(v=>v+1)}/> : <GlobalLearningProfilesPanel/>) : taskId ? (
        detail.data && (
          <>
            <Button type="button" compact variant="subtleDanger" className="mb-2" disabled={detail.data.status==='active'}
              aria-describedby={detail.data.status==='active'?'delete-task-reason':undefined} onClick={() => openDeletion(taskId)}><Trash2 size={13} /> 删除</Button>
            {detail.data.status==='active' && <small id="delete-task-reason">请先暂停任务后再删除</small>}
            {ended(detail.data.status) && detail.data.conversation_available!==false && detail.data.conversation_id && <Link className="button button-secondary button-compact" to={'/chat/'+detail.data.conversation_id}>返回原对话 ↗</Link>}
            {ended(detail.data.status) ? (
              <p className="text-sm text-muted">此任务已结束，历史记录仅供查看。{detail.data.conversation_available === false && '原会话已解除关联。'}</p>
            ) : (
              <TaskEditor key={`${taskId}:${detail.data.revision}`} task={detail.data}
                changed={() => setTick((v) => v + 1)} />
            )}
            <CollaborationPanel
              key={`collaboration:${taskId}:${detail.data.revision}`}
              taskId={taskId}
            />
          </>
        )
      ) : (
        <>
          {creating && <Dialog title="新建学习整理任务" busy={busy} onClose={() => setCreating(false)}>
            <ErrorBox message={error} />
            <form className="space-y-3"
              onSubmit={async (e) => {
                e.preventDefault();
                if (busy || !title.trim() || !goal.trim()) return;
                setBusy(true);
                setError('');
                try {
                  const fingerprint = JSON.stringify([conversationId, title, goal, mode]);
                  if (pendingCreate.current.fingerprint !== fingerprint)
                    pendingCreate.current = { fingerprint, key: crypto.randomUUID(), conversationId };
                  if (!pendingCreate.current.conversationId)
                    pendingCreate.current.conversationId = (
                      await send<Conversation>('/api/conversations', { title })
                    ).id;
                  const task = await send<LearningTask>('/api/learning-tasks', {
                    conversation_id: pendingCreate.current.conversationId,
                    request_key: pendingCreate.current.key,
                    title,
                    goal,
                    mode,
                  });
                  refresh();
                  pendingCreate.current = { fingerprint: '', key: '', conversationId: '' };
                  setTitle('');
                  setGoal('');
                  setMode('interactive');
                  setCreating(false);
                  navigate(`/learning/${task.id}`);
                } catch (error) {
                  setError(messageOf(error));
                } finally {
                  setBusy(false);
                }
              }}
            >
              <label>
                会话
                <Select value={conversationId} onValueChange={(nextValue) => {
                  const selected = nextValue;
                  setSearchParams((current) => {
                    const next = new URLSearchParams(current);
                    if (selected) next.set('conversation_id', selected);
                    else next.delete('conversation_id');
                    return next;
                  }, { replace: true });
                }}>
                  <Select.Option value="">新建独立会话</Select.Option>
                  {conversationId && !listedConversation && <Select.Option value={conversationId}>当前会话</Select.Option>}
                  {conversations.data?.map((row) => (
                    <Select.Option key={row.id} value={row.id}>
                      {row.title}
                    </Select.Option>
                  ))}
                </Select>
              </label>
              <label>
                任务标题
                <input value={title} maxLength={300} onChange={(e) => setTitle(e.target.value)} />
              </label>
              <label>
                想了解什么、用于什么
                <textarea value={goal} maxLength={10000} onChange={(e) => setGoal(e.target.value)} />
              </label>
              <label>
                模式
                <Select value={mode} onValueChange={(nextValue) => setMode(nextValue)}>
                  <Select.Option value="interactive">交互学习</Select.Option>
                  <Select.Option value="delegated">委托整理</Select.Option>
                </Select>
              </label>
              <Button disabled={busy || !title.trim() || !goal.trim()}>建立任务</Button>
            </form>
          </Dialog>}
          {conversationId && <ConversationLearning key={conversationId} conversationId={conversationId} />}
          <div className="mb-3 flex flex-wrap items-center gap-2"><label className="mb-0">搜索学习任务<input type="search" value={query} onChange={e=>setQuery(e.target.value)}/></label>
            {([['all','全部'],['active','进行中'],['ended','已结束']] as const).map(([id,name])=><Button type="button" key={id} compact variant="secondary" aria-pressed={statusScope===id}
              className="segmented" onClick={()=>chooseStatus(id)}>{name}</Button>)}</div>
          {Boolean(tasks.data?.length) && visibleTasks?.length === 0 && <Empty title="没有匹配的学习任务">调整状态或搜索词后再试。</Empty>}
          {tasks.data?.length === 0 && (
            <Empty title="还没有学习任务">可先创建任务，再在对话中梳理框架。</Empty>
          )}
          <div className="grid gap-3">
            {visibleTasks?.map((task) => <LearningTaskCard key={task.id} task={task}
              changed={() => setTick((value) => value + 1)}
              confirmDelete={() => openDeletion(task.id)} />)}
          </div>
        </>
      )}
    </>
  );
}
