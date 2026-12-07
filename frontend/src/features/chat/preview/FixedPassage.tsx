import { useEffect, useRef, useState } from 'react';
import { useResource } from '../../../shared/api/api';
import type { Evidence } from '../../../shared/types/types';
import { Button } from '../../../shared/ui/Button';

/** 文档坐标由后端按 Unicode 字符计算；只有固定正文吻合时才展示定位上下文。 */
export function FixedPassage({ evidence }: { evidence: Evidence }) {
  const [whole, setWhole] = useState(false);
  const mark = useRef<HTMLElement>(null);
  const documentPath = evidence.document_id && evidence.knowledge_version_id
    ? `/api/knowledge/${encodeURIComponent(evidence.document_id)}?version_id=${encodeURIComponent(evidence.knowledge_version_id)}`
    : null;
  const sourcePath = evidence.source_version_id
    ? `/api/source-versions/${encodeURIComponent(evidence.source_version_id)}/content` : null;
  const current = useResource<{ body?: string; text?: string; segments?: { id: string; text: string }[] }>(
    documentPath ?? sourcePath,
  );
  const value = evidence.segment_id
    ? current.data?.segments?.find((segment) => segment.id === evidence.segment_id)?.text
    : current.data?.body ?? current.data?.text;
  const characters = value === undefined ? null : Array.from(value);
  const { start, end, text } = evidence;
  const positioned = characters !== null && start >= 0 && end <= characters.length && end > start
    && characters.slice(start, end).join('') === text;
  useEffect(() => {
    if (whole && positioned) mark.current?.scrollIntoView({ block: 'center' });
  }, [whole, positioned]);

  return <>
    <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
      <p className="m-0 text-xs text-control">
        {evidence.version != null && <>版本 {evidence.version} · </>}
        {evidence.page != null && <>第 {evidence.page} 页 · </>}
        原文第 {start + 1}–{end} 字符
      </p>
      {positioned && <Button className="button-quiet text-xs" onClick={() => setWhole(!whole)}>
        {whole ? '仅看引用附近' : evidence.page == null ? '展开完整正文' : '展开本页正文'}
      </Button>}
    </div>
    <p className="m-0 whitespace-pre-wrap text-sm leading-[1.85] [overflow-wrap:anywhere]">
      {positioned && characters.slice(whole ? 0 : Math.max(0, start - 300), start).join('')}
      <mark ref={mark} className="rounded-sm bg-[#fbefc9] text-inherit">{text}</mark>
      {positioned && characters.slice(end, whole ? undefined : end + 300).join('')}
    </p>
    {current.error && <p role="status" className="mt-3 text-xs text-control">完整版本暂不可读。以上为引用时保存的原文。</p>}
  </>;
}
