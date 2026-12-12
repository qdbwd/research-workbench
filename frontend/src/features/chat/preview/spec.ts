export type PreviewKind = 'web_snapshot' | 'evidence' | 'source' | 'delivery' | 'workspace' | 'screenshot'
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
  web_snapshot: '临时网页快照', evidence: '固定引用', source: '采集资料', delivery: '交付文件', workspace: '工作区文件',
  screenshot: '网页截图', changeset: '知识草稿', knowledge: '已发布知识',
  research_delivery: '研发成果', research_experiment: '独立实验',
};

export function evidencePreview(id: string, label: string): PreviewTabSpec {
  const key = encodeURIComponent(id);
  return { id: `evidence:${id}`, label, kind: 'evidence', endpoint: `/api/evidence/${key}`, fullUrl: `/evidence/${key}` };
}

export function sourcePreview(id: string, title: string, url: string, version?: string | null): PreviewTabSpec {
  const search = new URLSearchParams(url.split('?')[1]);
  if (version) search.set('version', version);
  const query = search.size ? `?${search}` : '';
  const path = `/sources/${encodeURIComponent(id)}${query}`;
  const endpoint = `/api/sources/${encodeURIComponent(id)}${version ? `?version_id=${encodeURIComponent(version)}` : ''}`;
  return { id: `source:${id}:${version ?? ''}`, label: title, kind: 'source', endpoint, fullUrl: path };
}

export function filePreview(href: string, label: string): PreviewTabSpec | undefined {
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
