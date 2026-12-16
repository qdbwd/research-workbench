/** 列表摘录可能截断链接或代码块。保留链接文字，隐藏地址和代码块。 */
export function stripMarkdownSummary(md: string) {
  let fence = '';
  return md
    .split(/\r?\n/)
    .map((line) => {
      const body = line.trim().replace(/^(?:>\s*)+/, '');
      if (fence) {
        if (body.startsWith(fence) && !body.split(fence[0]).join('').trim()) fence = '';
        return '';
      }
      const start = body.match(/^(`{3,}|~{3,})/);
      if (start) {
        fence = start[1];
        return '';
      }
      if (/^(?:[-_*]{3,}|[| :\t-]*\|[| :\t-]*)$/.test(body)) return '';
      return body
        .replace(/^#{1,6}\s+|^(?:[-+*]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, '')
        .replace(/!?\[([^\]]*)\]\((?:[^()]|\([^()]*\))*(?:\)|$|\([^()]*$)/g, '$1')
        .replace(/\*{1,3}([^*]+?)\*{1,3}|~~([^~]+)~~/g, '$1$2')
        .replace(/(?<!\w)_{1,2}([^_]+)_{1,2}(?!\w)/g, '$1')
        .replace(/`+/g, '')
        .replace(/^\||\|$/g, '')
        .replace(/\|/g, ' · ');
    })
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}
