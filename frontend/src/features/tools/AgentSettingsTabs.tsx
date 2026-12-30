import { NavLink } from 'react-router-dom';

const sections = [
  ['/tools', '内置工具'],
  ['/skills', '技能'],
  ['/mcp', 'MCP 连接'],
  ['/subagents', '子智能体'],
  ['/retrieval', '检索与向量'],
] as const;

export function AgentSettingsTabs() {
  return (
    <nav aria-label="智能体设置" className="mb-5 flex flex-wrap gap-1 max-md:gap-1.5 border-b border-line max-md:border-0">
      {sections.map(([to, label]) => (
        <NavLink key={to} to={to}
          className="max-md:inline-flex max-md:min-h-9 max-md:items-center max-md:rounded-full max-md:border max-md:border-line max-md:bg-white max-md:[&.active]:border-[#cde0d8] max-md:[&.active]:bg-[#eef5f2] border-b-2 border-transparent px-3 py-2 text-sm text-control hover:no-underline [&.active]:border-brand [&.active]:font-semibold [&.active]:text-brand">
          {label}
        </NavLink>
      ))}
    </nav>
  );
}
