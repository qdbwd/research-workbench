import { useRef, useState, type FormEvent } from 'react';
import { useLocation, useOutletContext } from 'react-router-dom';
import {
  Compass,
  Lock,
  ShieldCheck,
  Activity,
  Eye,
  EyeOff,
  ArrowRight,
  Clock,
  AlertTriangle,
} from 'lucide-react';
import type { AuthContext } from '../../app/AuthProvider';
import { ApiError, send, messageOf } from '../../shared/api/api';
import { useCooldown } from '../../shared/api/useCooldown';
import { Button } from '../../shared/ui/Button';

const facts = [
  [Lock, '端到端同源保护', '覆盖全部页面、实时进度流与原件下载，退出即刻清除本地会话。'],
  [ShieldCheck, '配置级凭据管理', '服务器更新密码并重启后，旧登录态自动作废。'],
  [Activity, '模型容灾与预算守护', '上游瞬时抖动支持有界重试与主备切换，每次外发严格入账不超额。'],
] as const;
const names: Record<string, string> = {
  system: '系统与维护',
  runs: '运行记录',
  chat: '对话',
  conversations: '搜索全部会话',
  preferences: '记忆与进化',
  'learning-profiles': '学习风格与偏好',
  files: '工作区文件',
  deliveries: '已交付文件',
  knowledge: '知识库',
  sources: '材料与来源',
  research: '研发工作台',
  learning: '学习与整理',
  memories: '记忆与进化',
  tools: '智能体设置',
  skills: '技能管理',
  subagents: '子智能体',
  mcp: 'MCP 管理',
  retrieval: '检索设置',
};
function Brand({ mobile = false }) {
  return (
    <div className="flex items-center gap-2.5 leading-snug">
      <span className="grid size-[38px] place-items-center rounded-[11px] bg-brand text-white">
        <Compass size={21} />
      </span>
      <div>
        <strong className="block text-base">研发助手</strong>
        <span className="text-xs text-muted">
          {mobile ? '单实例访问保护已开启' : 'Research Workbench'}
        </span>
      </div>
    </div>
  );
}
export function LoginPage() {
  const { accept, next } = useOutletContext<AuthContext>();
  const location = useLocation();
  const [exited, setExited] = useState(Boolean(location.state?.exited));
  const user = useRef<HTMLInputElement>(null),
    pass = useRef<HTMLInputElement>(null);
  const [visible, toggle] = useState(false);
  const [invalid, setInvalid] = useState({ user: false, pass: false });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const { seconds, start } = useCooldown();
  const disabled = busy || seconds > 0;
  const label = /^\/runs\/[^/?#]+/.test(next)
    ? '任务详情'
    : (names[next.split(/[/?#]/)[1]] ?? '工作台');
  const hint = (
    <>
      登录后将返回「{label}」（<code>{next}</code>）
    </>
  );
  function clear(key: 'user' | 'pass') {
    setInvalid((prev) => ({ ...prev, [key]: false }));
    setError('');
    setExited(false);
  }
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (disabled) return;
    const username = user.current!.value.trim(),
      password = pass.current!.value;
    setInvalid({ user: !username, pass: !password });
    if (!username || !password) {
      (!username ? user : pass).current?.focus();
      return;
    }
    setError('');
    setExited(false);
    setBusy(true);
    try {
      accept(await send('/api/auth/login', { username, password }));
    } catch (e) {
      if (e instanceof ApiError && e.status === 429) start(e.retryAfterSeconds);
      else setError(e instanceof ApiError && e.status === 401 ? '用户名或密码错误' : messageOf(e));
    } finally {
      setBusy(false);
    }
  }
  function reveal() {
    const input = pass.current!;
    const { selectionStart, selectionEnd } = input;
    toggle(!visible);
    input.focus();
    requestAnimationFrame(() => input.setSelectionRange(selectionStart, selectionEnd));
  }
  const input =
    'w-full rounded-lg border border-line px-3 py-2 text-sm aria-invalid:border-danger';
  return (
    <main className="grid min-h-dvh bg-white md:grid-cols-[1.06fr_0.94fr]">
      <section
        aria-label="工作台安全说明"
        className="flex min-w-0 flex-col justify-between gap-8 border-r border-line bg-canvas px-16 py-14 max-md:hidden max-lg:px-9"
      >
        <div>
          <Brand />
          <h2 className="mt-11 mb-0 max-w-[440px] text-[26px] leading-[1.32] font-semibold tracking-tight">
            单实例私有知识库与个人研发工作台
          </h2>
          <p className="mt-3.5 max-w-[430px] text-sm leading-[1.7] text-control">
            本实例已开启访问保护。验证管理员身份后，可继续访问你的会话记录、知识库文档、多分支研究地图与独立实验引擎。
          </p>
          <ul className="mt-8 grid max-w-[420px] gap-3.5 p-0">
            {facts.map(([Icon, title, detail]) => (
              <li
                key={title}
                className="flex items-start gap-2.5 text-[13px] leading-normal text-control"
              >
                <span className="grid size-[26px] shrink-0 place-items-center rounded-[7px] border border-[#cde0d8] bg-[#eef5f2] text-brand">
                  <Icon size={15} />
                </span>
                <div>
                  <strong>{title}</strong>
                  <div className="text-xs text-muted">{detail}</div>
                </div>
              </li>
            ))}
          </ul>
        </div>
        <div className="text-xs text-muted [overflow-wrap:anywhere]">{hint}</div>
      </section>
      <section
        aria-label="管理员登录表单"
        className="flex min-w-0 items-center justify-center px-9 py-12 max-md:px-4 max-md:py-7"
      >
        <div className="w-full max-w-[380px]">
          <div className="mb-[18px] md:hidden">
            <Brand mobile />
          </div>
          <h1 className="m-0 text-[22px] leading-snug font-semibold">管理员登录</h1>
          <p className="mt-1 mb-4 text-[12.5px] text-muted">请输入部署配置中设定的用户名与密码</p>
          <div className="mb-4 flex items-center gap-2 rounded-lg border border-line bg-canvas px-3 py-2 text-xs text-control [overflow-wrap:anywhere] md:hidden">
            <ArrowRight size={15} />
            <span>{hint}</span>
          </div>
          <form onSubmit={submit} noValidate className="grid gap-4 text-[13px] leading-normal">
            {seconds > 0 ? (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-lg border border-[#fde68a] bg-[#fef3c7] p-3 text-[#b45309] tabular-nums"
              >
                <Clock size={16} />
                <div>
                  <strong>登录尝试过于频繁</strong>
                  <div>请在 {seconds} 秒后再试。</div>
                </div>
              </div>
            ) : error ? (
              <div role="alert" className="flex gap-2 rounded-lg border border-[#efd1c6] bg-[#fff1ec] p-3 text-[#8b3434]">
                <AlertTriangle size={16} />
                {error}
              </div>
            ) : (
              exited && (
                <div role="status" className="flex gap-2 rounded-lg border border-[#cde0d8] bg-[#eef5f2] p-3 text-brand">
                  <ShieldCheck size={16} />
                  已安全退出登录。
                </div>
              )
            )}
            <div className="grid gap-1.5">
              <label className="m-0" htmlFor="loginUser">管理员用户名</label>
              <input
                required
                id="loginUser"
                ref={user}
                className={input}
                autoComplete="username"
                placeholder="例如：admin"
                disabled={disabled}
                aria-invalid={invalid.user}
                aria-describedby={invalid.user ? 'badUser' : undefined}
                onInput={() => clear('user')}
              />
              {invalid.user && (
                <span id="badUser" className="text-danger">
                  请输入管理员用户名
                </span>
              )}
            </div>
            <div className="grid gap-1.5">
              <label className="m-0" htmlFor="loginPass">密码</label>
              <div className="relative">
                <input
                  required
                  id="loginPass"
                  ref={pass}
                  className={input + ' pr-11'}
                  type={visible ? 'text' : 'password'}
                  autoComplete="current-password"
                  placeholder="请输入部署配置的管理员密码"
                  disabled={disabled}
                  aria-invalid={invalid.pass}
                  aria-describedby={invalid.pass ? 'badPass' : undefined}
                  onInput={() => clear('pass')}
                />
                <button
                  type="button"
                  className="absolute inset-y-0 right-0 grid w-10 place-items-center text-muted"
                  disabled={disabled}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={reveal}
                  aria-label={visible ? '隐藏密码' : '显示密码'}
                >
                  {visible ? <EyeOff size={17} /> : <Eye size={17} />}
                </button>
              </div>
              {invalid.pass && (
                <span id="badPass" className="text-danger">
                  请输入密码
                </span>
              )}
            </div>
            <Button
              type="submit"
              className="h-10 w-full text-sm tabular-nums"
              disabled={disabled}
              aria-describedby={seconds ? 'cooldownDesc' : undefined}
            >
              {busy ? '登录中…' : seconds ? '请等待 ' + seconds + ' 秒后重试' : '登录工作台'}
            </Button>
            {seconds > 0 && (
              <span id="cooldownDesc" className="text-xs text-muted">
                触发登录防暴力试探保护，冷却结束后将自动恢复提交。
              </span>
            )}
          </form>
          <div className="mt-5 flex gap-2 border-t border-line pt-3.5 text-xs leading-relaxed text-muted md:hidden">
            <Lock size={16} className="shrink-0" />
            用户名与密码由服务器部署配置统一初始化。修改密码并重启服务后，所有旧浏览器登录态将自动失效。
          </div>
        </div>
      </section>
    </main>
  );
}
