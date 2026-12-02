import { useEffect, useState } from 'react';
import { CircleHelp } from 'lucide-react';
import { Button } from './Button';
import { Dialog } from './Dialog';

const workflows = [
  ['知识库与证据问答', '上传 PDF、Markdown 或网页快照后会切分内容，符合条件的入库材料自动入队向量化。问答引用指向原文位置，噪声分块可在检索引擎中排除，原文会保留。'],
  ['个人研发工作台（四阶段推进）', '从描述痛点或目标开始，可按「探索澄清 → 调研拆解 → 验证证伪 → 综合交付」推进，逐步更新研究地图、核对反例并提交成果。工作台支持保存提交和分支 A/B 对比。'],
  ['记忆与自进化中心', '从对话纠正与已验收成果中提炼长期记忆与技能文档补丁。复盘只修改受管文本，不自动扩大权限，已生效的改动可在复盘记录中单项回滚。'],
  ['动态浏览器取证与 MCP 扩展', '内置浏览器默认在容器中使用独立的无头 Chromium，需要登录态时可按次挂接本机 CDP。外部 MCP 使用预装锁文件，逐项配置工具许可。'],
];

export function UsageGuideDrawer() {
  const [state, setState] = useState<'closed' | 'open' | 'closing'>('closed');
  useEffect(() => {
    if (state !== 'closing') return;
    const timer = window.setTimeout(() => setState('closed'), 240);
    return () => window.clearTimeout(timer);
  }, [state]);
  return <>
    <Button type="button" variant="brand" compact className="justify-start" onClick={() => setState('open')}>
      <CircleHelp size={16} aria-hidden="true" /> 使用指南
    </Button>
    {state !== 'closed' && <Dialog title="Research Workbench 使用指南" subtitle="4 条核心工作流速查"
      placement="guide" closing={state === 'closing'} onClose={() => setState('closing')}>
      <div className="grid gap-4">
        {workflows.map(([title, text], index) => <section key={title} className="space-y-1.5 rounded-xl border border-line p-4">
          <h3 className="m-0 text-[13px] font-semibold text-brand">{index + 1}. {title}</h3>
          <p className="m-0 text-[12.5px] leading-relaxed text-control">{text}</p>
        </section>)}
      </div>
    </Dialog>}
  </>;
}
