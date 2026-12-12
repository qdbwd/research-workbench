export const FOCUS_LABELS = {
  general: '全网综合',
  docs: '官方与技术文档',
  academic: '学术论文',
  code: '开源代码',
};
export type SearchFocus = keyof typeof FOCUS_LABELS;
export const focusKeys = Object.keys(FOCUS_LABELS) as SearchFocus[];
export const settingsPath = '/api/web-search/settings';
