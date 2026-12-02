import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { FileText } from 'lucide-react';
import { Link, useLocation } from 'react-router-dom';
import { api, useResource } from '../api/api';
import type { Evidence } from '../types/types';

const previewCache = new Map<string, Evidence>();

function rememberPreview(id: string, data: Evidence) {
  if (previewCache.size >= 200 && !previewCache.has(id)) {
    const oldest = previewCache.keys().next().value;
    if (oldest) previewCache.delete(oldest);
  }
  previewCache.set(id, data);
}

export function clearEvidencePreviewCache() {
  previewCache.clear();
}

export function evidenceTarget(evidence: Evidence): string | null {
  if (evidence.origin && /^https?:\/\//i.test(evidence.origin)) return evidence.origin;
  if (evidence.document_id) return `/knowledge/${evidence.document_id}?version=${encodeURIComponent(evidence.knowledge_version_id ?? '')}`;
  if (evidence.source_id && evidence.source_version_id) return `/sources/${evidence.source_id}?version=${encodeURIComponent(evidence.source_version_id)}${evidence.page ? `&page=${evidence.page}` : ''}`;
  return null;
}

function evidenceAddress(evidence: Evidence): string {
  if (evidence.origin && /^https?:\/\//i.test(evidence.origin)) return evidence.origin;
  if (evidence.workspace_path) return `data/agent-workspace/${evidence.workspace_path}`;
  if (evidence.origin) return evidence.origin;
  if (evidence.document_id) return `/knowledge/${evidence.document_id}`;
  if (evidence.source_id) return `/sources/${evidence.source_id}`;
  return `/evidence/${evidence.id}`;
}

function evidenceLocationMeta(evidence: Evidence): string {
  const parts: string[] = [];
  if (evidence.document_id) parts.push(`知识库${evidence.version ? ` v${evidence.version}` : ''}`);
  else if (evidence.origin && /^https?:\/\//i.test(evidence.origin)) parts.push('网页快照');
  else parts.push('来源材料');
  if (evidence.page) parts.push(`第 ${evidence.page} 页`);
  if (typeof evidence.start === 'number' && typeof evidence.end === 'number') {
    parts.push(`字符 ${evidence.start}–${evidence.end}`);
  }
  return parts.join(' · ');
}

function EvidenceHoverTooltip({
  data,
  loading,
  failed,
  clickHint,
}: {
  data: Evidence | null;
  loading: boolean;
  failed: boolean;
  clickHint: string;
}) {
  return (
    <span
      role="tooltip"
      className="pointer-events-none absolute bottom-[calc(100%+6px)] left-0 z-30 block w-[min(340px,80vw)] rounded-xl border border-line bg-white p-3 text-left text-xs font-normal text-ink shadow-lg"
    >
      {loading && !data && <span className="block text-muted">正在加载引用出处…</span>}
      {failed && !data && <span className="block text-muted">暂无法读取该引用摘要，点击查看详情。</span>}
      {data && (
        <>
          <span className="block font-semibold text-ink [overflow-wrap:anywhere]">{data.title}</span>
          <span className="mt-0.5 line-clamp-2 block break-all font-mono text-[11px] text-brand" title={evidenceAddress(data)}>
            {evidenceAddress(data)}
          </span>
          <span className="mt-0.5 block text-[11px] text-muted">{evidenceLocationMeta(data)}</span>
          {data.text && (
            <span className="mt-1.5 line-clamp-3 block rounded bg-canvas px-2 py-1 text-[11px] leading-relaxed text-control [overflow-wrap:anywhere]">
              {data.text.slice(0, 180)}
            </span>
          )}
          <span className="mt-1.5 block text-[10px] text-muted">{clickHint}</span>
        </>
      )}
    </span>
  );
}

/** 对话内联引用：悬停 200ms 按需预取出处地址与原文摘录（带内存缓存），点击打开侧栏定位。 */
type ChatCitationProps = {
  id: string;
  children: ReactNode;
  onOpenEvidence: (id: string, label: string, trigger: HTMLAnchorElement) => void;
};

export function ChatCitationLink(props: ChatCitationProps) {
  return <ChatCitationPreview key={props.id} {...props} />;
}

function ChatCitationPreview({ id, children, onOpenEvidence }: ChatCitationProps) {
  const bare = typeof children === 'string' && children.trim().toLowerCase() === 'citation';
  const fallback = useResource<Evidence>(bare && !previewCache.has(id) ? '/api/evidence/' + encodeURIComponent(id) : null);
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<Evidence | null>(() => previewCache.get(id) ?? null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const timer = useRef<number | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (timer.current !== null) window.clearTimeout(timer.current);
    };
  }, []);

  useEffect(() => {
    if (fallback.data) {
      rememberPreview(id, fallback.data);
      setData(fallback.data);
    }
  }, [id, fallback.data]);

  function scheduleOpen() {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      timer.current = null;
      setOpen(true);
      const cached = previewCache.get(id) ?? fallback.data;
      if (cached) {
        setData(cached);
        return;
      }
      if (fallback.loading) return;
      setLoading(true);
      setFailed(false);
      void api<Evidence>(`/api/evidence/${encodeURIComponent(id)}`)
        .then((res) => {
          rememberPreview(id, res);
          if (mounted.current) setData(res);
        })
        .catch(() => {
          if (mounted.current) setFailed(true);
        })
        .finally(() => {
          if (mounted.current) setLoading(false);
        });
    }, 200);
  }

  function closeNow() {
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
    setOpen(false);
  }

  return (
    <span className="relative inline-block" onMouseEnter={scheduleOpen} onMouseLeave={closeNow}>
      <a
        className="chat-citation"
        href={`/evidence/${id}`}
        onFocus={scheduleOpen}
        onBlur={closeNow}
        onClick={(event) => {
          if (event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
          event.preventDefault();
          closeNow();
          onOpenEvidence(id, event.currentTarget.textContent?.trim() || '引用资料', event.currentTarget);
        }}
      >
        <FileText size={14} aria-hidden="true" />
        {bare ? (fallback.data?.title ?? data?.title ?? '引用资料') : children}
      </a>
      {open && <EvidenceHoverTooltip data={data ?? fallback.data} loading={loading || fallback.loading} failed={failed || Boolean(fallback.error)} clickHint="点击打开原文侧栏定位" />}
    </span>
  );
}

/** 读取已存在的证据身份解析目标；不再次搜索，不登记新的模型阅读，悬停显示出处地址与摘录。 */
export function EvidenceLink({ id, children }: { id: string; children: ReactNode }) {
  const { pathname, search, hash } = useLocation();
  const { data } = useResource<Evidence>(`/api/evidence/${id}`);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (data) rememberPreview(id, data);
  }, [id, data]);
  const href = data ? evidenceTarget(data) : null;
  const label = typeof children === 'string' && children.trim().toLowerCase() === 'citation'
    ? data?.title ?? '引用资料' : children;
  const citationFrom = pathname.startsWith('/knowledge/') ? pathname + search + hash : undefined;
  const anchor = href && /^https?:\/\//i.test(href)
    ? <a href={href} target="_blank" rel="noreferrer noopener" onFocus={() => setOpen(true)} onBlur={() => setOpen(false)}>{label}</a>
    : <Link to={href ?? `/evidence/${id}`} state={citationFrom ? { citationFrom } : undefined} onFocus={() => setOpen(true)} onBlur={() => setOpen(false)}>{label}</Link>;
  return (
    <span className="relative inline-block" onMouseEnter={() => setOpen(true)} onMouseLeave={() => setOpen(false)}>
      {anchor}
      {open && data && <EvidenceHoverTooltip data={data} loading={false} failed={false} clickHint="点击前往来源原文" />}
    </span>
  );
}
