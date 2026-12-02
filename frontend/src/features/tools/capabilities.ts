/** 展示身份与模型函数名分离；此结构不授予任何执行权限。 */
export type CapabilityChoice = {
  id: string;
  name: string;
  display_name?: string;
  summary?: string;
  description?: string;
  source?: string;
  group?: string;
  condition?: string;
  unavailable_reason?: string;
  disabled?: boolean;
  detail_url?: string;
  members?: CapabilityChoice[];
  status?: string;
};

const browserGroup = '浏览器操作（Playwright）';

const browserLabels: Record<string, { title: string; summary: string }> = {
  'builtin:browser_navigate': { title: '打开网页', summary: '打开获准的 HTTP(S) 页面并开始观察' },
  'builtin:browser_observe': { title: '观察页面元素', summary: '读取当前视口文本与可交互控件清单' },
  'builtin:browser_click': { title: '点击页面控件', summary: '按最新观察 ID 点击按钮、标签或翻页' },
  'builtin:browser_wait': { title: '等待页面加载', summary: '等待文本出现、消失或页面异步渲染完成' },
  'builtin:browser_back': { title: '返回上一页', summary: '回到浏览历史中的上一页并重新观察' },
  'builtin:browser_capture': { title: '采集网页正文与截图', summary: '归档不可变网页正文快照与 PNG 截图' },
  'builtin:browser_close': { title: '结束本次浏览', summary: '关闭本次取证会话并释放页面资源' },
};

const toolGroups: Record<string, string> = {
  browser: browserGroup,
  knowledge_read: '知识与材料',
  materials_read: '知识与材料',
  knowledge_maintenance: '知识与材料',
  delegation: '子任务',
  files_read: '文件与命令',
  files_write: '文件与命令',
  local_execution: '文件与命令',
  workspace_delivery: '文件与命令',
  skills: '文件与命令',
};

function browserLabel(choice: CapabilityChoice) {
  return choice.id.startsWith('builtin:') ? browserLabels[choice.id] : undefined;
}

export function capabilityName(choice: CapabilityChoice) {
  return browserLabel(choice)?.title || choice.display_name || choice.name;
}

export function capabilitySummary(choice: CapabilityChoice) {
  const summary = browserLabel(choice)?.summary || choice.summary || choice.description;
  return summary?.trim() === capabilityName(choice).trim() ? undefined : summary;
}

export function capabilityGroup(choice: CapabilityChoice) {
  if (browserLabel(choice)) return browserGroup;
  if (choice.condition === 'research') return '研发工作台';
  if (choice.group && Object.hasOwn(toolGroups, choice.group)) return toolGroups[choice.group];
  if (choice.detail_url?.startsWith('/api/skills/')) return '全部技能';
  if (choice.members) return '工具组';
  return '其他';
}

export function capabilityType(choice: CapabilityChoice) {
  if (choice.id.startsWith('builtin:')) {
    return browserLabel(choice) ? '内置 · ' + browserGroup : '内置工具';
  }
  if (choice.id.startsWith('middleware:')) return '中间件工具';
  if (choice.id.startsWith('mcp:')) return 'MCP 工具';
  if (choice.detail_url?.startsWith('/api/skills/')) return '技能';
  if (choice.members) return '工具组';
  return undefined;
}
