# Research Workbench 项目上下文

更新：2026-12-03。开发对象：本 Git 仓库。历史批次交付流水已无损归档至 [历史上下文归档](docs/history/project-context-archive-20261124.md)，本文只维护当前接续状态与核心基线。

## 一、当前接续状态

- **`EXEC-12` 批次 B2（经 `EXEC-13` 闭合尾项，全量 4 维研发快照 Split Diff · 会话分支松耦合 · 暂停直注 Guidance · UI 精修，0 迁移，已封板推送）**：基于 `09178a9`（正式库维持 `0066`，75 文件，0 迁移）。完成全量 4 维研发快照（短哈希/血缘/禁空提交/可选自动摘要/验收里程碑投影复用/前进式工作区恢复/全分支全版本对称 Split Diff/去地图重复 Diff）、会话↔任务↔分支松耦合（顶檐秒切/主动解绑重绑/为分支新开干净会话）、暂停态原子直注 Guidance 并恢复（含集体暂停兄弟收口、保存点前显式 `flush` 与 `claim()` 豁免 `evolution_review`）、`update_research_map` 增量 Patch 与占位符归一化、成果结论直出聊天、5-Tab 无框墨绿底线、知识集多选弹窗与 Codex 单行底栏、任务详情顶栏重排及修复 `research-commits.spec.ts` 3 条过时定位器；同步沉淀 `AGENTS.md` / `frontend/README.md` 组件美学分层与交卷规范。经三轮独立只读复审清零 5+1 项 P1、6 项 P2 与 6 项真机小修（记入 `DEV-135`/`DEV-136`，Round 3 **0 P0 / 0 P1 / 0 P2 PASS**）；离线串行通过 Ruff/TypeScript/ESLint/Build/五类红线归零扫描/聊天输入框受保护区零样式改动、Pytest **151/151**、Vitest **243/243**（`--maxWorkers=1`）、Playwright **28/28**（2 既有沙箱用例 skip）+ 地图滚动条 **2/2**（57 张 1440px/390px 截图，测试 schema `478/478` 零残留）。[EXEC-12/13 验收](artifacts/verification/exec12/summary.md) · [三轮审查记录](artifacts/verification/exec12/cmd08-review.md)
- **`EXEC-11` 批次 B（研发工作台全链路体验闭环与后端契约修复，0 迁移，已封板推送 `09178a9`）**：基于 `3bc992b`（正式库维持 `0066`）。完成 `submit_research_delivery` 资料版本扩展校验与可诊断纠错、`config/research-methods.json` v2 4 阶段生产级提示词与专业方法收编受管 Skills（自动推进 + 手动锁定，100% 兼容历史冻结 v1 快照）、去掉 3 处强制填理由（保留要求修订必填）、研发工作台 5-Tab 信息架构与 Git 语义工作区、研究地图阅读/编辑分层 + 导图双视图 + 快捷状态下拉 + 实验归属节点 + 成果双向绑定、验收同事务自动封存不可变里程碑 Commit + 一键转知识库草稿（拒绝 `trial`、跨 Run `Evidence` 与 `research_excerpt` 分流）+ 验收后三路出口闭环，以及聊天产出折叠卡片（单批 CTE 聚合防 N+1）与裸 `[citation]` 标题回退。经 `CMD-08` 两轮独立只读审查清零 6 项 P1 + 7 组 P2（记入 `DEV-133`/`DEV-134`，Round 2 复审 0 P0 / 0 P1 PASS）；离线串行通过 Ruff/TypeScript/ESLint/Build/三项红线归零扫描、Pytest **119/119**、Vitest **221/221**（`--maxWorkers=1`）、Playwright **11/11**（`--workers=1`，30 张 1440/390 截图 1:1 核验，测试 schema `478/478` 零残留）。[EXEC-11 验收](artifacts/verification/exec11/summary.md) · [CMD-08 审查](artifacts/verification/exec11/cmd08-review.md)
- **`EXEC-10` 批次 A2（全站剩余老 UI 翻新与使用指引，纯前端 0 后端改动/0 迁移，已封板推送 `3bc992b`）**：基于 `cc52b3e`（正式库维持 `0066`）。完成 `FeatureGuide` 尾置 `?`、`CapabilitySelector` 白底分组与圆角 `Select` 筛选及 7 个内置浏览器工具口语化命名、`CapabilityDetails` 参数表（支持 Pydantic v2 `anyOf/oneOf` 与非对象降级）与原始 Schema 切换、`ToolGroupsPage`/`ToolsPage`/`SkillsPage`/`SystemPage` 1:1 翻新、`ChangesPage`/`SourcesPage`/`ExecutionApprovals`/`RunQuestions`（Codex 风格编号追问）彻底清零四种老青灰配色、以及 `SubagentsPage` 通栏行卡与 `LearningPage`/`LearningProfilesPage` 边框按钮和轻指引。经 `CMD-08` 两轮独立只读审查清零 3 项 P1 + 9 项 P2（记录于 `DEV-132`，Round 2 复审 0 P0 / 0 P1 PASS）；离线串行通过 TypeScript/ESLint/三项归零扫描、Vitest **211/211**（`--maxWorkers=1`）、Playwright **28/28**（`--workers=1`，15 组 1440/390 截图，测试 schema `478/478` 零残留）。[EXEC-10 验收](artifacts/verification/exec10/summary.md) · [CMD-08 审查](artifacts/verification/exec10/cmd08-review.md)
- **最新主干与正式库基线（2026-12-03）**：
  - 最新主干 `origin/main`：**`EXEC-12` 批次 B2**（前序 `09178a9` 批次 B、`3bc992b` 批次 A2、`cc52b3e` 批次 A；均 0 迁移，正式业务库 `knowledgeops` 维持 **`0066`**；升级前备份见 `artifacts/backups/knowledgeops-pre-0066-20261129.sql`）。
  - 下一步顺序：① 封板后重启 `scripts/dev.py` 让 Celery `worker` 加载最新后端，按 [讨论备忘](docs/plans/ux-and-architecture-notes-20261203.md) 升级人工试用 SOP V2；② 启动 **`EXEC-14`（记忆与进化中心 3 页 1:1 改版 + 记忆↔读者画像双向入口与双槽过滤修复，0 迁移）** 及后续 **学习与整理对话式重构 + 安全删除**（拟启用前端四步硬门禁含 AI 独立设计预审）；③ 按用户通知恢复推进冲刺包 2B/2A（当前继续暂缓）与后端防死锁加固。
  - **近期连续封板成果（`03ebe29` → `fd4a5d8` → `7bef6bb` → `66b25f2` → `0e4a862` → `cc52b3e`，均已推送 `origin/main`）**：
    - `cc52b3e`（`EXEC-09` 批次 A，0 迁移）：沉淀 `shared/ui` 统一组件库（`Select` / 四档边框按钮 / `ScrollPanel` / `FeatureGuide` / `UsageGuideDrawer` / `HistoryCleanupDialog` / `StatusPill`），生产源码原生 `<details>` 与 `<select>` 归零；1:1 翻新自进化/深度诊断/浏览器取证/MCP/有效工具/命令执行规则/运行记录；新增复盘单删批清定期维护、运行键集分页批清及检索引擎覆盖率口径对齐；确立 `AGENTS.md` 二.2 前端先预览后实现红线。[EXEC-09 验收](artifacts/verification/exec09/summary.md) · [CMD-07 审查](artifacts/verification/exec09/cmd07-review.md)
    - `EXEC-08`（0 迁移）：提示词前缀稳定化（`prompt_layout_version=1`，固定前缀 + 只追加历史 + 末尾动态块）、继承目录回退可裁剪背景（8/8 有界预览 + `context_background` 哈希复用补读 + 跨 root 权限隔离）、动态尾部精简（运行期撤回过滤 `unavailable_tools`、精简 `publication_choice`、当前活跃轮 `evidence_catalog` 去重与连续分页游标修复、透传可信 `task_origin`）、`7bef6bb` 真实基线布局 0 三重 SHA-256 逐字节兼容与旧 `call_id` 回执复用；同条件 DeepSeek 付费实测（8 请求/6 读取/6 校验码）主 Agent 加权缓存命中率 **`71.37% → 84.82%`**（末步 `76.65% → 89.70%`，全价未命中 token `-54.15%`）；修复 Playwright 活动夹具跨 spec 浮窗/占槽污染及两类过时断言（四份 spec 单 worker 串跑 20/20）。[EXEC-08 验收](artifacts/verification/exec08/summary.md) · [CMD-07 复审与对照](artifacts/verification/exec08/cmd07-patch-review.md)
    - `03ebe29`（`EXEC-06/07`，迁移 `0066`）：思考强度动态映射 `16K/32K/64K` 输出上限（小窗口钳位 `working_window // 4`）、RAG 排除块直读解耦、`0066` 会话置顶/归档/项目批量归档/手动未读/分支、Codex 风格侧栏菜单与自主推进弹窗。[交付与复验报告](artifacts/verification/sprint2-exec06/summary.md)
    - `fd4a5d8`（0 迁移）：升级 `AGENTS.md` 分层独立审查与原始报告/`mtime` 核验规则；对齐 CI 两项旧直读遮蔽断言至 RAG 检索零泄露新合同；将输入框顶部项目归属选择器限定为仅新建会话展示。
    - `7bef6bb`（0 迁移）：修复侧栏未读绿点/待处理橙点永不消退问题（进入活跃会话待 `ApplicationActivity` 首包就绪自动消未读；会话级橙点收窄为真实阻塞含子任务或未读且未被新成功根运行覆盖的失败，完整保留全局 APP-02 契约）；移除侧栏冗余「运行记录」主导航（保留 `/runs` 路由）；「任务详情」改为无箭头轻量胶囊样式并移除思考流底部重复入口。
- **指挥换班（2026-12-03）**：Antigravity `CMD-08`（`ca4b49da-ca38-4608-b2e5-7346e5c2383f`）完成 `EXEC-10`（`3bc992b`）与 `EXEC-11`（`09178a9`）两批全链路封板推送，及 `EXEC-12` 交互预览/四审/签发与首轮双路独立审查，现交接给 `CMD-09` 接手 `EXEC-12` Round 2 复审封板与 `EXEC-13`（记忆与进化中心 3 页 1:1 改版）。[发号表](docs/history/session-registry.md) · [本次交接](docs/history/cmd08-handoff.md) · [EXEC-12 首轮审查](artifacts/verification/exec12/cmd08-review.md)
- **阶段收口已完成项**：
  - 通用辅助模型工具 `call_model` 与 `auxiliary` 工具组已彻底下线（迁移 `0057`，见 [决策 0032](docs/decisions/0032-retire-auxiliary-call-model.md)），应用内部单次调用及历史兼容保留。
  - 工程治理与 CI（2026-11-24）：新增 [数据库总览与核心状态机](docs/database-and-state-machines.md)（7 大表群、5 条 DB 红线、五轨状态机）；[AGENTS.md](AGENTS.md) 将 OpenAI Codex 列入长期参考对象；已新增离线零付费 GitHub CI（[.github/workflows/ci.yml](.github/workflows/ci.yml)），CD 镜像发布暂缓。
- **研发助手主线进展**：
  - 按 [团队研发功能 PRD V0.4](docs/product/团队研发功能PRD.md)、[研发工作台技术设计 V0.6](docs/technical/研发工作台技术设计.md) 与 [产品设计进度](docs/product-design-progress.md) 沿 `main` 推进（先个人研发工作台，再两账号协作试用）。
  - **主线 A（Hermes 完整在线自进化体系，`0062`–`0063`，✅ 已推 `origin/main`）**：双槽记忆、隔离后台复盘、会话级 Prompt Cache 冻结快照、安全扫描与 `Pin/Lock`、Skill 不可变快照回滚 + 持久遥测 + Curator 整理、Learning Journey 时间线。2026-11-28 实测 Stage 0（14 步工具）后已自动触发 `skill_review` 并成功给 `deep-research/SKILL.md` 应用修订 2 补丁。[0062 复核](artifacts/verification/hermes-evolution-0062-review/summary.md) · [0063 验收](artifacts/verification/hermes-evolution-0063/summary.md)
  - **主线 B（Playwright MCP 动态浏览器取证，`0064`，✅ 已推 `origin/main`）**：容器无头 `launch` + Windows 本机可见浏览器 `attach`（CDP）、7 个只读工具、不可变网页快照与 PNG 截图归档。[0064 交付](artifacts/verification/playwright-mcp-0064/summary.md) · [0064 复核](artifacts/verification/playwright-mcp-0064-review/summary.md)
  - **冲刺包 1（RAG 向量知识库自动化与管理 UI，`0065`，✅ 已推 `origin/main` 且正式库升级至 `0065`）**：入库自动 Celery 异步向量化（`rag_index_jobs` 事务外盒）、逻辑知识集、只读 Chunk 预览与单块启停开关、在线 Hit Testing、聊天底栏挂载知识集。[0065 交付](artifacts/verification/rag-workbench-0065/summary.md) · [0065 复核](artifacts/verification/rag-workbench-0065-review/summary.md)
  - **冲刺包 2 · 阶段 1 + 联调热修（0 迁移，✅ 已推 `583f219`）**：聊天无边框流式 Markdown + 可折叠思考/工具步骤、任务详情与诊断页重构、路线 A2 会话删除与无主临时材料/草稿回收、控制锁顺序统一防 AB-BA 死锁、联调热修 1&2（含两轮独立代码审查修补）。[阶段 1 验收](artifacts/verification/chat-runs-ux/summary.md)
  - **冲刺包 2 · 阶段 2（进行中 ~75%）**：
    - 正式库 `knowledgeops` 已备好干净的 6 份支付网关压测/配置/复盘/RFC 专题材料包（知识集 `[联调] 支付网关高可用专题` `80aa6e96`，6 篇 14/14 分块全部向量就绪；集合外对照文档 `746d6346` 前端灰度规范），并产出完整人工试用手册 [research-workbench-trial-sop.md](artifacts/verification/sprint2-e2e/research-workbench-trial-sop.md)（含 F1–F10 事实清单与 Stage 0–6）。
    - 已完成 Stage 0 实测（`712ac409`）、全部前端体验统一/白底改造/研发工作台同页 5-Tab 重构与浏览器捕获修复，并全绿合入 `origin/main`；Stages 1–6 由用户亲自试用，指挥跟进试用反馈。三份报告按下述顺序定版。
    - 中长期架构演进池已沉淀至 [research-and-concurrency-backlog.md](docs/plans/research-and-concurrency-backlog.md)（其中冲刺包 2B 与 2A 已前移至 Sprint 2 最终实证报告之前，当前按用户指令**暂缓启动 2B**）。
- **下一步接续重点（按 [plan-01-2026-11-closeout.md](docs/plans/plan-01-2026-11-closeout.md) 优先级）**：
  1. **`EXEC-08` ✅ 已完成封板推送（0 迁移，[Brief](docs/plans/prompt-cache-and-e2e-hygiene-brief.md)）**：完成提示词前缀稳定化、继承目录可裁剪有界预览、动态尾部精简、`7bef6bb` 布局 0 真实基线逐字节与旧 `call_id` 兼容验证，以及 Playwright 串跑污染修复；离线 24 份后端定向回归 202/202、Playwright 四 spec 20/20、两轮只读子 Agent 复审 0 P0/0 P1，同条件 DeepSeek 付费实测主 Agent 加权缓存命中率 **`71.37% → 84.82%`**（末步 `89.70%`）。[CMD-07 复审记录](artifacts/verification/exec08/cmd07-patch-review.md) · [付费实测 v2](artifacts/verification/exec08/paid-cache-v2.json)
  2. **待用户通知恢复后推进冲刺包 2B & 2A（当前暂缓）**，再完成用户人工试用 SOP（Stages 1–6）与 Sprint 2 阶段 2 三大交付物：
     - 主交付：研发工作台全链路实证报告 + 同 6 份资料下普通单轮聊天 vs 6 阶段研发工作台 F1–F10 客观对照 + 真实账本耗时/成本 + 截图与演示 SOP（`artifacts/verification/sprint2-e2e/`）。
     - 核心后端交付：5 类离线零付费故障注入可靠性报告（停 TEI，在 `knowledgeops_test` + Redis DB 15：杀 worker 不自动续跑、重复投递幂等、SSE `Last-Event-ID` 断线续传、工具超时/未知回执防重发、预算熔断，`artifacts/verification/sprint2-fault-injection/`）。
     - 轻量辅助交付：25–30 题零付费纯检索 RAG 消融表（`BM25` vs `pgvector` vs `Hybrid RRF` vs `+ bge-reranker-v2-m3`，6 篇核心 + 10–12 篇同域干扰项，仅看 Hit@1/Recall@3/5/MRR@5/延迟/禁用块零泄露 + 2–3 个真实 Bad Case，不花钱跑 LLM Judge，`artifacts/verification/sprint2-rag-ablation/`）。
     - 收尾清理临时 `[联调]` 演示数据（保留用户原 3 个 LangGraph 会话与资产）。
  3. **Sprint 3**：最小 JWT 鉴权 + `owner_id` IDOR 隔离 + Redis 限流 + `ModelGateway` 429/5xx 重试与 Fallback + Dependabot 清理。
  4. **Sprint 4**：重写 `README.md` + 精简重写 `docs/architecture.md` + 图文 `SHOWCASE.md` 后封箱归档 `plan-01`。
- **既有未闭环工程项**：2026-10-31 APP-02～APP-05 独立验收仍有未通过项，记录在 [复核报告](docs/delivery/app02-app05-acceptance-20261031.md) 与 `docs/development-issues.md`（`DEV-121`），APP-01/06/07 继续暂缓。

## 二、当前技术栈与运行基线

- **后端**：Python 3.12 / FastAPI / SQLAlchemy / Alembic / LangChain `create_agent` / LangGraph / Deep Agents 0.7.23 / Celery + Redis / PostgreSQL 17（`pg_search`）。
- **前端**：React + TypeScript + Vite + Tailwind CSS v4（保留 SPA）。
- **运行模式与固定容器清单（严禁另起临时 DB/Redis 容器）**：
  - 开发模式（`compose.dev.yaml`）复用既有容器：`knowledgeops-agent-dev-1`（应用与测试执行容器）、`knowledgeops-agent-postgres-1`（PG 17 + `pg_search` + `pgvector`）、`knowledgeops-agent-redis-1`（Redis 7.4），以及按需启停的 GPU 嵌入容器 `knowledgeops-agent-tei-embedding-1`（离线测试不依赖）。
  - 测试统一使用现有 Postgres 内的 `knowledgeops_test`（含临时 schema，用后清理）与现有 Redis 的 15 号逻辑库（`redis://redis:6379/15`）；若既有容器处于停止态仅允许启动并复用，严禁 `docker run` 新建临时数据库或 Redis 容器。
  - 容器内用根 `.venv`（`/workspace/.venv/bin/python`）通过 `python scripts/dev.py` 统一启动 API、worker 和 Vite；单独测试/脚本用 `python scripts/dev.py --run ...`（Pytest/Vitest/Playwright 严禁并行，Vitest 必须 `--maxWorkers=1`）。
  - 生产部署：`compose.yaml` 拆分为 `api`、`worker`、`web`（Nginx 静态托管 + 反代）、`postgres`、`redis` 与一次性 `init`。
- **数据与存储分工**：
  - PG 三库隔离：`knowledgeops`（业务 + LangGraph 检查点）、`knowledgeops_accounting`（独立模型账本）、`knowledgeops_test`（测试库）。
  - 工作区文件在 `data/agent-workspace`（`knowledge/documents` 为可编辑视图，`knowledge/versions` 等为不可变正文）；PG 存元数据、版本、引用、草稿、运行与派生索引；Redis 仅作 Celery broker、SSE 实时桥与确定检查点的可丢弃缓存。
- **执行与安全边界**：
  - 当前通用任务使用 worker 内 `LocalShellBackend`（逻辑工作区隔离，不宣称 OS/容器级隔离）；研发实验使用独立交换目录 + 受信固定脚本摘要校验（默认关闭）。
  - 暂不引入多租户、对象存储容器、递归委派或独立记忆队列；MCP 默认服务为空；真实模型开关由 `.env` 的 `MODEL_CALLS_ENABLED` 控制。

## 三、核心文档入口

- 工程规则：[AGENTS.md](AGENTS.md)
- 全部文档导航：[docs/README.md](docs/README.md)
- 数据库主干与核心状态机（改表/改流程必读）：[docs/database-and-state-machines.md](docs/database-and-state-machines.md)
- 完整架构实现说明：[docs/architecture.md](docs/architecture.md)
- 实时进展与问题台账：[docs/progress.md](docs/progress.md)、[docs/development-issues.md](docs/development-issues.md)
