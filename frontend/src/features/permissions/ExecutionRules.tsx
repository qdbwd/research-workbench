import { request } from '../../shared/auth/auth';
import { Select } from '../../shared/ui/Select';
import { Button } from '../../shared/ui/Button';
import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { messageOf, send, useResource } from '../../shared/api/api';
import { ErrorBox } from '../../shared/ui/components';
import { FeatureGuide } from '../../shared/ui/FeatureGuide';
import { parseCommandArgv } from './commandArgv';

type Rule = {
  id: string;
  argv: string[];
  cwd: string;
  conversation_id: string | null;
  enabled: boolean;
  effect: string;
  match: string;
  revision: number;
};

/** 确定性命令许可，不写入用户记忆；跨会话规则仍绑定当前挂载工作区。 */
export function ExecutionRules() {
  const [query] = useSearchParams();
  const conversation = query.get('conversation_id');
  const [version, setVersion] = useState(0);
  const result = useResource<Rule[]>(
    `/api/execution-rules${conversation ? `?conversation_id=${encodeURIComponent(conversation)}` : ''}`,
    version,
  );
  const root = useResource<{ workspace: string; cwd: string }>('/api/execution-rules/context');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [argv, setArgv] = useState('git status');
  const [cwd, setCwd] = useState('');
  const [match, setMatch] = useState('exact');
  const [effect, setEffect] = useState('ask');
  const [scope, setScope] = useState('persistent');
  async function update(row: Rule, fields: Record<string, unknown>) {
    setBusy(true);
    setError('');
    try {
      await send(
        `/api/execution-rules/${row.id}`,
        { expected_revision: row.revision, ...fields },
        'PATCH',
      );
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy(false);
      setVersion((value) => value + 1);
    }
  }
  return (
    <section className="space-y-3" aria-label="规则与审批">
      <FeatureGuide label="审批规则说明" content={{
        purpose: '自定义哪些命令行操作直接放行、强制确认或一律拒绝。',
        steps: [
          '命中优先级固定为「拒绝 → 强制询问 → 允许 → 默认模式」，开启「替我审批」时仍遵守拒绝与强制询问规则。',
          '修改、停用或删除规则会在下次执行命令前生效，工作区路径仍受权限边界约束。',
        ],
      }} />
      <p className="muted text-muted small text-xs">
        工作区：{root.data?.workspace ?? '尚未加载'}。规则约束是否启动命令，不提供操作系统隔离。
      </p>
      <ErrorBox message={error || result.error || root.error} />
      {conversation && (
        <p>
          正在查看本会话和跨会话规则 · <Link className="button button-secondary button-compact" to="/tools">只看跨会话规则</Link>
        </p>
      )}
      {result.data?.map((row) => (
        <article
          className="min-w-0 rounded-xl border border-line bg-canvas p-4 [overflow-wrap:anywhere]"
          key={row.id}
        >
          <div>
            <pre>{JSON.stringify(row.argv)}</pre>
            <p className="muted text-muted small text-xs">
              {row.conversation_id ? '本会话' : '跨会话'} · 工作目录 {row.cwd} ·{' '}
              {row.match === 'prefix' ? '参数前缀匹配，允许追加参数' : '全部参数相同'}
            </p>
            <div className="flex flex-wrap items-end gap-2">
              <label className="m-0">
                规则动作
                <Select
                  aria-label={`规则动作 ${row.argv.join(' ')}`}
                  disabled={busy}
                  value={row.effect}
                  onValueChange={(nextValue) => update(row, { effect: nextValue })}
                >
                  <Select.Option value="allow">允许</Select.Option>
                  <Select.Option value="ask">询问</Select.Option>
                  <Select.Option value="deny">拒绝</Select.Option>
                </Select>
              </label>
              <Button
                type="button" variant="secondary"
                disabled={busy}
                onClick={() => update(row, { enabled: !row.enabled })}
              >
                {row.enabled ? '停用规则' : '启用规则'}
              </Button>
              <Button
                type="button" variant="danger"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  setError('');
                  try {
                    const response = await request(
                      `/api/execution-rules/${row.id}?expected_revision=${row.revision}`,
                      { method: 'DELETE' },
                    );
                    if (!response.ok) {
                      const body = await response.json();
                      throw new Error(body.detail ?? '删除失败');
                    }
                  } catch (failure) {
                    setError(messageOf(failure));
                  } finally {
                    setBusy(false);
                    setVersion((value) => value + 1);
                  }
                }}
              >
                删除规则
              </Button>
            </div>
          </div>
        </article>
      ))}
      {result.data?.length === 0 && <p className="muted text-muted">暂无命令规则。</p>}
      <section className="mt-5 border-t border-line pt-4">
        <h3 className="text-sm font-semibold">手动添加规则</h3>
        <form
          onSubmit={async (event) => {
            event.preventDefault();
            setError('');
            setBusy(true);
            try {
              await send('/api/execution-rules', {
                argv: parseCommandArgv(argv),
                cwd: cwd || root.data?.cwd,
                effect,
                match,
                conversation_id: scope === 'session' ? conversation : null,
              });
              setVersion((value) => value + 1);
            } catch (failure) {
              setError(messageOf(failure));
            } finally {
              setBusy(false);
            }
          }}
        >
          <label>
            命令参数
            <input required value={argv} placeholder={'git status 或 ["git", "status"]'} onChange={(event) => setArgv(event.target.value)} />
          </label>
          <label>
            工作目录
            <input
              required
              value={cwd || root.data?.cwd || ''}
              onChange={(event) => setCwd(event.target.value)}
            />
          </label>
          <div className="row flex items-center gap-3 wrap flex-wrap">
            <label>
              匹配范围
              <Select value={match} onValueChange={(nextValue) => setMatch(nextValue)}>
                <Select.Option value="exact">全部参数相同</Select.Option>
                <Select.Option value="prefix">参数前缀</Select.Option>
              </Select>
            </label>
            <label>
              动作
              <Select value={effect} onValueChange={(nextValue) => setEffect(nextValue)}>
                <Select.Option value="ask">询问</Select.Option>
                <Select.Option value="deny">拒绝</Select.Option>
                <Select.Option value="allow">允许</Select.Option>
              </Select>
            </label>
            <label>
              作用域
              <Select value={scope} onValueChange={(nextValue) => setScope(nextValue)}>
                <Select.Option value="persistent">当前工作区跨会话</Select.Option>
                {conversation && <Select.Option value="session">仅本会话</Select.Option>}
              </Select>
            </label>
          </div>
          <p className="muted text-muted small text-xs">
            解释器和复杂脚本不能创建可复用允许规则。前缀规则允许追加任意参数，请核对展示的范围。
          </p>
          <Button disabled={busy || !root.data}>保存命令规则</Button>
        </form>
      </section>
    </section>
  );
}
