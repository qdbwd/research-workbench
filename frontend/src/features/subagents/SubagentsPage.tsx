import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { messageOf, send, useResource } from '../../shared/api/api';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { Empty, ErrorBox, Loading, PageTitle } from '../../shared/ui/components';
import { useFeatureGuide } from '../../shared/ui/FeatureGuide';
import { StatusPill } from '../../shared/ui/StatusPill';
import { Plus } from 'lucide-react';
import { AgentSettingsTabs } from '../tools/AgentSettingsTabs';
import { EffectiveCapabilities } from '../tools/EffectiveCapabilities';
import type { Role } from './SubagentFields';

export function useSubagentGuide() {
  return useFeatureGuide('使用说明', {
    purpose: '配置可由主智能体按需委派的只读协作者（如读者替身、检索查证），共享主任务模型与预算。',
    steps: [
      '点进具体角色可调整可用工具组、技能范围或启停状态，新配置对后续任务生效。',
      '只有主智能体可以发起委派，子智能体不会递归派生任务。',
    ],
  });
}

function RoleCard({ row, changed }: { row: Role; changed: () => void }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function act(body: Record<string, unknown>) {
    setBusy(true);
    setError('');
    try {
      await send(
        `/api/subagents/${encodeURIComponent(row.id)}`,
        { expected_revision: row.revision, ...body },
        'PATCH',
      );
      setConfirming(false);
      changed();
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section aria-label={row.display_name} className="min-w-0 rounded-xl border border-line bg-white px-5 py-4 transition-colors hover:border-[#cde0d8] max-md:px-4">
      <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="m-0 text-[15px] font-semibold [overflow-wrap:anywhere]">{row.display_name}</h2>
            <code className="break-all rounded border border-line bg-white px-1.5 py-0.5 text-[11.5px] text-muted">{row.name}</code>
            <StatusPill tone={row.enabled ? 'success' : 'neutral'}>{row.enabled ? '已启用' : '已停用'}</StatusPill>
            <StatusPill>修订 {row.revision}</StatusPill>
          </div>
          <p className="m-0 text-[13px] text-control [overflow-wrap:anywhere]">{row.description}</p>
          <p className="m-0 text-xs text-muted">
            {(row.resolved_tools ?? row.tools).length} 项已选工具 · {row.skills.length} 项 Skills · 只读，共享主任务预算
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Link className="button button-secondary button-compact" to={`/subagents/${encodeURIComponent(row.id)}/edit`}>
            编辑配置
          </Link>
          <EffectiveCapabilities roleId={row.id} version={row.revision} compact />
          <Button compact variant="secondary" disabled={busy} onClick={() => void act({ enabled: !row.enabled })}>
            {row.enabled ? '停用' : '启用'}
          </Button>
          <Button compact variant="danger" disabled={busy} onClick={() => setConfirming(true)}>删除</Button>
        </div>
      </div>
      <ErrorBox message={error} />
      {error && !confirming && (
        <Button className="button-secondary" disabled={busy} onClick={changed}>
          刷新配置
        </Button>
      )}
      {confirming && (
        <Dialog
          title={`删除${row.display_name}？`}
          busy={busy}
          onClose={() => setConfirming(false)}
          footer={
            <>
              <Button
                className="button-secondary"
                disabled={busy}
                onClick={() => setConfirming(false)}
              >
                取消删除
              </Button>
              <Button
                className="button-secondary text-danger"
                disabled={busy}
                onClick={() => void act({ deleted: true })}
              >
                确认删除此角色
              </Button>
            </>
          }
        >
          <p>
            确认删除「{row.display_name}」（{row.name}
            ）？旧绑定将停止，已产生的任务结果保留，名称不可复用。
          </p>
          <ErrorBox message={error} />
          {error && (
            <Button className="button-secondary" disabled={busy} onClick={changed}>
              刷新配置
            </Button>
          )}
        </Dialog>
      )}
    </section>
  );
}

/** 历史直达链接继续可读；常规目录不再展开历史或内嵌长表单。 */
export function SubagentsPage() {
  const [version, setVersion] = useState(0);
  const guide = useSubagentGuide();
  const [search, setSearch] = useSearchParams();
  const result = useResource<Role[]>('/api/subagents', version);
  const historyId = search.get('history');
  const history = useResource<Role[]>(
    historyId ? `/api/subagents/${encodeURIComponent(historyId)}/history` : null,
    version,
  );
  const changed = () => setVersion((value) => value + 1);
  const closeHistory = () => setSearch((previous) => {
    const next = new URLSearchParams(previous);
    next.delete('history');
    return next;
  }, { replace: true });
  return (
    <>
      <PageTitle title="智能体设置" />
      <AgentSettingsTabs />
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="m-0 text-[17px] font-semibold">子智能体管理</h2>
          {guide.trigger}
        </div>
        <div className="flex flex-wrap gap-2">
        <Button className="button-secondary" onClick={changed}>
          刷新
        </Button>
        <Link className="button" to="/subagents/new">
          <Plus size={16} aria-hidden="true" />新建子智能体
        </Link>
        </div>
      </div>
      {guide.panel}
      <ErrorBox message={result.error} />
      {result.loading && <Loading />}
      {search.get('effective') && (
        <EffectiveCapabilities
          key={search.get('effective')}
          roleId={search.get('effective')!}
          version={version}
          initialOpen
        />
      )}
      {!result.loading && !result.error && result.data?.length === 0 && (
        <Empty title="尚无子Agent配置">
          新建并启用只读角色后，即可在任务中委派给该角色。
        </Empty>
      )}
      <div className="grid gap-3">
        {result.data?.map((row) => (
          <RoleCard key={`${row.id}:${row.revision}`} row={row} changed={changed} />
        ))}
      </div>
      {historyId && (
        <Dialog title="配置历史" onClose={closeHistory} footer={<Button type="button" className="button-secondary" onClick={closeHistory}>关闭历史</Button>}>
          <p className="text-sm text-muted">
            旧地址保留供核对，不会恢复已删除的角色或改变当前配置。
          </p>
          <ErrorBox message={history.error} />
          {history.loading && <Loading />}
          {!history.loading && history.data?.length === 0 && <p>暂无历史版本。</p>}
          {history.data?.map((row) => (
            <article key={row.revision} className="mb-4 rounded-lg border border-line p-4">
              <h3 className="m-0 text-sm">
                {row.display_name} · 修订 {row.revision} ·{' '}
                {row.deleted ? '已删除' : row.enabled ? '已启用' : '已停用'}
              </h3>
              <p>{row.description}</p>
              <p className="text-xs text-muted">
                已保存工具：{(row.resolved_tools ?? row.tools).join('、') || '无'} · Skills：
                {row.skills.join('、') || '无'}
              </p>
              <pre className="whitespace-pre-wrap break-words">{row.system_prompt}</pre>
            </article>
          ))}
        </Dialog>
      )}
    </>
  );
}
