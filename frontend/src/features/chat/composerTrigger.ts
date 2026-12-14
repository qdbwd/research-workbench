// 五个底栏触发器统一保留键盘焦点环，展开和挂载仅用底色区分。
export function composerTrigger(open: boolean, mounted = false) {
  const base = 'border-0 rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[#b7d4c9]';
  const colors = mounted ? 'bg-[#eaf3ef] text-brand hover:bg-[#deece6]'
    : open ? 'bg-[#e9ecef] text-ink' : 'bg-transparent text-control hover:bg-[#f1f3f5] hover:text-ink';
  return base + ' ' + colors;
}
