import { MoreActions } from '../../shared/ui/ActionDisclosure';
import { request } from '../../shared/auth/auth';
import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Upload } from 'lucide-react';
import { messageOf, send, useResource } from '../../shared/api/api';
import { useWorkspace } from '../../shared/state/workspace';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { Empty, ErrorBox, Loading, PageTitle } from '../../shared/ui/components';
import { useFeatureGuide } from '../../shared/ui/FeatureGuide';
import { StatusPill } from '../../shared/ui/StatusPill';
import {
  ProtectionBadge,
  ProtectionControls,
  type ProtectionLevel,
} from '../evolution/ProtectionControls';
import { PendingCount, type Change } from '../evolution/LearningJourneyList';
import { AgentSettingsTabs } from '../tools/AgentSettingsTabs';
import { CapabilityDetails } from '../tools/CapabilityDetails';
import { SkillEditorDialog } from './SkillEditorDialog';
import { SkillImportDialog } from './SkillImportDialog';
import type { SkillEntry } from './types';

function editReason(skill: SkillEntry) {
  if (!skill.managed) return '该技能尚未托管，请先重新导入接管后再编辑。';
  if (skill.archived_at) return '该技能已归档，请先恢复归档后再编辑。';
  if (skill.protection_level === 'locked') return '技能锁定中，请先解锁再编辑正文。';
  return '';
}

export function SkillsPage() {
  const [params,setParams] = useSearchParams();
  const editName = params.get('edit');
  const [contentSkill,setContentSkill] = useState<SkillEntry | null>(null);
  const [linkWarning,setLinkWarning] = useState('');
  const { version, refresh } = useWorkspace();
  const guide = useFeatureGuide('使用说明', {
    purpose: '管理可复用的 Markdown 工作方法与操作手册，任务匹配时由助手按需读取。',
    steps: [
      '导入或启用技能不会安装依赖，也不会授予工具权限，工具与命令审批仍独立生效。',
      '核心技能可设为锁定防止后台复盘自动改写，改写记录可在复盘中心随时回滚。',
    ],
  });
  const [local, setLocal] = useState(0);
  const [includeArchived, setIncludeArchived] = useState(false);
  const viewVersion = String(version) + ':' + String(local);
  const catalog = useResource<SkillEntry[]>(
    includeArchived || editName !== null ? '/api/skills?include_archived=true' : '/api/skills',
    viewVersion,
  );
  const pending = useResource<Change[]>(
    '/api/evolution/changes?target_kind=skill&review_state=pending_review',
    viewVersion,
  );
  const pendingCount =
    pending.data?.filter((change) => change.review_state === 'pending_review').length ?? 0;
  const [query, setQuery] = useState('');
  const [editor, setEditor] = useState<{ skill: SkillEntry | null } | null>(null);
  const [detail, setDetail] = useState<SkillEntry | null>(null);
  const [confirm, setConfirm] = useState<{
    skill: SkillEntry;
    action: 'remove' | 'disable';
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  // 深链一次读取包含归档的目录。只有成功读到目录，才能判定不存在；
  // 仍保留常规页面原有筛选及普通入口的懒加载行为。
  const linked = editName !== null ? catalog.data?.find(s=>s.name===editName) : null;
  const editing = editName !== null ? (linked && !editReason(linked) ? linked : null) : contentSkill;
  useEffect(()=>{
    if(editName === null || catalog.loading || !catalog.data || catalog.error) return;
    const reason = linked ? editReason(linked) : '要编辑的技能不存在，可能已被移除。';
    if(!reason) return;
    setLinkWarning(reason);
    setParams(prev=>{ const next=new URLSearchParams(prev); next.delete('edit'); return next; },{replace:true});
  },[editName, linked, catalog.data, catalog.loading, catalog.error, setParams]);
  function closeContent() {
    setContentSkill(null);
    if(editName!==null) setParams(prev=>{ const next=new URLSearchParams(prev); next.delete('edit'); return next; },{replace:true});
  }
  const reload = () => {
    setLocal((value) => value + 1);
    refresh();
  };
  async function toggle(skill: SkillEntry, enabled: boolean) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await send(
        '/api/tools/policy',
        { expected_revision: skill.policy_revision, skill_enabled: { [skill.name]: enabled } },
        'PATCH',
      );
      setNotice(enabled ? '技能已启用，新任务可以按需读取。' : '技能已停用。');
      setConfirm(null);
      reload();
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy(false);
    }
  }
  async function remove(skill: SkillEntry) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await send(
        `/api/skills/${encodeURIComponent(skill.name)}`,
        { expected_revision: skill.revision },
        'DELETE',
      );
      setNotice('技能已移除。');
      setConfirm(null);
      reload();
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy(false);
    }
  }
  async function changeSkill(
    skill: SkillEntry,
    action: 'protection' | 'archive' | 'unarchive',
    level?: ProtectionLevel,
  ) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await send(
        '/api/skills/' + encodeURIComponent(skill.name) + '/' + action,
        { expected_revision: skill.revision, ...(level ? { protection_level: level } : {}) },
        action === 'protection' ? 'PATCH' : 'POST',
      );
      setNotice(
        action === 'archive'
          ? '技能已归档。'
          : action === 'unarchive'
            ? '技能已恢复。'
            : '技能保护已更新。',
      );
      reload();
    } catch (failure) {
      setError(messageOf(failure));
      reload();
    } finally {
      setBusy(false);
    }
  }
  async function download(skill: SkillEntry) {
    setBusy(true);
    setError('');
    try {
      const response = await request(`/api/skills/${encodeURIComponent(skill.name)}/export`);
      if (!response.ok) {
        const result = await response.json();
        throw new Error(result.detail || '导出失败');
      }
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = url;
      link.download = `${skill.name}.zip`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy(false);
    }
  }
  const shown = (catalog.data ?? []).filter(
    (skill) =>
      (includeArchived || !skill.archived_at) &&
      `${skill.name} ${skill.display_name} ${skill.description}`
        .toLocaleLowerCase()
        .includes(query.toLocaleLowerCase()),
  );
  return (
    <>
      <PageTitle title="智能体设置" />
      <AgentSettingsTabs />
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <h2 className="m-0 text-lg font-semibold">技能管理</h2>
        {guide.trigger}
      </div>
      {guide.panel}
      <div className="mb-4 flex flex-col gap-3 md:flex-row md:flex-wrap md:items-center md:justify-between">
        <div className="flex min-w-0 flex-1 items-center gap-3 md:min-w-[330px]">
          <input aria-label="搜索技能" type="search" value={query}
            onChange={(event) => setQuery(event.target.value)}
            className="min-w-0 max-w-xs flex-1 rounded-xl border-line px-3.5 py-2 text-[13px]" placeholder="搜索名称或用途" />
          <label className="m-0 inline-flex shrink-0 cursor-pointer flex-row items-center gap-2 rounded-lg border border-line bg-canvas px-3 py-1.5 text-[12.5px] font-normal text-control hover:bg-[#f3f4f6]">
            <input type="checkbox" className="size-4 shrink-0 accent-brand"
              checked={includeArchived} onChange={(e) => setIncludeArchived(e.target.checked)} />
            显示已归档
          </label>
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <Link className="button button-secondary" to="/memories?tab=review&kind=skill">
            查看技能复盘
            <PendingCount count={pendingCount} />
          </Link>
          <Button
            disabled={busy}
            onClick={() => {
              setEditor({ skill: null });
              setError('');
            }}
          >
            <Upload size={16} aria-hidden="true" />
            导入技能
          </Button>
        </div>
      </div>
      {linkWarning && <div role="alert" className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#fde68a] bg-[#fffbeb] px-3 py-2 text-sm text-control">
        <span>{linkWarning}</span><Button type="button" compact variant="secondary" aria-label="关闭提示" onClick={()=>setLinkWarning('')}>关闭</Button>
      </div>}
      {!confirm && <ErrorBox message={error} />}
      <ErrorBox message={catalog.error} />
      {(busy || notice) && (
        <p role="status" className="rounded-lg bg-[#e7f1e8] p-3 text-sm">
          {busy ? '正在处理…' : notice}
        </p>
      )}
      {catalog.loading && !catalog.data && <Loading />}
      {catalog.error && (
        <Button className="secondary button-secondary" onClick={reload}>
          重新加载
        </Button>
      )}
      {catalog.data && !shown.length && (
        <Empty title={query ? '没有匹配的技能' : '还没有技能'}>
          导入 SKILL.md 或一个完整文件包即可开始。
        </Empty>
      )}
      <div className="grid gap-3 md:grid-cols-2">
        {shown.map((skill) => (
          <article key={skill.name} aria-label={skill.display_name}
            className="flex min-w-0 flex-col gap-3 rounded-xl border border-line bg-white p-4">
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="m-0 break-words text-[14.5px] font-semibold">{skill.display_name}</h2>
                <code className="break-all text-[11.5px] text-muted">{skill.name}</code>
                <StatusPill tone={skill.archived_at ? 'neutral' : !skill.available ? 'warning' : skill.enabled ? 'success' : 'neutral'}>
                  {skill.archived_at ? '已归档' : !skill.available ? '不可用' : skill.enabled ? '已启用' : '已停用'}
                </StatusPill>
                <ProtectionBadge level={skill.protection_level} />
              </div>
              <p className="m-0 mt-1 text-[12.5px] text-muted [overflow-wrap:anywhere]">
                {skill.summary || skill.description}
              </p>
            </div>
            {skill.unavailable_reason && (
              <p
                className="mb-3 truncate rounded-lg bg-[#fbf4e9] px-3 py-2 text-xs"
                title={skill.unavailable_reason}
              >
                {skill.unavailable_reason}
              </p>
            )}
            <div className="mt-auto flex flex-wrap items-center justify-between gap-2 border-t border-line pt-2.5">
              <span className="text-[11.5px] text-muted">
                {skill.telemetry && skill.telemetry.load_count > 0 ? <>
                  读取 {skill.telemetry.load_count} 次 · 成功 {skill.telemetry.success_run_count} · 失败 {skill.telemetry.failed_run_count}
                  {skill.telemetry.correction_count > 0 && ' · 纠偏 ' + skill.telemetry.correction_count}
                  {skill.telemetry.last_used_at && ' · 最近使用 ' + new Date(skill.telemetry.last_used_at).toLocaleDateString('zh-CN')}
                </> : '尚无运行读取记录'}
              </span>
              <div className="flex flex-wrap items-center gap-1.5">
                <Button type="button" compact variant="secondary" onClick={() => setDetail(skill)}>查看正文</Button>
                <Button type="button" compact variant="secondary" disabled={Boolean(editReason(skill))}
                  aria-describedby={editReason(skill) ? 'edit-reason-'+skill.name : undefined}
                  onClick={()=>{setContentSkill(skill);setLinkWarning('');}}>编辑正文</Button>
                <Button type="button" compact variant="secondary"
                  aria-describedby={skill.archived_at || !skill.available ? 'enable-reason-'+skill.name : undefined}
                  disabled={busy || catalog.loading || !skill.available || Boolean(skill.archived_at)}
                  onClick={() => {
                    setError('');
                    if (skill.enabled) setConfirm({ skill, action: 'disable' });
                    else void toggle(skill, true);
                  }}>{skill.enabled ? '停用' : '启用'}</Button>
                <MoreActions>
                <Button type="button" compact variant="secondary" aria-describedby={!skill.managed ? 'skill-reason-'+skill.name : undefined}
                  disabled={busy || !skill.managed}
                  onClick={() => void download(skill)}>导出</Button>
                <Button type="button" compact variant="secondary"
                  aria-describedby={!skill.managed || skill.protection_level === 'locked' ? 'skill-reason-'+skill.name : undefined}
                  disabled={busy || !skill.managed || skill.protection_level === 'locked'}
                  title={skill.protection_level === 'locked' ? '请先解锁' : undefined}
                  onClick={() => { setError(''); setEditor({ skill }); }}>更新</Button>
                <Button type="button" compact variant="danger"
                  aria-describedby={!skill.managed || skill.protection_level === 'locked' ? 'skill-reason-'+skill.name : undefined}
                  disabled={busy || !skill.managed || skill.protection_level === 'locked'}
                  title={skill.protection_level === 'locked' ? '请先解锁' : undefined}
                  onClick={() => { setError(''); setConfirm({ skill, action: 'remove' }); }}>移除</Button>
            {skill.managed && (
              <div className="flex flex-wrap items-center gap-2">
                <ProtectionControls
                  level={skill.protection_level}
                  noun="技能"
                  compact
                  disabled={busy || catalog.loading}
                  onChange={(level) => void changeSkill(skill, 'protection', level)}
                />
                <Button
                  type="button"
                  variant="secondary" compact
                  disabled={
                    busy ||
                    catalog.loading ||
                    (!skill.archived_at &&
                      Boolean(skill.protection_level && skill.protection_level !== 'normal'))
                  }
                  aria-describedby={!skill.archived_at && skill.protection_level && skill.protection_level !== 'normal' ? 'skill-reason-'+skill.name : undefined}
                  title={
                    !skill.archived_at &&
                    skill.protection_level &&
                    skill.protection_level !== 'normal'
                      ? '请先取消保护再归档'
                      : undefined
                  }
                  onClick={() =>
                    void changeSkill(skill, skill.archived_at ? 'unarchive' : 'archive')
                  }
                >
                  {skill.archived_at ? '恢复归档' : '归档'}
                </Button>
              </div>
            )}
                  {(!skill.managed || skill.protection_level && skill.protection_level !== 'normal') && <p id={'skill-reason-'+skill.name} className="text-xs text-muted">
                    {!skill.managed ? '部署尚未接管，无法管理此技能包。' : skill.protection_level==='locked' ? '请先解锁技能再更新、归档或移除。' : '请先取消保护再归档。'}</p>}
                </MoreActions>
              </div>
            </div>
            {(skill.archived_at || !skill.available) && <p className="text-xs text-muted" id={'enable-reason-'+skill.name}>{skill.archived_at ? '请先恢复归档再启用。' : '当前技能不可用，无法启停。'}</p>}
            {editReason(skill) && <p id={'edit-reason-'+skill.name} className="m-0 text-xs text-muted">{editReason(skill)}</p>}
            {!skill.managed && (
              <p className="mb-0 text-xs text-muted">部署接管尚未完成，包更新与移除暂不可用。</p>
            )}
          </article>
        ))}
      </div>
      {editing && <SkillEditorDialog key={editing.name} skill={editing} onClose={closeContent}
        onSaved={message=>{closeContent(); setNotice(message); reload();}}/>}
      {editor && (
        <SkillImportDialog
          skill={editor.skill}
          onClose={() => setEditor(null)}
          onSaved={(text) => {
            setNotice(text);
            setEditor(null);
            reload();
          }}
        />
      )}
      {detail && (
        <CapabilityDetails
          choice={{
            ...detail,
            unavailable_reason: detail.unavailable_reason ?? undefined,
            id: detail.name,
            detail_url: `/api/skills/${encodeURIComponent(detail.name)}`,
          }}
          onClose={() => setDetail(null)}
          onEdit={editReason(detail) ? undefined : ()=>{setDetail(null); setContentSkill(detail);}}
        />
      )}
      {confirm && (
        <Dialog
          title={confirm.action === 'remove' ? '移除技能' : '停用技能'}
          busy={busy}
          onClose={() => setConfirm(null)}
          footer={
            <>
              <Button
                className="secondary button-secondary"
                disabled={busy}
                onClick={() => setConfirm(null)}
              >
                取消
              </Button>
              <Button
                variant={confirm.action === 'remove' ? 'danger' : 'primary'}
                disabled={busy}
                onClick={() =>
                  void (confirm.action === 'remove'
                    ? remove(confirm.skill)
                    : toggle(confirm.skill, false))
                }
              >
                {confirm.action === 'remove' ? '确认移除技能' : '确认停用技能'}
              </Button>
            </>
          }
        >
          <ErrorBox message={error} />
          <p>
            确认{confirm.action === 'remove' ? '移除' : '停用'}“{confirm.skill.display_name}”？
          </p>
          <p className="text-sm">
            新任务将不再加载它；已经读取它的任务会在后续执行前停止，历史记录和固定快照继续保留。
          </p>
          {confirm.action === 'remove' && (
            <p className="text-sm">
              当前技能包的文件会移除。如需保存副本，请先导出。重新导入不会恢复旧任务的许可。
            </p>
          )}
        </Dialog>
      )}
    </>
  );
}
