export type PreviewKind = 'excerpt' | 'web_snapshot' | 'evidence' | 'source' | 'delivery' | 'workspace' | 'screenshot'
  | 'changeset' | 'knowledge' | 'research_delivery' | 'research_experiment';

export type PreviewTabSpec = {
  id: string;
  label: string;
  kind: PreviewKind;
  endpoint: string;
  fullUrl: string;
  downloadUrl?: string;
  line?: number;
};

export type OpenPreview = (spec: PreviewTabSpec, trigger: HTMLElement) => void;

export const previewLabels: Record<PreviewKind, string> = {
  excerpt: '历史引用资料', web_snapshot: '临时网页快照', evidence: '固定引用', source: '采集资料', delivery: '交付文件', workspace: '工作区文件',
  screenshot: '网页截图', changeset: '知识草稿', knowledge: '已发布知识',
  research_delivery: '研发成果', research_experiment: '独立实验',
};

export function evidencePreview(id: string, label: string): PreviewTabSpec {
  const key = encodeURIComponent(id);
  return { id: `evidence:${id}`, label, kind: 'evidence', endpoint: `/api/evidence/${key}`, fullUrl: `/evidence/${key}` };
}

export function sourcePreview(id: string, title: string, url: string, version?: string | null): PreviewTabSpec {
  const parsed = new URL(url, window.location.origin);
  if (version) parsed.searchParams.set('version', version);
  const query = parsed.searchParams.size ? `?${parsed.searchParams}` : '';
  const path = `/sources/${encodeURIComponent(id)}${query}${parsed.hash}`;
  const endpoint = `/api/sources/${encodeURIComponent(id)}${version ? `?version_id=${encodeURIComponent(version)}` : ''}`;
  return { id: `source:${id}:${version ?? ''}`, label: title, kind: 'source', endpoint, fullUrl: path };
}

export function knowledgePreview(id: string, label: string, version?: string): PreviewTabSpec {
  const path = '/knowledge/' + encodeURIComponent(id);
  const key = version ? encodeURIComponent(version) : '';
  return { id: 'knowledge:' + id + ':' + key, label, kind: 'knowledge',
    endpoint: '/api' + path + (key ? '?version_id=' + key : ''),
    fullUrl: path + (key ? '?version=' + key : '') };
}

export function filePreview(href: string, label: string): PreviewTabSpec | undefined {
  const object = href.match(/^\/(sources|knowledge)\/([\w-]+)(?:[?#].*)?$/);
  if (object && !/^\/knowledge\/reviews(?:[?#]|$)/.test(href)) {
    const version = new URL(href, window.location.origin).searchParams.get('version') || undefined;
    return object[1] === 'sources' ? sourcePreview(object[2], label, href, version)
      : { ...knowledgePreview(object[2], label, version), fullUrl: href };
  }
  const legacy = href.match(/^\/(?:api\/)?evidence\/([\w-]+)$/);
  if (legacy) return evidencePreview(legacy[1], label);
  const excerpt = href.match(/^\/research\/([\w-]+)\/evidence\/([\w-]+)$/);
  if (excerpt) return { kind: 'excerpt', id: href, label, fullUrl: href,
    endpoint: '/api/research-tasks/' + excerpt[1] + '/evidence/' + excerpt[2] };
  const snapshot = href.match(/^\/api\/web-snapshots\/([\w-]+)(?:[?#].*)?$/);
  if (snapshot) return snapshotPreview(snapshot[1], label);
  const delivery = href.match(/^\/(?:api\/)?deliveries\/([\w-]+)(?:\/(?:download|preview))?(?:#L(\d+))?$/);
  if (delivery) {
    const [, id, line] = delivery;
    return { id: `delivery:${id}:${line ?? ''}`, label, kind: 'delivery', line: line ? Number(line) : undefined,
      endpoint: `/api/deliveries/${id}/preview`, downloadUrl: `/api/deliveries/${id}/download`,
      fullUrl: `/deliveries/${id}${line ? `#L${line}` : ''}` };
  }
  if (!/^\/api\/workspace\/(?:download|preview)\?/.test(href)) return;
  const url = new URL(href, window.location.origin);
  const path = url.searchParams.get('path');
  if (!path) return;
  const line = Number(url.hash.match(/^#L(\d+)$/)?.[1] ?? url.searchParams.get('line')) || undefined;
  const query = 'path=' + encodeURIComponent(path);
  return { id: `workspace:${path}:${line ?? ''}`, label, kind: 'workspace', line,
    endpoint: `/api/workspace/preview?${query}`, downloadUrl: `/api/workspace/download?${query}`,
    fullUrl: `/files?${query}${line ? `#L${line}` : ''}` };
}

export function snapshotPreview(id: string, label: string): PreviewTabSpec {
  const endpoint = '/api/web-snapshots/' + encodeURIComponent(id);
  return { id: 'web_snapshot:' + id, kind: 'web_snapshot', label, endpoint, fullUrl: endpoint };
}

export function screenshotPreview(runId: string, artifactId: string): PreviewTabSpec {
  const fullUrl = `/runs/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(artifactId)}`;
  return { id: `screenshot:${runId}:${artifactId}`, kind: 'screenshot', label: '网页截图',
    endpoint: `/api${fullUrl}/image`, fullUrl };
}
