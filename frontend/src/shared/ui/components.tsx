import { Button } from './Button';
import { Children, createContext, isValidElement, useContext, useState } from 'react';
import type { ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import type { Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Link } from 'react-router-dom';
import { AlertCircle, ArrowRight, ArrowUpRight, BookOpen, FileText, Globe, LoaderCircle, Plug } from 'lucide-react';
import { messageOf, statusText } from '../api/api';
import type { Change, ChangeSet, Knowledge } from '../types/types';
import { classifyObject } from './lineAnchor';
import { Code2, Image as ImageIcon } from 'lucide-react';
import { Dialog } from './Dialog';

export type OpenMarkdownFile = (href: string, label: string, trigger: HTMLAnchorElement) => void;
const MarkdownLinks = createContext<{ onOpenFile?: OpenMarkdownFile }>({});
const InsideLink = createContext(false);

/** URL 解析器先规范化缩写 IP 和转义字符。浏览器端无法验证 DNS 或重定向终点。 */
function publicImage(src: string) {
  if (!/^https?:\/\/[^/\\\s]/i.test(src) || /[\\\s]/.test(src)) return false;
  try {
    const url = new URL(src);
    const host = url.hostname.replace(/\.+$/, '').toLowerCase();
    if (
      url.username
      || url.password
      || host.startsWith('[')
      || !host.includes('.')
      || /(?:^|\.)(localhost|localdomain|local|internal|lan|home|arpa)$/.test(host)
    ) return false;
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(host)) return true;
    const [a, b, c] = host.split('.').map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)))) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113));
  } catch {
    return false;
  }
}

const SafeMarkdownImage: NonNullable<Components['img']> = ({ src, alt }) => {
  const [failed, setFailed] = useState('');
  const linked = useContext(InsideLink);
  if (typeof src !== 'string' || !publicImage(src)) return <>[图片：{alt || '图片'}]</>;
  const label = alt || '查看原图';
  const content = failed === src ? <>[图片：{label} ↗]</> : (
    <img key={src} src={src} alt={label} loading="lazy" decoding="async" referrerPolicy="no-referrer"
      className="max-h-[520px] max-w-full rounded-lg border border-[#e5e7eb] object-contain"
      onLoad={() => setFailed('')}
      onError={() => setFailed(src)} />
  );
  return linked ? content : <a href={src} target="_blank" rel="noreferrer noopener">{content}</a>;
};

function linkText(node: ReactNode): string {
  return Children.toArray(node).map(child => typeof child === 'string' || typeof child === 'number' ? String(child)
    : isValidElement<{children?:ReactNode}>(child) ? linkText(child.props.children) : '').join('');
}
export function ObjectLink({ href, children, onOpenFile }: {
  href: string; children: ReactNode; onOpenFile?: OpenMarkdownFile;
}) {
  const label=linkText(children);
  const obj=classifyObject(href,label);
  const kind=obj?.icon??'file';
  const Icon=kind==='code'?Code2:kind==='book'?BookOpen:kind==='image'?ImageIcon:kind==='globe'?Globe:FileText;
  const target=obj?.fullUrl??href;
  return <Link to={target} reloadDocument={target.startsWith('/api/')} className="inline-obj-link" onClick={event => {
    if (!onOpenFile || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault();
    onOpenFile(href, event.currentTarget.textContent?.trim() || '资料', event.currentTarget);
  }}><Icon data-object-icon={kind} className="inline-obj-icon" size={13} aria-hidden="true" />{children}</Link>;
}

const MarkdownAnchor: NonNullable<Components['a']> = ({ href, children: content }) => {
  const children = <InsideLink.Provider value>{content}</InsideLink.Provider>;
  const { onOpenFile } = useContext(MarkdownLinks);
  if(href && classifyObject(href))return <ObjectLink href={href} onOpenFile={onOpenFile}>{children}</ObjectLink>;
  return href?.startsWith('/') ? <Link to={href}>{children}</Link>
    : <a href={href} target="_blank" rel="noreferrer noopener">
        {children}
        {href && /^https?:\/\//i.test(href) && (
          <ArrowUpRight className="inline-block align-[-0.12em] ml-0.5 shrink-0" size={12} aria-hidden="true" />
        )}
      </a>;
};

function wrapPlainBareUrls(part: string): string {
  return part.replace(/https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/g, (raw) => {
    let url = raw;
    let trail = '';
    while (url.length > 0 && /[.,;:!?'")\]"]$/.test(url)) {
      const ch = url.at(-1)!;
      if (ch === ')' && (url.match(/\(/g)?.length ?? 0) >= (url.match(/\)/g)?.length ?? 0)) break;
      if (ch === ']' && (url.match(/\[/g)?.length ?? 0) >= (url.match(/\]/g)?.length ?? 0)) break;
      trail = ch + trail;
      url = url.slice(0, -1);
    }
    return `<${url}>${trail}`;
  });
}

/** 防止 GFM 自动链接贪婪吞并紧随裸 URL 后的中文字符与全角标点，保留代码块与显式链接不变。 */
function isolateBareUrls(source: string): string {
  // 按围栏代码块（3+ 反引号或波浪线）/ 行内代码 / 已有 Markdown 或尖括号链接切片，仅处理纯文本段里的裸 URL。
  const token = /(^[ \t]*(`{3,})[^`\n]*\n[\s\S]*?(?:^[ \t]*\2`*[ \t]*(?:\n|(?![\s\S]))|(?![\s\S]))|^[ \t]*(~{3,})[^\n]*\n[\s\S]*?(?:^[ \t]*\3~*[ \t]*(?:\n|(?![\s\S]))|(?![\s\S]))|(`{3,})[\s\S]*?\4|(~{3,})[\s\S]*?\5|`[^`\n]+`|\[[^\]]*\]\([^)\n]+\)|<https?:\/\/[^>\s]+>)/gm;
  let out = '';
  let lastIndex = 0;
  for (const match of source.matchAll(token)) {
    const index = match.index ?? 0;
    if (index > lastIndex) out += wrapPlainBareUrls(source.slice(lastIndex, index));
    out += match[0];
    lastIndex = index + match[0].length;
  }
  if (lastIndex < source.length) out += wrapPlainBareUrls(source.slice(lastIndex));
  return out;
}

/** 保留正文对象链接和独立阅读入口；材料中的原始 HTML 不执行。 */
export function Markdown({
  text,
  onOpenFile,
}: {
  text: string;
  onOpenFile?: OpenMarkdownFile;
  streaming?: boolean;
}) {
  return (
    <MarkdownLinks.Provider value={{ onOpenFile }}><div className="markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        skipHtml
        components={{
          a: MarkdownAnchor,
          table: ({ children }) => <div className="markdown-table-scroll"><table>{children}</table></div>,
          img: SafeMarkdownImage,
        }}
      >
        {isolateBareUrls(text)}
      </ReactMarkdown>
    </div></MarkdownLinks.Provider>
  );
}

export function ErrorBox({ message }: { message?: string }) {
  return message ? (
    <div
      className="error-box mb-4 flex items-start gap-[9px] rounded-[7px] border border-[#efd1c6] bg-[#fff1ec] px-3.5 py-[11px] text-[13px] text-[#8b3434] [overflow-wrap:anywhere] [&>svg]:mt-0.5 [&>svg]:shrink-0"
      role="alert"
    >
      <AlertCircle size={18} />
      <span>{message}</span>
    </div>
  ) : null;
}
export function Loading() {
  return (
    <div
      className="loading flex items-center justify-center gap-2.5 px-5 py-10 text-sm text-muted"
      role="status"
    >
      <LoaderCircle
        className="spin animate-spin [animation-duration:1.5s] motion-reduce:animate-none"
        size={18}
      />
      正在加载…
    </div>
  );
}
export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="empty my-5 rounded-[10px] border border-dashed border-[#d1d5db] px-[25px] py-[55px] text-center text-muted [&>h3]:text-base [&>h3]:text-[#374151] [&>p]:mb-0 [&>p]:text-[13px]">
      <h3>{title}</h3>
      {children && <p>{children}</p>}
    </div>
  );
}
export function ResourceUnavailable({
  status,
  message,
  expired,
}: {
  status?: number;
  message?: string;
  expired?: boolean;
}) {
  if (status === 410 || expired) {
    return (
      <Empty title="过程缓存已过期">
        该运行过程缓存已超过 30 天自动清理，如需长期保留请下次提前保存到材料库或工作区。
      </Empty>
    );
  }
  if (status === 404) {
    return (
      <Empty title="该文件或文档已被移动或删除">
        对应内容已不在当前位置，可返回列表查看其他有效资料。
      </Empty>
    );
  }
  return <ErrorBox message={message || '内容暂时无法读取'} />;
}
export function Badge({ status }: { status: string }) {
  // 完整的静态类名供 Tailwind 构建扫描；不根据服务端状态拼接颜色类。
  const tone = ['running', 'published', 'answered'].includes(status)
    ? 'bg-[#eaf5ee] text-[#216342]'
    : ['failed', 'rejected'].includes(status)
      ? 'bg-[#f8e9e4] text-[#a44b40]'
      : ['interrupted', 'budget_exhausted', 'draft', 'draft_ready'].includes(status)
        ? 'bg-[#f5eedc] text-[#96772d]'
        : 'bg-[#f3f4f6] text-[#4b5563]';
  return (
    <span
      className={`badge inline-flex items-center rounded-[5px] px-[9px] py-[3px] text-[11px] leading-[1.6] whitespace-nowrap status-${status} ${tone}`}
    >
      {statusText[status] ?? status}
    </span>
  );
}
export function PageTitle({
  eyebrow,
  title,
  titleActions,
  children,
}: {
  eyebrow?: string;
  title: string;
  titleActions?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <header className="page-title mb-6 flex flex-wrap items-center justify-between gap-3 max-md:mb-5">
      <div className="min-w-0">
        {eyebrow && <p className="mb-1 text-xs text-control">{eyebrow}</p>}
        <div className="flex flex-wrap items-center gap-2"><h1 className="m-0 [overflow-wrap:anywhere]">{title}</h1>{titleActions}</div>
      </div>
      {children && <div className="flex flex-wrap items-center gap-2">{children}</div>}
    </header>
  );
}

/** 编辑器保留本地输入直到服务确认成功；冲突时不能清空用户修改。 */
export function KnowledgeEditor({
  article,
  onSave,
  onCancel,
}: {
  article: Knowledge;
  onSave: (edited: Knowledge) => Promise<void>;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(article);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [preview, setPreview] = useState(false);
  async function save() {
    setBusy(true);
    setError('');
    try {
      await onSave(value);
    } catch (error) {
      setError(messageOf(error));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="editor [&_.row_h2]:mb-0 [&_.row.between]:mb-5 card mb-5.5 rounded-[11px] border border-line bg-white p-6.5 max-md:p-4.5">
      <div className="row flex items-center gap-3 between justify-between">
        <h2>
          编辑文章 <span className="muted text-muted">基于 v{article.version}</span>
        </h2>
        <Button className="quiet button-quiet" onClick={() => setPreview(!preview)}>
          {preview ? '返回编辑' : '预览正文'}
        </Button>
      </div>
      <ErrorBox message={error} />
      <label>
        标题
        <input
          value={value.title}
          onChange={(e) => setValue({ ...value, title: e.target.value })}
        />
      </label>
      <div className="two-columns grid grid-cols-2 gap-5.5 max-lg:gap-[15px] max-md:grid-cols-1">
        <label>
          分类
          <input
            value={value.category}
            onChange={(e) => setValue({ ...value, category: e.target.value })}
          />
        </label>
        <label>
          标签（逗号分隔）
          <input
            value={value.tags.join(', ')}
            onChange={(e) =>
              setValue({
                ...value,
                tags: e.target.value
                  .split(/[,，]/)
                  .map((s) => s.trim())
                  .filter(Boolean),
              })
            }
          />
        </label>
      </div>
      {preview ? (
        <Markdown text={value.body} />
      ) : (
        <label>
          Markdown 正文
          <textarea
            className="code-input font-mono text-[13px]"
            rows={20}
            value={value.body}
            onChange={(e) => setValue({ ...value, body: e.target.value })}
          />
        </label>
      )}
      <div className="row flex items-center gap-3">
        <Button onClick={save} disabled={busy || !value.title.trim() || !value.body.trim()}>
          {busy ? '保存中…' : '保存新版本'}
        </Button>
        <Button className="secondary button-secondary" disabled={busy} onClick={onCancel}>
          取消编辑
        </Button>
      </div>
    </section>
  );
}

const actionLabels: Record<string, string> = {
  create: '新增',
  update: '修订',
  archive: '归档',
  restore: '恢复',
};

/** 结构性变更需要用户看见受影响文章并勾选；服务端仍会校验同一修订号。 */
export function ExternalSource({label,experiment=false}:{label?:string|null;experiment?:boolean}) {
  if (!label?.trim()) return null;
  const sizing=experiment?'whitespace-nowrap max-w-[200px]':'max-w-full [overflow-wrap:anywhere]';
  return <span className={'inline-flex min-w-0 items-center gap-1 rounded-md border border-line bg-canvas px-[7px] py-px align-middle text-[11.5px] font-normal text-control '+sizing}>
    <Plug size={13} strokeWidth={1.75} className="shrink-0" aria-hidden="true"/>
    {experiment ? <span className="truncate" title={label.trim()}>来源：{label.trim()}</span> : '外部来源：'+label.trim()}
  </span>;
}

export function ChangeReview({
  draft,
  busy,
  onPublish,
  onReject,
  onEdit,
}: {
  draft: ChangeSet;
  busy: boolean;
  onPublish: (confirmImpact: boolean) => Promise<void>;
  onReject: () => Promise<void>;
  onEdit: (operations: Change[]) => Promise<void>;
}) {
  const [confirmed, setConfirmed] = useState(false);
  const [editing, setEditing] = useState(false);
  const canEdit = draft.operations.some(op => op.action === 'create' || op.action === 'update');
  const [operations, setOperations] = useState(draft.operations);
  const [diffIndex, setDiffIndex] = useState<number>();
  const pending = ['draft', 'approved'].includes(draft.status);
  const source = draft.external_source_label?.trim();
  const externalSummary = pending ? '提交的待审草稿，需人工核对后手动发布，绝不静默覆盖正式文档。'
    : draft.status === 'published' ? '提交，已经人工核对并发布。'
    : draft.status === 'rejected' ? '提交的草稿，已拒绝发布。' : '提交的变更记录。';
  const publishedArticles =
    draft.status === 'published' && !draft.content_removed
      ? Array.from(
          draft.operations.reduce((map, item) => {
            if (item.action === 'archive' || !item.document_id || map.has(item.document_id)) {
              return map;
            }
            const title =
              draft.after?.[item.document_id]?.title ||
              item.title ||
              draft.before?.[item.document_id]?.title ||
              item.document_id;
            map.set(item.document_id, title);
            return map;
          }, new Map<string, string>()),
        )
      : [];
  return (
    <div className="review">
      <div className="card mb-5.5 rounded-[11px] border border-line bg-white p-6.5 max-md:p-4.5">
        <div className="row flex items-center gap-3 between justify-between">
          <h2>
            变更概览 <span className="muted text-muted">修订 {draft.revision}</span>
            {source && <> <ExternalSource label={source}/></>}
          </h2>
          <Badge status={draft.status} />
        </div>
        <p className="muted text-muted">
          共 {draft.operations.length} 篇文章。
          {source ? '由外部接入客户端「' + source + '」' + externalSummary + (draft.proactive ? '（主动维护建议）' : '')
            : draft.proactive ? '这是 Agent 主动提出的维护建议。' : '以下是本次任务准备的完整变更。'}
        </p>
        {draft.operations.map((item, index) => (
          <div
            className="impact-row flex items-center gap-[15px] border-t border-[#edf0e7] py-3 text-[13px] [&>span]:w-10 [&>span]:text-[11px] [&>span]:text-muted [&>strong]:flex-1"
            key={`${item.document_id}:${index}`}
          >
            <span>{actionLabels[item.action]}</span>
            <strong>
              {draft.after?.[item.document_id]?.title ||
                item.title ||
                draft.before[item.document_id]?.title ||
                item.document_id}
            </strong>
            <ArrowRight size={14} />
          </div>
        ))}
        {publishedArticles.length > 0 && (
          <div className="mt-4 flex min-w-0 flex-wrap items-center gap-2 border-t border-line pt-4">
            {publishedArticles.map(([id, title]) => (
              <Link
                key={id}
                className="button button-secondary button-compact max-w-full min-w-0"
                title={title}
                to={`/knowledge/${encodeURIComponent(id)}`}
              >
                <span className="truncate">
                  {publishedArticles.length === 1 ? '查看已发布文章 ↗' : `查看文章：${title} ↗`}
                </span>
              </Link>
            ))}
          </div>
        )}
      </div>
      {operations.map((item, index) => (
        <section
          className="card article mb-5.5 rounded-[11px] border border-line bg-white px-10 py-8 max-lg:p-[25px] max-md:p-4.5 [&>.tags]:mb-5.5"
          key={`${item.document_id}:${index}`}
        >
          <h2>
            {actionLabels[item.action]} ·{' '}
            {draft.after?.[item.document_id]?.title ||
              item.title ||
              draft.before[item.document_id]?.title}
          </h2>
          {editing && ['create', 'update'].includes(item.action) ? (
            <>
              <label>
                文章标题
                <input
                  value={item.title}
                  onChange={(e) =>
                    setOperations(
                      operations.map((op, i) =>
                        i === index ? { ...op, title: e.target.value } : op,
                      ),
                    )
                  }
                />
              </label>
              <label>
                草稿正文
                <textarea
                  rows={16}
                  value={item.body}
                  onChange={(e) =>
                    setOperations(
                      operations.map((op, i) =>
                        i === index ? { ...op, body: e.target.value } : op,
                      ),
                    )
                  }
                />
              </label>
            </>
          ) : (
            <div className={draft.before[item.document_id]?.body ? 'grid gap-4 lg:grid-cols-2' : ''}>
              {draft.before[item.document_id]?.body && <section className="min-w-0 rounded-xl border border-line bg-canvas p-4">
                <h3 className="m-0 text-sm">已发布正文</h3>
                <Markdown text={draft.before[item.document_id].body} />
              </section>}
              <section className="min-w-0 rounded-xl border border-line p-4">
                <h3 className="m-0 text-sm">本次草稿</h3>
                <Markdown text={draft.after?.[item.document_id]?.body ??
                  (item.body || draft.before[item.document_id]?.body || '此操作保留历史版本。')} />
              </section>
            </div>
          )}
          <Button type="button" className="button-secondary mt-4 text-xs" onClick={() => setDiffIndex(index)}>查看与原文的差异</Button>
          {diffIndex === index && <Dialog title="正文差异" onClose={() => setDiffIndex(undefined)}>
            <pre className="diff border-l-2 border-[#afc69d] text-xs">
              {draft.differences.find((d) => d.document_id === item.document_id)?.diff ||
                '没有正文差异'}
            </pre>
          </Dialog>}
        </section>
      ))}
      {pending && (
        <div className="review-actions [&_.check]:mb-5 [&>p]:mt-3.5 [&>p]:mb-0 card mb-5.5 rounded-[11px] border border-line bg-white p-6.5 max-md:p-4.5">
          {draft.requires_impact_confirmation && (
            <label className="check m-0 flex-row items-center gap-2 font-normal">
              <input
                type="checkbox"
                checked={confirmed}
                onChange={(e) => setConfirmed(e.target.checked)}
              />
              我已核对以上受影响文章，确认合并、拆分或归档范围
            </label>
          )}
          <div className="row flex items-center gap-3 wrap flex-wrap">
            {editing ? (
              <>
                <Button
                  disabled={busy}
                  onClick={() =>
                    void onEdit(operations)
                      .then(() => setEditing(false))
                      .catch(() => {})
                  }
                >
                  保存草稿修订
                </Button>
                <Button
                  className="secondary button-secondary"
                  onClick={() => {
                    setOperations(draft.operations);
                    setEditing(false);
                  }}
                >
                  取消编辑
                </Button>
              </>
            ) : (
              <>
                <Button
                  disabled={busy || (draft.requires_impact_confirmation && !confirmed)}
                  onClick={() => onPublish(confirmed)}
                >
                  确认并发布
                </Button>
                <Button
                  className="secondary button-secondary"
                  disabled={busy || !canEdit} aria-describedby={!canEdit ? 'draft-edit-'+draft.id : undefined}
                  onClick={() => setEditing(true)}
                >
                  编辑草稿
                </Button>
                {!canEdit && <span id={"draft-edit-"+draft.id} className="text-xs text-muted">纯归档或恢复草稿无需编辑正文，请直接审阅影响后发布或驳回。</span>}
                <Button
                  className="quiet button-quiet danger text-danger"
                  disabled={busy}
                  onClick={onReject}
                >
                  拒绝本次变更
                </Button>
              </>
            )}
          </div>
          <p className="muted text-muted small text-xs">
            发布会创建新版本。已有历史和来源引用保留；{source ? '拒绝后外部客户端无法再自动发布这份草稿。' : '拒绝后 Agent 无法再自动发布这份草稿。'}
          </p>
        </div>
      )}
    </div>
  );
}
