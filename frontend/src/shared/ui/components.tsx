import { Button } from './Button';
import { createContext, useContext, useState } from 'react';
import type { ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import type { Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Link } from 'react-router-dom';
import { AlertCircle, ArrowRight, FileText, LoaderCircle } from 'lucide-react';
import { messageOf, statusText, useResource } from '../api/api';
import type { Change, ChangeSet, Evidence, Knowledge } from '../types/types';
import { ChatCitationLink, EvidenceLink } from './EvidenceLink';
import { Dialog } from './Dialog';

type OpenEvidence = (id: string, label: string, trigger: HTMLAnchorElement) => void;
export type OpenMarkdownFile = (href: string, label: string, trigger: HTMLAnchorElement) => void;
const MarkdownLinks = createContext<{ embeddedEvidence: boolean; onOpenEvidence?: OpenEvidence; onOpenFile?: OpenMarkdownFile }>({
  embeddedEvidence: false,
});

function EmbeddedCitation({ id, children }: { id: string; children: ReactNode }) {
  const bare = typeof children === 'string' && children.trim().toLowerCase() === 'citation';
  const evidence = useResource<Evidence>(bare ? '/api/evidence/' + encodeURIComponent(id) : null);
  return <a className="chat-citation" href={'#evidence-' + id}>
    <FileText size={14} aria-hidden="true" />{bare ? evidence.data?.title ?? '引用资料' : children}
  </a>;
}

export function ObjectLink({ href, children, onOpenFile }: {
  href: string; children: ReactNode; onOpenFile?: OpenMarkdownFile;
}) {
  return <Link to={href} reloadDocument={href.startsWith('/api/')} className="inline-obj-link" onClick={event => {
    if (!onOpenFile || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault();
    onOpenFile(href, event.currentTarget.textContent?.trim() || '资料', event.currentTarget);
  }}><FileText className="inline-obj-icon" size={13} aria-hidden="true" />{children}</Link>;
}

const MarkdownAnchor: NonNullable<Components['a']> = ({ href, children }) => {
  const { embeddedEvidence, onOpenEvidence, onOpenFile } = useContext(MarkdownLinks);
  const delivery = href?.match(/^\/api\/deliveries\/([a-f0-9-]+)\/(?:download|preview)(#L\d+)?$/);
  // 交付文件先进入全文阅读器；下载按钮在阅读器中仍走原 HTTP 接口。
  const file = delivery ? `/deliveries/${delivery[1]}${delivery[2] ?? ''}`
    : href?.match(/^\/api\/workspace\/(?:download|preview)\?/) ? href.replace(/^\/api\/workspace\/[^?]+/, '/files') : null;
  if (file && href) {
    return <Link to={file} onClick={(event) => {
      if (!onOpenFile || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button !== 0) return;
      const label = event.currentTarget.textContent?.trim() || '文件预览';
      event.preventDefault();
      onOpenFile(href, label, event.currentTarget);
    }}>{children}</Link>;
  }
  if (href && /^\/(?:sources|knowledge|api\/web-snapshots)\/[\w-]+(?:[?#].*)?$/.test(href)
      && !/^\/knowledge\/reviews(?:[?#]|$)/.test(href)) {
    return <ObjectLink href={href} onOpenFile={onOpenFile}>{children}</ObjectLink>;
  }
  const citation = href?.match(/^\/api\/evidence\/([\w-]+)$/);
  if (citation) {
    const id = citation[1];
    if (embeddedEvidence) return <EmbeddedCitation id={id}>{children}</EmbeddedCitation>;
    if (onOpenEvidence) {
      return <ChatCitationLink id={id} onOpenEvidence={onOpenEvidence}>{children}</ChatCitationLink>;
    }
    return <EvidenceLink id={id}>{children}</EvidenceLink>;
  }
  return href?.startsWith('/') ? <Link to={href}>{children}</Link>
    : <a href={href} target="_blank" rel="noreferrer noopener">{children}</a>;
};

/** 防止 GFM 自动链接贪婪吞并紧随裸 URL 后的中文字符与全角标点，保留代码块与显式链接不变。 */
function isolateBareUrls(source: string): string {
  // 按围栏代码块（``` / ~~~） / 行内代码 / 已有 Markdown 或尖括号链接切片，仅处理纯文本段里的裸 URL。
  const token = /(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`|\[[^\]]*\]\([^)\n]+\)|<https?:\/\/[^>\s]+>)/g;
  return source
    .split(token)
    .map((part, idx) => {
      if (idx % 2 === 1) return part;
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
    })
    .join('');
}

/** 保留正文内联引用和独立阅读入口；材料中的原始 HTML 不执行。 */
export function Markdown({
  text,
  embeddedEvidence = false,
  onOpenEvidence,
  onOpenFile,
  streaming = false,
}: {
  text: string;
  embeddedEvidence?: boolean;
  onOpenEvidence?: OpenEvidence;
  onOpenFile?: OpenMarkdownFile;
  streaming?: boolean;
}) {
  // 流式占位符完整闭合后才交给 Markdown，保留代码中的字面量。
  const marker = streaming ? text.match(/\[citation(?:\s*:[^\]\n]*|\]\(\/api\/evidence\/[^)\n]*)$/i) : null;
  const prefix = marker ? text.slice(0, marker.index) : text;
  const inCode = (prefix.match(/^ {0,3}(?:`{3,}|~{3,})/gm)?.length ?? 0) % 2 === 1
    || (prefix.split('\n').at(-1)?.match(/`/g)?.length ?? 0) % 2 === 1;
  const visible = marker && !inCode ? prefix : text;
  return (
    <MarkdownLinks.Provider value={{ embeddedEvidence, onOpenEvidence, onOpenFile }}><div className="markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        skipHtml
        components={{
          a: MarkdownAnchor,
          table: ({ children }) => <div className="markdown-table-scroll"><table>{children}</table></div>,
          img: ({ src, alt }) => (
            <a href={src} target="_blank" rel="noreferrer noopener">
              [图片：{alt || '查看原图'}]
            </a>
          ),
        }}
      >
        {isolateBareUrls(visible)}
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
  const [operations, setOperations] = useState(draft.operations);
  const [diffIndex, setDiffIndex] = useState<number>();
  const pending = ['draft', 'approved'].includes(draft.status);
  return (
    <div className="review">
      <div className="card mb-5.5 rounded-[11px] border border-line bg-white p-6.5 max-md:p-4.5">
        <div className="row flex items-center gap-3 between justify-between">
          <h2>
            变更概览 <span className="muted text-muted">修订 {draft.revision}</span>
          </h2>
          <Badge status={draft.status} />
        </div>
        <p className="muted text-muted">
          共 {draft.operations.length} 篇文章。
          {draft.proactive ? '这是 Agent 主动提出的维护建议。' : '以下是本次任务准备的完整变更。'}
        </p>
        {draft.operations.map((item) => (
          <div
            className="impact-row flex items-center gap-[15px] border-t border-[#edf0e7] py-3 text-[13px] [&>span]:w-10 [&>span]:text-[11px] [&>span]:text-[#8c9c7e] [&>strong]:flex-1"
            key={item.document_id}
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
      </div>
      {operations.map((item, index) => (
        <section
          className="card article mb-5.5 rounded-[11px] border border-line bg-white px-10 py-8 max-lg:p-[25px] max-md:p-4.5 [&>.tags]:mb-5.5"
          key={item.document_id}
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
                  disabled={busy}
                  onClick={() => setEditing(true)}
                >
                  编辑草稿
                </Button>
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
            发布会创建新版本。已有历史和来源引用保留；拒绝后 Agent 无法再自动发布这份草稿。
          </p>
        </div>
      )}
    </div>
  );
}
