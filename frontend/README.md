# 前端源码导航

前端使用 React、TypeScript、Vite 和 Tailwind CSS v4，保留客户端路由的 SPA 架构。启动、环境和依赖安装由[项目 README](../README.md)中的 Docker 工作流统一说明。

```text
src/
├── main.tsx               浏览器入口
├── app/                   路由、侧栏、鉴权壳层（AuthProvider）、应用装配、活动状态与跨页面测试
├── features/              页面、专用组件及就近的组件测试
│   ├── activity/          全局活动通知与运行概览
│   ├── auth/              单实例管理员登录页（开启访问保护时启用）
│   ├── chat/              聊天外壳（ChatShell）、流式时间线、右侧伴生工作台与资料分栏预览及输入框草稿
│   ├── knowledge/         知识目录、版本正文、向量知识库与在线/深度搜索设置
│   ├── changes/           草稿审阅与发布变更
│   ├── sources/           阅读材料、数据与模型、受控下载队列，含聊天下载审批卡
│   ├── research/          个人研发工作台（5-Tab：对话/研究地图/独立实验/分支提交/资料成果）
│   ├── runs/              任务详情单页、运行控制、子任务及产物、按需展开的模型与运行资料、完整诊断导出
│   ├── learning/          学习与整理任务及读者画像
│   ├── memory/            长期记忆、动态类别、回收站及自进化偏好
│   ├── evolution/         复盘中心与周期整理
│   ├── permissions/       执行审批、未知结果和命令规则
│   ├── tools/             工具与技能管理、按需正文/参数详情、工具组及共用能力选择器
│   ├── mcp/               MCP 候选、依赖准备、凭据、测试授权及移除清理
│   ├── skills/            完整技能包导入/试读、启停、更新、导出和移除
│   ├── subagents/         角色定义、独立创建/编辑页、共用字段与模板选择
│   └── system/            系统就绪状态、访问保护与模型稳定性观测、运行记录、外部接入与下载策略、备份核验
├── shared/
│   ├── api/               HTTP 请求、分页、ApiError、限流冷却与加载 Hook
│   ├── auth/              单实例会话状态、安全 next 跳转校验与 SSE 401 探测
│   ├── companion/         聊天右侧伴生工作台同源 iframe 桥接协议与路径/目录校验
│   ├── types/             多页面共用的业务类型
│   ├── state/             工作区/实验跨页刷新通知
│   └── ui/                Button、Select、Switch、StatusPill、Dialog、DocumentReader、FeatureGuide、Workbench、SettingsRow、ResizeHandle 等基础组件
└── styles/                Tailwind 入口、主题、基础控件和正文排版
    ├── styles.css         入口与扫描排除
    ├── theme.css          配色、字体、响应式断点（仅 md=760px / lg=1100px）
    ├── base.css           Preflight 之后的基础排版与表单默认值
    ├── controls.css       Button、Select 与折叠过渡共用样式
    └── content.css        Markdown、源码行号、分栏预览与材料文本
```

`app/App.tsx` 把 URL 映射到功能页面；页面通过 `shared/api` 调用后端，复用 `shared/ui` 展示结果。组件专属于一个功能时，继续放在对应 `features/` 下。只有多个功能实际共用的基础能力才进入 `shared/`，共享层不反向导入页面。

知识库的文章与审阅入口分别为`/knowledge`、`/knowledge/reviews`，旧`/changes`地址保留重定向；运行记录位于`/system?tab=runs`。聊天删除使用确认弹窗，受理后回到新对话，后台清理失败由系统健康页集中提示；最近会话展示活跃会话（含新建 0 消息活跃干净会话），右键/手机菜单支持重命名、置顶与归档。内部材料归属 ID 不等于已经开始一段聊天。

组件测试与被测功能放在一起；跨页面的集合行为测试在 `app/`；真实浏览器场景仍在 `tests/`。目录调整不更改页面地址、视觉风格和用户操作流程，也没有引入新状态管理框架。

侧栏新对话旁的 `ConversationSearchDialog` 支持全局搜索、归档恢复与命中消息直达。`chat/drafts`分别负责浏览器IndexedDB事务、编辑缓冲/跨标签通知和创建/发送回执核对。网络请求与本地事务分开；不要恢复成刷新后自动重新POST，或发送成功后无条件清空整份输入。旧`composerDraft.ts`仅保留sessionStorage迁入读取。草稿状态通过`useSyncExternalStore`接入React，组件测试使用fake-indexeddb，真实持久性和竞争仍由浏览器场景验证。

前端沿用适合本项目的功能分组，没有照搬 DeerFlow 的 Next.js 路由目录。与后端采用相同的原则：应用装配、功能代码和共用基础各有位置，目录深度以查找方便为准。

## 样式维护

Tailwind 通过官方 `@tailwindcss/vite` 插件参与开发与生产构建，依赖和版本固定在 `package.json`、`package-lock.json`；没有新增运行服务。布局、间距、响应式和局部状态直接放在组件的 `className` 中。原有 `card`、`composer` 等语义标记继续用于浏览器定位或局部选择器，不再各自依赖一套全局 CSS 布局。

颜色优先使用 `bg-brand`、`text-muted`、`border-line` 等主题工具；仅局部使用的既有细节色保留明确值。按钮使用 `shared/ui/Button.tsx`，链接可使用相同的 `button`、`button-secondary`、`button-quiet` 配方。页面上的尺寸工具可以覆盖配方，不靠提高选择器优先级或追加全局覆盖。

字号工具不自动改变行距，正文继续使用 1.9、表单使用各自行距。Markdown 是运行时材料，保留 `.markdown` 作用域的标题、列表、引用、表格和代码样式；源码阅读器也单独保留行号与定位规则。不要为减少 CSS 行数而破坏完整正文排版。

动态状态必须选择完整、可静态扫描的类名。例如 Badge 在几个固定颜色组合中选择，不拼接 `bg-${color}`。新增样式沿用 760px/1100px 的 `md`/`lg` 断点。入口排除组件测试，避免夹具里的类名进入产品样式。

在本项目 dev 容器的 `/workspace/frontend` 执行 `npm run build`、`npm run lint`、`npm test`。浏览器回归沿用隔离服务，覆盖聊天底栏、全文阅读和各管理页桌面/窄屏布局；见 `tests/chat-reader.spec.ts`、`tests/layout.spec.ts`、`tests/styles.spec.ts`。参考：[Vite 官方接入](https://tailwindcss.com/docs/installation/using-vite)、[主题变量](https://tailwindcss.com/docs/theme)、[Preflight](https://tailwindcss.com/docs/preflight)。


### UI/UX 正向设计准则（单一真相源）

正向视觉美学、色彩与精确语义令牌、排版层级、8px 空间布局、四态完备、表单与监控面板、AI 原生交互、无障碍（WCAG 2.1 AA）与 A/B 预览探索机制，统一见 [DESIGN_GUIDELINES.md](DESIGN_GUIDELINES.md)。所有新建页面、交互预览与重构实现须默认对齐该准则；下文聚焦 React/DOM/Tailwind 工程防坑红线。

### 高频前端防坑红线（实战沉淀）

- **严禁使用 `sm:` 断点**：`styles/theme.css` 已清空 Tailwind 默认断点，仅保留 `md`（760px）与 `lg`（1100px）；写 `sm:` 会静默失效导致宽屏布局退化（`DEV-149`、`DEV-155`）。
- **Tailwind v4 同属性色系类互斥**：不要在静态基础类名上再叠加同属性颜色/背景工具类（如已有 `bg-*` 再拼条件 `bg-*`），改用三元互斥选定单一完整类名（`DEV-136`）。
- **不以易变 Query 拼外层 React `key`**：外层容器 `key` 仅绑稳定实体 ID（如 `taskId`/`conversationId`），避免切 `?branch=`/`?tab=` 时整树卸载丢失状态；切换实体时须同步重置本地 `useState` 并用 `AbortController` 取消在途请求（`DEV-134`、`DEV-150`）。
- **中文输入法与焦点守卫**：所有 `Enter`/`Escape` 快捷键处理必须带 `e.nativeEvent.isComposing || e.keyCode === 229` 守卫；弹窗关闭回收焦点不得抢占无关输入控件（`DEV-135`、`DEV-142`）。
- **外部 Schema 安全降级**：渲染工具/表单外部 JSON Schema 时，对 Pydantic v2 `anyOf`、非对象结构按 `unknown` 优雅降级，严禁假设字段结构写死崩溃（`DEV-132`）。
- **既有 UI 增量边界与预览真实还原**：新功能优先采用精准增量插入；产出交互预览时周边既有区域（顶栏、菜单原有项、研发状态条等）必须对照真实源码 1:1 呈现或显式标注「保持原样」，凡涉及既有 UI 的删改或移位必须单独说明并获用户明示确认，严禁静默夹带改动。
- **多条目容器主动预留独立滚动条**：凡可能随使用增长至多条内容的区域（待选列表、多选标签/向量知识库区、产出参考清单、回执区、黑白名单、侧栏预览等），须按「20 条数据压力」预先设定最大高度与独立滚动条，并固定弹窗底部操作栏，避免勾选重渲染时滚动条回跳顶部。

### 多环境独立实验

环境与挂载契约在 `features/research/runtimeContract.ts`；草稿选择器在 `RuntimeFields.tsx`，只读代码与按阶段日志在 `RuntimeRun.tsx`，产出入仓在 `ExperimentExport.tsx`。聊天输入区通过 `ExperimentLiveStrip.tsx` 打开同一分支和轮次的工作台。真实离线浏览器用例与隔离服务在 `e2e/multi-runtime*` 和 `e2e/runtime_seed.py`。

### 外部协同编码

`features/system/CodingBridgePanel.tsx` 管理连接器、一次性配对凭证和设置。`features/research/codingBridgeApi.ts` 负责状态门控、委派读取与写入幂等。实验页和聊天页共用 `CodingCard.tsx`，发起委派与共用表单见 `CodingDialog.tsx` 和 `CodingFields.tsx`。聊天输入区的 `CodingLiveStrip.tsx` 与实验实况并列，通过既有会话事件和伴生工作台刷新协议同步。离线联调入口为 `e2e/coding-bridge.config.ts`。

### 工作台外部接入服务

`features/system/SystemPage.tsx` 让摘要行和 `ExternalMcpPanel.tsx` 共用一次总览请求。总览在进入页面、重新检查、写入成功或冲突、失败重试时更新，不参与基础依赖的轮询。`externalMcpApi.ts` 维护管理接口、写操作幂等与中文提示。`ExternalMcpDialog.tsx` 处理权限、限流和一次性签发回执，关闭即卸载。`ExternalMcpAudit.tsx` 展开后按游标读取审计。实验榜单、运行详情与知识草稿审阅通过 `shared/ui/components.tsx` 的 `ExternalSource` 展示提交时的客户端名称。离线联调入口为 `e2e/external-mcp.config.ts`。

### 研发标准计划模式与长程持续推进

`features/research/autopilotApi.ts` 维护持续推进状态查询、控制指令、就地裁决、全局偏好、锁前科学性预审与评审历史契约，并复用既有会话事件流同步跨页更新（不新增 `EventSource`）。对话页采用对称双槽：`ResearchPlanProposal.tsx` 在主聊天流自然展开 4 区块提案与 `<Markdown>` 渲染的 `PLAN.md`，底部保留单行批准条同时保持原生聊天框畅通；`AutopilotLiveStrip.tsx` 在停顿态于主聊天流自然展开「待你拍板汇总卡」（`DockQuestion` 风格竖排编号多行裁决、`evaluation_dispute` 专属缺口区与「查看交接单 ↗」）并在输入框上方保留单行续跑条，运行态仅留 `AutopilotNotice` 轻提示。工作台在 `ResearchFocus.tsx` / `ExecutionSettings.tsx` 提供双分区全局推进偏好，`VerifierPrecheck.tsx` 与 `EvaluationHistory.tsx` 分别承接锁裁判前科学性预审与 Tab 5 多轮语义色独立评审摘要。离线联调入口为 `e2e/research-autopilot.config.ts`。
