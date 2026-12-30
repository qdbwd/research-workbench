type DateLike = Date | string | number;
function display(value: DateLike, kind: 'date'|'time'|'both') {
  const d = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(d.getTime())) return '—';
  return kind === 'date' ? d.toLocaleDateString('zh-CN') : kind === 'time' ? d.toLocaleTimeString('zh-CN') : d.toLocaleString('zh-CN');
}
export const formatDateTime = (value: DateLike) => display(value, 'both');
export const formatDate = (value: DateLike) => display(value, 'date');
export const formatTime = (value: DateLike) => display(value, 'time');
