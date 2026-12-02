const labels: Record<string, string> = {
  queued: '入队排队', started: '开始执行', finished: '执行完成',
  interrupted: '执行中断', resumed: '恢复执行', cancel_requested: '已请求取消',
  pause_requested: '已请求暂停', paused: '执行已暂停', waiting_input: '等待用户输入',
  input_ready: '输入已就绪', waiting_children: '等待子任务',
  model_started: '开始模型调用', model_finished: '模型调用结束',
  model_delta: '模型输出片段', reasoning_delta: '推理输出片段',
  model_output_limit: '达到模型输出上限', model_protocol_error: '模型协议错误',
  tool_attempt: '准备调用工具', tool_started: '开始调用工具',
  tool_finished: '工具调用结束', tool_replayed: '复用工具回执',
  browser_action: '浏览器动作', browser_capture: '已采集网页证据',
  answer_citations_rendered: '已生成回答引用', answer_validation: '校验回答',
  approval_required: '等待审批', approval_resolved: '审批已处理',
  approval_invalidated: '审批已失效', approval_resumed: '审批后恢复运行',
  child_finished: '子任务已结束', child_instruction: '已收到子任务指示',
  child_started: '子任务开始', child_updated: '子任务状态更新',
  command_output_saved: '已保存命令输出', context_compacted: '上下文已压缩',
  context_summary_failed: '上下文摘要失败', delegated: '已委派子任务',
  evolution_cursor_counted: '已更新复盘游标', execution_policy_changed: '执行规则已变化',
  execution_reconciled: '执行结果已核对', execution_reconciliation_required: '等待核对执行结果',
  execution_unknown: '执行结果未知', execution_review_started: '开始审阅执行请求',
  execution_reviewed: '执行请求已审阅', mcp_review_started: '开始审阅 MCP 请求',
  mcp_reviewed: 'MCP 请求已审阅', file_operation_resolved: '文件操作已处理',
  file_operation_unknown: '文件操作结果未知', guidance_applied: '补充指令已应用',
  guidance_pending: '补充指令待处理', guidance_routed: '补充指令已路由', guidance_stale: '补充指令已失效',
  history_unavailable: '历史记录不可用', knowledge_files_synced: '知识文件已同步',
  learning_collaboration: '学习协作更新', learning_context: '学习上下文更新',
  learning_control: '学习状态变更', learning_operation: '学习操作已记录', learning_waiting: '等待继续学习',
  material_ready: '材料解析完成', mcp_decision: 'MCP 调用许可已核对',
  mcp_finished: 'MCP 调用结束', mcp_prepared: 'MCP 调用已准备',
  page_parsed: '页面解析完成', publication_intent: '发布意图已记录',
  question_answered: '补问已回答', question_pending: '补问待回答',
  question_siblings_blocked: '其他子任务等待补问', reference_search: '已检索参考资料',
  research_delivery_finalizing: '研发交付正在收尾', research_experiment_collected: '研发实验结果已收录',
  research_experiment_proposed: '已提出研发实验', resources_frozen: '运行资源已冻结',
  skill_materialized: '技能材料已生成', skill_read: '技能已读取',
};

export function diagnosticEventLabel(kind: string, status?: unknown) {
  if (kind === 'finished' && status === 'failed') return '执行失败';
  if (kind === 'finished' && status === 'cancelled') return '执行已取消';
  if (kind === 'finished' && status === 'budget_exhausted') return '执行额度耗尽';
  return labels[kind] ?? '其他运行事件';
}
