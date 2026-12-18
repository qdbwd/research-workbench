function parseUrl(href: string) {
  try { return new URL(href, window.location.origin); }
  catch { return undefined; }
}
/** 链接的身份只来自文件/对象；行号只是同一对象的阅读位置。 */
export function parseLineAnchor(href: string): { line?: number; endLine?: number } {
  const url = parseUrl(href);
  if (!url) return {};
  const m = url.hash.match(/^#L(\d+)(?:-L?(\d+))?$/i);
  const start = m?.[1] ?? url.searchParams.get('line');
  if (!start || !/^\d+$/.test(start) || Number(start) < 1) return {};
  const clean = (v: string) => Math.min(Number.MAX_SAFE_INTEGER, Math.max(1, Number(v)));
  const line = clean(start),
    last = m ? m[2] : url.searchParams.get('end_line');
  if (last !== undefined && last !== null && (/^-/.test(last) || Number(last) < 1)) return {};
  return { line, ...(last && /^\d+$/.test(last) ? { endLine: Math.max(line, clean(last)) } : {}) };
}
export const imagePath = (path: string) => /\.(png|jpe?g|webp|gif)$/i.test(path);
const codePath = (path: string) =>
  /\.(py|tsx?|jsx?|json|sql|sh|ya?ml|toml|css|html?|go|rs|java|c|cpp)$/i.test(path);
export function classifyObject(href: string, label = '') {
  if (!href.startsWith('/') || href.startsWith('//') || href.includes('\\') || Array.from(href).some(c => c.charCodeAt(0) < 32)) return;
  const url = parseUrl(href);
  if (!url) return;
  if (url.origin !== window.location.origin) return;
  const p = url.pathname;
  const anchor = parseLineAnchor(href);
  const hash = anchor.line
    ? '#L' + anchor.line + (anchor.endLine ? '-L' + anchor.endLine : '')
    : '';
  const iconFor = (path: string) => (imagePath(path) ? 'image' : codePath(path) ? 'code' : 'file');
  const wd = url.searchParams.get('path');
  if ((p === '/files' || p === '/workspace' || /^\/api\/workspace\/(preview|download)$/.test(p)) && wd) {
    const query = '?path=' + encodeURIComponent(wd),
      dl = '/api/workspace/download' + query;
    return {
      kind: imagePath(wd) ? ('image' as const) : ('workspace' as const),
      id: 'workspace:' + wd,
      icon: iconFor(wd),
      fullUrl: '/files' + query + hash,
      endpoint: imagePath(wd) ? dl : '/api/workspace/preview' + query,
      downloadUrl: dl,
      filename: wd.split('/').pop(),
      ...anchor,
    };
  }
  const del = p.match(
    /^\/(?:deliveries\/([\w-]+)|api\/deliveries\/([\w-]+)\/(?:preview|download))$/,
  );
  if (del) {
    const id = del[1] ?? del[2];
    return {
      kind: 'delivery' as const,
      id: 'delivery:' + id,
      icon: iconFor(label.replace(/\s*[（(][^()（）]*[）)]\s*$/, '').trim()),
      endpoint: '/api/deliveries/' + id + '/preview',
      downloadUrl: '/api/deliveries/' + id + '/download',
      fullUrl: '/deliveries/' + id + hash,
      ...anchor,
    };
  }
  const obj = p.match(/^\/(sources|knowledge|api\/web-snapshots)\/([\w-]+)$/);
  if (obj && p !== '/knowledge/reviews')
    return {
      kind:
        obj[1] === 'knowledge'
          ? ('knowledge' as const)
          : obj[1] === 'sources'
            ? ('source' as const)
            : ('web_snapshot' as const),
      icon: obj[1] === 'knowledge' ? 'book' : obj[1] === 'sources' ? 'file' : 'globe',
      key: obj[2],
      fullUrl: href,
    };
  const ref = p.match(
    /^\/research\/([\w-]+)\/(evidence\/([\w-]+)|experiments\/([\w-]+)\/script|experiment-series\/([\w-]+)\/verifier)$/,
  );
  if (ref) {
    const [, task, , evidence, attempt, series] = ref;
    return {
      kind: evidence
        ? ('excerpt' as const)
        : attempt
          ? ('experiment_script' as const)
          : ('experiment_verifier' as const),
      id: series ? 'verifier:' + series : p,
      ...(series ? {seriesId: series} : {}),
      icon: evidence ? 'file' : 'code',
      fullUrl: p + hash,
      ...anchor,
      endpoint:
        '/api/research-tasks/' +
        task +
        '/' +
        (evidence
          ? 'evidence/' + evidence
          : attempt
            ? 'experiments/' + attempt
            : 'experiment-series/' + series),
    };
  }
}
