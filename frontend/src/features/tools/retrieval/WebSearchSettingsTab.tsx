import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, ChevronDown, X } from 'lucide-react';
import { api, ApiError, messageOf, send, useResource } from '../../../shared/api/api';
import {
  FOCUS_LABELS,
  focusKeys,
  settingsPath,
  type SearchFocus,
} from '../../../shared/types/search';
import { Button } from '../../../shared/ui/Button';
import { Select } from '../../../shared/ui/Select';
import { Switch } from '../../../shared/ui/Switch';
import { StatusPill } from '../../../shared/ui/StatusPill';
import { ErrorBox, Loading } from '../../../shared/ui/components';

const providers = {
  tavily: ['Tavily 搜索接口', '商业 AI 搜索接口（需在 .env 配置 TAVILY_API_KEY）'],
  brave_api: ['Brave 官方搜索接口', 'Brave 搜索 API（需在 .env 配置 BRAVE_SEARCH_API_KEY）'],
  searxng: ['SearXNG 自建聚合', '开源自建元搜索引擎（需在 .env 配置 SEARXNG_BASE_URL）'],
  ddgs: ['内置免费聚合搜索', '默认免费多引擎聚合，无需配置密钥'],
};
type Provider = keyof typeof providers;
const engines = {
  auto: '自动选择',
  all: '全部引擎',
  brave: 'Brave',
  duckduckgo: 'DuckDuckGo',
  startpage: 'Startpage',
  yahoo: 'Yahoo',
  google: 'Google',
  mojeek: 'Mojeek',
  wikipedia: 'Wikipedia',
  grokipedia: 'Grokipedia',
};
const limits = {
  max_read_pages: ['最多精读页', 4, 30],
  snapshot_ttl_hours: ['保留小时', 6, 72],
  max_results: ['单次条数', 1, 10],
  timeout_seconds: ['超时秒数', 5, 30],
  pdf_max_bytes: ['上限 MB', 0.25, 20],
  pdf_max_pages: ['最大页数', 1, 200],
  dynamic_fallback_max_pages: ['单次任务上限页', 0, 10],
  max_reflection_rounds: ['反思轮数', 0, 3],
} as const;
type Numeric = keyof typeof limits;
type Flag =
  | `${Provider | 'arxiv' | 'openalex' | 'github' | 'pdf_read' | 'dynamic_fallback' | 'subagent_fanout'}_enabled`
  | 'allow_business_auto_deep_search';
type Writable = Record<Numeric, number> &
  Record<Flag, boolean> & {
    ddgs_backends: string[];
    region: string;
    safesearch: 'on' | 'off' | 'moderate';
    provider_priority: Provider[];
    default_focus: SearchFocus;
    preferred_domains: string[];
    blocked_domains: string[];
    plan_confirmation_mode: 'confirm' | 'skip';
  };
type Settings = Writable & {
  revision: number;
  updated_at: string | null;
  defaults: Writable;
  deployment: {
    external_enabled: boolean;
    github_token_configured: boolean;
    searxng_configured: boolean;
    tavily_configured: boolean;
    brave_api_configured: boolean;
    browser_env_enabled: boolean;
    browser_settings_enabled: boolean;
    browser_runtime_available: boolean;
  };
};
const mb = 1048576;
const row =
  'flex flex-wrap items-center justify-between gap-x-3.5 gap-y-2.5 border-b border-line px-4 py-[13px] last:border-b-0';
const card = 'min-w-0 rounded-xl border border-line bg-white';
const controls = 'flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2';
function Row({
  title,
  desc,
  children,
  head = false,
}: {
  title: string;
  desc: string;
  children?: ReactNode;
  head?: boolean;
}) {
  return (
    <div className={row + (head ? ' rounded-t-xl bg-canvas' : '')}>
      <div className="min-w-0 flex-[1_1_220px]">
        {head ? (
          <h2 className="m-0 text-sm font-semibold">{title}</h2>
        ) : (
          <div className="text-[13.5px] font-medium">{title}</div>
        )}
        <div className="mt-0.5 text-xs text-muted">{desc}</div>
      </div>
      {children && <div className={controls}>{children}</div>}
    </div>
  );
}

function Domains({
  preferred = false,
  values,
  change,
}: {
  preferred?: boolean;
  values: string[];
  change: (value: string[]) => void;
}) {
  const [input, setInput] = useState('');
  const [error, setError] = useState('');
  function add() {
    let domain = '';
    try {
      const raw = input
        .trim()
        .replace(/^[a-z]+:\/\//i, '')
        .replace(/^(?:\*\.)+/, '');
      const url = new URL('https://' + raw);
      if (!url.username && !url.password) domain = url.hostname.toLowerCase().replace(/\.$/, '');
    } catch {
      setError('请输入有效域名');
      return;
    }
    if (/^[\d.]+$/.test(domain) || domain.includes(':'))
      return setError('仅支持域名，不支持 IP 地址');
    if (
      domain.length > 253 ||
      !domain.includes('.') ||
      domain.split('.').some((part) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))
    )
      return setError('请输入有效域名');
    if (values.includes(domain)) return setError('域名已存在');
    if (values.length >= 200) return setError('每份名单最多添加 200 条域名');
    change([...values, domain]);
    setInput('');
    setError('');
  }
  return (
    <div className="grid min-w-0 content-start gap-2 rounded-xl border border-line bg-canvas p-3">
      <div className="flex flex-wrap justify-between gap-1">
        <strong>
          {preferred ? '优先权威域名白名单' : '屏蔽域名黑名单'}（{values.length}）
        </strong>
        <StatusPill tone={preferred ? 'success' : 'warning'}>
          {preferred ? '标「一级来源」' : '结果硬剔除'}
        </StatusPill>
      </div>
      <div className="scrollbar-subtle flex max-h-32 flex-wrap gap-1.5 overflow-y-auto overscroll-contain">
        {values.map((value) => (
          <button
            type="button"
            key={value}
            className="flex max-w-full items-center gap-1 rounded-full border border-line bg-white px-2 py-1 text-xs [overflow-wrap:anywhere]"
            aria-label={'移除 ' + value}
            onClick={() => {
              change(values.filter((v) => v !== value));
              setError('');
            }}
          >
            {value}
            <X className="shrink-0" size={12} />
          </button>
        ))}
      </div>
      <div className="flex gap-1.5">
        <input
          className="min-w-0 flex-1 bg-white"
          aria-label={preferred ? '添加优先域名' : '添加屏蔽域名'}
          placeholder="输入域名，按回车添加"
          value={input}
          onChange={(e) => {
            setInput(e.target.value);
            setError('');
          }}
          onKeyDown={(e) => {
            if (e.key !== 'Enter' || e.nativeEvent.isComposing || e.keyCode === 229) return;
            e.preventDefault();
            add();
          }}
        />
        <Button variant="secondary" compact onClick={add}>
          添加
        </Button>
      </div>
      <ErrorBox message={error} />
    </div>
  );
}

export function WebSearchSettingsTab() {
  const { data, error } = useResource<Settings>(settingsPath);
  if (error) return <ErrorBox message={error} />;
  return data ? <Editor initial={data} /> : <Loading />;
}
function writable(data: Settings) {
  // 仅使用服务端默认值声明的可写键，禁止回传部署信息。
  return Object.fromEntries(
    Object.keys(data.defaults).map((k) => [k, data[k as keyof Writable]]),
  ) as Writable;
}
function Editor({ initial }: { initial: Settings }) {
  const [server, setServer] = useState(initial);
  const [s, set] = useState(() => writable(initial));
  const [drafts, draft] = useState<Partial<Record<Numeric, string>>>({});
  const [advanced, expand] = useState(false);
  const [dirty, mark] = useState(false);
  const [busy, wait] = useState(false);
  const [conflict, block] = useState(false);
  const [error, fail] = useState('');
  const [saved, confirm] = useState(false);
  const [reset, remount] = useState(0);
  const banner = useRef<HTMLDivElement>(null);
  const inputs = useRef<Partial<Record<Numeric, HTMLInputElement | null>>>({});
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  const dep = server.deployment;
  const ready =
    dep.browser_env_enabled && dep.browser_settings_enabled && dep.browser_runtime_available;
  function change(patch: Partial<Writable>) {
    set({ ...s, ...patch });
    mark(true);
    fail('');
    confirm(false);
  }
  function toggle(key: Flag, label: string, disabled = false) {
    return (
      <Switch
        hideLabel={Object.keys(providers).some((p) => key === p + '_enabled')}
        checked={s[key]}
        disabled={disabled}
        onChange={(value) => change({ [key]: value })}
      >
        {label}
      </Switch>
    );
  }
  function number(key: Numeric, disabled = false) {
    const [label, min, max] = limits[key];
    return (
      <label className="m-0 flex flex-row flex-wrap items-center gap-2 text-xs font-normal text-control">
        {label} ({min}-{max})
        <input
          aria-label={label}
          type="number"
          ref={(el) => {
            inputs.current[key] = el;
          }}
          min={min}
          max={max}
          step={key === 'pdf_max_bytes' ? 'any' : 1}
          disabled={disabled && drafts[key] === undefined}
          className="w-[82px] text-right"
          value={
            drafts[key] ??
            (key === 'pdf_max_bytes' ? String(Number((s[key] / mb).toFixed(2))) : s[key])
          }
          onChange={(e) => {
            draft({ ...drafts, [key]: e.target.value });
            change({});
          }}
        />
      </label>
    );
  }
  function move(index: number, delta: number) {
    const order = [...s.provider_priority];
    order.splice(index + delta, 0, ...order.splice(index, 1));
    change({ provider_priority: order });
  }
  function engine(key: string) {
    if (key === 'auto' || key === 'all') {
      if (s.ddgs_backends.length === 1 && s.ddgs_backends[0] === key) return;
      return change({ ddgs_backends: [key] });
    }
    const list = s.ddgs_backends.filter((x) => x !== 'auto' && x !== 'all');
    const next = list.includes(key) ? list.filter((x) => x !== key) : [...list, key];
    if (next.length) change({ ddgs_backends: next });
  }
  async function sync(reload = false) {
    if (pending.current || (!reload && conflict)) return;
    const payload = { ...s };
    if (!reload)
      for (const key of Object.keys(limits) as Numeric[]) {
        const raw = drafts[key];
        if (raw === undefined) continue;
        const [label, min, max] = limits[key];
        const n = Number(raw);
        if (
          !raw.trim() ||
          !Number.isFinite(n) ||
          n < min ||
          n > max ||
          (key !== 'pdf_max_bytes' && !Number.isInteger(n))
        ) {
          if (key !== 'max_read_pages' && key !== 'snapshot_ttl_hours') expand(true);
          fail(
            label +
              ' 请输入 ' +
              min +
              '–' +
              max +
              ' 范围内的' +
              (key === 'pdf_max_bytes' ? '数值' : '整数'),
          );
          requestAnimationFrame(() => {
            inputs.current[key]?.focus();
            inputs.current[key]?.scrollIntoView?.({ block: 'center' });
          });
          return;
        }
        payload[key] =
          key === 'pdf_max_bytes' ? Math.min(20971520, Math.max(262144, Math.round(n * mb))) : n;
      }
    const controller = new AbortController();
    pending.current = controller;
    wait(true);
    fail('');
    confirm(false);
    try {
      const result = reload
        ? await api<Settings>(settingsPath, { signal: controller.signal })
        : await send<Settings>(
            settingsPath,
            { ...payload, expected_revision: server.revision },
            'PATCH',
            controller.signal,
          );
      if (controller.signal.aborted) return;
      setServer(result);
      set(writable(result));
      draft({});
      mark(false);
      block(false);
      confirm(!reload);
      remount((x) => x + 1);
    } catch (e) {
      if (controller.signal.aborted) return;
      if (e instanceof ApiError && e.status === 409) block(true);
      else if (e instanceof ApiError && e.status === 422) {
        const raw = e.message.trim();
        fail(
          !raw || raw.startsWith('[') || raw.startsWith('{') || raw === 'HTTP 422'
            ? '配置未通过校验，请检查来源、域名与数字范围。'
            : raw,
        );
      } else fail(messageOf(e));
      requestAnimationFrame(() => banner.current?.scrollIntoView?.({ block: 'center' }));
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) wait(false);
    }
  }
  return (
    <div className="grid min-w-0 gap-4 text-[13px] leading-relaxed [overflow-wrap:anywhere]">
      <div ref={banner} className="empty:hidden">
        {conflict && (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#f3c8c4] bg-[#fdf2f2] p-3 text-danger"
          >
            保存冲突：该配置已在其他窗口更新，请先刷新最新配置后再保存。
            <Button variant="danger" compact disabled={busy} onClick={() => sync(true)}>
              刷新最新配置
            </Button>
          </div>
        )}
        {saved && (
          <div role="status" className="rounded-xl bg-[#eef5f2] p-3 text-brand">
            已保存在线与深度搜索设置，新发起的对话任务将立即按新配置生效（不影响进行中或历史任务）。
          </div>
        )}
      </div>
      <fieldset disabled={busy} className="m-0 grid min-w-0 gap-4 border-0 p-0">
        <section className={card}>
          <Row
            head
            title="1. 搜索源与优先顺位"
            desc="开箱 100% 零付费运行，扩展搜索引擎凭据仅由部署环境变量注入，绝不落库或明文回显。"
          >
            <StatusPill tone={dep.external_enabled ? 'success' : 'warning'}>
              外部联网总闸：{dep.external_enabled ? '已启用' : '已关闭'}
            </StatusPill>
            <StatusPill>
              GitHub 访问令牌：{dep.github_token_configured ? '已配置' : '未配置（匿名可用）'}
            </StatusPill>
          </Row>
          <Row
            title="学术论文一手源（arXiv / OpenAlex）"
            desc="来源偏好选「学术论文」时优先查官方论文接口，直出摘要与论文 PDF 原址。"
          >
            {toggle('arxiv_enabled', 'arXiv')}
            {toggle('openalex_enabled', 'OpenAlex')}
          </Row>
          <Row
            title="开源代码一手源（GitHub Search）"
            desc="来源偏好选「开源代码」时优先查官方仓库与发布说明，在 .env 配置 GITHUB_TOKEN 可免费提额。"
          >
            {toggle('github_enabled', 'GitHub')}
          </Row>
          <div className="grid gap-1.5 px-4 py-3">
            <strong>通用与扩展搜索引擎（按顺位依次调用，未配置的扩展源不可开启）</strong>
            {s.provider_priority.map((key, i) => {
              const [name, desc] = providers[key];
              const enabled = key === 'ddgs' || dep[`${key}_configured`];
              return (
                <div
                  key={key}
                  className={
                    'flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line p-2.5 ' +
                    (enabled ? 'bg-white' : 'bg-canvas text-muted')
                  }
                >
                  <div className="flex min-w-0 flex-[1_1_200px] items-center gap-2.5">
                    <StatusPill>顺位 {i + 1}</StatusPill>
                    <div>
                      <strong>{name}</strong>{' '}
                      <StatusPill tone={enabled ? 'success' : 'warning'}>
                        {enabled ? '已配置' : '未配置'}
                      </StatusPill>
                      <div className="text-[11.5px] text-muted">
                        {desc}
                        {!enabled && s[`${key}_enabled`] && '（历史遗留开启，请关闭后再保存）'}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {[-1, 1].map((delta) => (
                      <Button
                        key={delta}
                        compact
                        variant="secondary"
                        aria-label={(delta < 0 ? '上移' : '下移') + name}
                        disabled={!s.provider_priority[i + delta]}
                        onClick={() => move(i, delta)}
                      >
                        {delta < 0 ? <ArrowUp size={13} /> : <ArrowDown size={13} />}
                      </Button>
                    ))}
                    {toggle(`${key}_enabled`, name, !enabled && !s[`${key}_enabled`])}
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        <section className={card}>
          <Row
            head
            title="2. 深度搜索策略与临时快照"
            desc="普通聊天始终仅在用户手动开启时进入深度搜索，新任务启动时冻结当前设置。"
          />
          <Row
            title="检索计划确认模式"
            desc="计划正文输出在主聊天区，底部复用统一确认卡片，仅由本设置决定是否跳过确认。"
          >
            <Select
              aria-label="检索计划确认模式"
              value={s.plan_confirmation_mode}
              onValueChange={(v) =>
                change({ plan_confirmation_mode: v === 'skip' ? 'skip' : 'confirm' })
              }
            >
              <Select.Option value="confirm">先输出计划并确认（推荐）</Select.Option>
              <Select.Option value="skip">跳过确认直接开搜</Select.Option>
            </Select>
          </Row>
          <Row
            title="允许业务功能自主调用深度搜索"
            desc="开启后，研发工作台助手发现本地证据缺口时可自主发起深度搜索（普通聊天始终仅手动开启）。"
          >
            {toggle('allow_business_auto_deep_search', '自主调用')}
          </Row>
          <Row
            title="默认来源偏好、单次精读上限与临时快照保留时长"
            desc="探路抓取的网页默认按保留时长自动清理正文并保留原外链，绝不污染材料库。"
          >
            <Select
              aria-label="默认来源偏好"
              value={s.default_focus}
              onValueChange={(v) => change({ default_focus: v as SearchFocus })}
            >
              {focusKeys.map((k) => (
                <Select.Option key={k} value={k}>
                  来源偏好：{FOCUS_LABELS[k]}
                </Select.Option>
              ))}
            </Select>
            {number('max_read_pages')}
            {number('snapshot_ttl_hours')}
          </Row>
        </section>
        <section className={card}>
          <Row
            head
            title="3. 域名质量与过滤"
            desc="自动清洗协议与路径并去重（不支持纯 IP），屏蔽名单在候选进入模型前彻底过滤。"
          />
          <div key={reset} className="grid gap-3.5 px-4 py-3.5 md:grid-cols-2">
            <Domains
              preferred
              values={s.preferred_domains}
              change={(preferred_domains) => change({ preferred_domains })}
            />
            <Domains
              values={s.blocked_domains}
              change={(blocked_domains) => change({ blocked_domains })}
            />
          </div>
        </section>
        <section className={card}>
          <button
            type="button"
            aria-expanded={advanced}
            className="flex w-full flex-wrap items-center justify-between gap-2 rounded-xl px-4 py-3 text-left hover:bg-canvas aria-expanded:rounded-b-none aria-expanded:bg-canvas"
            onClick={() => expand(!advanced)}
          >
            <span>
              <strong className="text-sm">高级检索与抓取参数（按需展开）</strong>
              <span className="mt-1 block text-xs text-muted">
                内置免费聚合子引擎、地区与安全过滤、单次条数/超时、在线 PDF
                限制、动态网页无头降级、反思轮数与并行分工。
              </span>
            </span>
            <span className="flex items-center gap-1 text-xs text-brand">
              {advanced ? '收起高级设置' : '展开高级设置'}
              <ChevronDown size={15} className={advanced ? 'rotate-180' : ''} />
            </span>
          </button>
          {advanced && (
            <>
              <Row
                title="内置免费聚合子引擎"
                desc="可选择「自动选择 / 全部引擎」，或按需多选具体公开引擎（与「自动 / 全部」互斥，至少保留 1 项）。"
              >
                {Object.entries(engines).map(([key, name]) => (
                  <button
                    type="button"
                    key={key}
                    aria-pressed={s.ddgs_backends.includes(key)}
                    className="rounded-full border border-line px-2.5 py-1 text-xs text-control aria-pressed:border-[#cde0d8] aria-pressed:bg-[#eef5f2] aria-pressed:text-brand"
                    onClick={() => engine(key)}
                  >
                    {name}
                  </button>
                ))}
              </Row>
              <Row
                title="地区偏好、安全过滤与基础请求配额"
                desc="控制常规单次查询返回条数与单次请求超时上限。"
              >
                <Select
                  aria-label="地区偏好"
                  value={s.region}
                  onValueChange={(region) => change({ region })}
                >
                  <Select.Option value="auto">地区：自动（按语种）</Select.Option>
                  <Select.Option value="cn-zh">地区：中文优先</Select.Option>
                  <Select.Option value="us-en">地区：英文（美国）</Select.Option>
                  <Select.Option value="wt-wt">地区：全球通用</Select.Option>
                  {!['auto', 'cn-zh', 'us-en', 'wt-wt'].includes(s.region) && (
                    <Select.Option value={s.region}>{s.region}</Select.Option>
                  )}
                </Select>
                <Select
                  aria-label="安全过滤"
                  value={s.safesearch}
                  onValueChange={(v) => change({ safesearch: v as Writable['safesearch'] })}
                >
                  <Select.Option value="moderate">安全过滤：适中</Select.Option>
                  <Select.Option value="on">安全过滤：严格</Select.Option>
                  <Select.Option value="off">安全过滤：关闭</Select.Option>
                </Select>
                {number('max_results')}
                {number('timeout_seconds')}
              </Row>
              <Row
                title="在线 PDF 纯文本直读"
                desc="仅提取纯文本层防卡顿，扫描版 PDF 自动返回指引建议改走材料库上传识别。"
              >
                {toggle('pdf_read_enabled', '直读 PDF')}
                {number('pdf_max_bytes', !s.pdf_read_enabled)}
                {number('pdf_max_pages', !s.pdf_read_enabled)}
              </Row>
              <Row
                title="动态网页无头降级"
                desc="静态抓取内容过短时启用独立无头浏览器补抓（单页 ≤15 秒，抓完即关，不接管本机浏览器）。默认开启，需先到「内置工具 → 动态浏览器取证」启用无头运行环境后自动生效。"
              >
                <StatusPill tone={ready ? 'success' : 'warning'}>
                  {ready ? '无头运行环境已就绪' : '运行环境未就绪'}
                </StatusPill>
                {toggle('dynamic_fallback_enabled', '动态补抓', !ready)}
                {number('dynamic_fallback_max_pages', !ready || !s.dynamic_fallback_enabled)}
              </Row>
              <Row
                title="反思补查轮数与并行搜索分工"
                desc="限制有界反思补查轮数，并控制是否启用系统内置 2 路只读并行搜索分工（共享根任务预算）。"
              >
                {number('max_reflection_rounds')}
                {toggle('subagent_fanout_enabled', '2 路并行分工')}
              </Row>
            </>
          )}
        </section>
      </fieldset>
      <div className="sticky bottom-0 z-10 flex flex-wrap items-center justify-end gap-2 rounded-xl border border-line bg-white px-4 py-3 shadow-[0_-4px_16px_rgba(15,23,42,.05)]">
        <span className="mr-auto text-xs text-muted">
          {conflict ? (
            <span className="text-danger">{error || '配置已变化，请先刷新最新配置'}</span>
          ) : error ? (
            <span role="alert" className="text-danger">
              {error}
            </span>
          ) : dirty ? (
            '有未保存的更改（点击右侧保存生效）'
          ) : (
            '当前配置已与服务端同步'
          )}
        </span>
        <Button
          variant="secondary"
          disabled={busy}
          onClick={() => {
            change(server.defaults);
            draft({});
            remount((x) => x + 1);
          }}
        >
          恢复内置默认
        </Button>
        <Button disabled={busy || !dirty || conflict} onClick={() => sync()}>
          保存配置
        </Button>
      </div>
    </div>
  );
}
