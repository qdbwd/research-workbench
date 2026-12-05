# Research Workbench 项目上下文

更新：2026-12-05。开发对象：本 Git 仓库。历史批次交付流水已无损归档至 [历史上下文归档](docs/history/project-context-archive-20261124.md)，本文只维护当前接续状态与核心基线。

## 一、当前接续状态

- **`EXEC-16` 基础对话 Phase 1（统一会话级 SSE 实时流 · 聚合快照 · 直发 Steer 去伪 Run · 流式秒停 · 统一时间线与覆盖式补问/审批，迁移 `0067`，三轮独立审查 PASS，待授权封板推送与正式库升级）**：基于 `05bf9ad`（正式业务库 `knowledgeops` 仍维持 `0066`，迁移 `0067` 仅在 `knowledgeops_test` 临时 schema 往返验证）。遵循已批准设计 [chat-foundation-design.md](docs/plans/chat-foundation-design.md) 与 1:1 终版预览 [chat-foundation-phase1-preview.html](docs/plans/chat-foundation-phase1-preview.html)（v4，经两轮 AI 设计预审 PASS + 用户终审定稿）完成：① 可逆迁移 `0067_chat_foundation_stream_and_steer.py` 新增 `conversation_event_clocks`（末端叶子锁，严格排在 ORM flush 与外键锁之后防 AB-BA 死锁）、`conversation_events`（有界时间线投影，排除 `evolution_review`）及 `message_deliveries.source_run_id` 可空 + `(target_root_id, request_key)` 部分唯一索引；② 后端落地 `GET /api/conversations/{id}/snapshot`（单一 `REPEATABLE READ` 事务）、`GET /api/conversations/{id}/events`（会话级 SSE + Redis Streams 缺口 PG 自愈）、`POST /api/runs/{id}/steer` & `GET /steer-receipt`（零伪 `Run`、工具边界跳过与严格时间序）、`PATCH/DELETE /api/runs/{id}/queued-message`（原地保序编辑/撤回、同步推进目录修订并回退 `ResearchPermit.latest_run_id` 与清理 `run_input` 引用）、`60ms/32字符` 流式刷盘与 `250ms` 取消探针秒停（独立账本记非故障 `cancelled` 保留预占、半截正文仅留时间线不入 `chat_messages`/下轮上下文/`fork`，支持人工显式 `resume` 按新代次重试）、子运行待审批 `MCPCall` 投影至根会话快照与事件流；③ 前端落地单一 `ThreadStore`（彻底消灭 10 接口 `version++` 核爆刷新与 2 秒轮询，支持 `EventSource.CLOSED` 指数退避重连与静默回执核对）、统一 `TurnView`（实时→历史原地固化保折叠态、Transcript 纯净无工程术语、历史用户消息原地编辑并基于前节点 `fork` 重发）、Codex 风格覆盖式 `DockPromptOverlay`（补问常驻自由输入行 + 审批纯两键）、`QueuedMessagesTray`（编辑回填主输入框保序、竞态保留修改零 409 红框）与右下角唯一单圆钮（`↑`/`■`/`▶`，390px 100% 上下文+研发顶檐单行不溢出）。经 `CMD-11` 三轮独立审查（Round 1 双路拦截 9 P1 + 10 P2，Round 2 后端 PASS + 前端再拦 1 P1，Round 3 前端终审清零，记入 `DEV-141`/`DEV-142` 与 [ADR 0036](docs/decisions/0036-conversation-event-stream-and-steer.md)）达到 **0 P0 / 0 P1 PASS**；固定容器内串行通过全量 Pytest **1630/1637**（7 跳过、0 失败）、全量 Vitest **271/271**（`--maxWorkers=1`）、Playwright 双尺寸 **5/5**（19 张 1440px/390px 截图）、Ruff/ESLint/`tsc`/Vite build 退出 0，测试业务 schema 零泄漏。[Phase 1 终审汇总](artifacts/verification/exec16/cmd11-review.md) · [Round 2 全量验收](artifacts/verification/exec16/round2/summary.md) · [Round 3 收口验收](artifacts/verification/exec16/round3/summary.md)
- **`EXEC-15`（暂停备份）**：原未完成的 `EXEC-15` Round 2 工作区改动已安全备份至本地分支 `backup/exec15-wip`（`cb309d5`，不推远端），待 Phase 3 精准摘取纯研发后端修复至新架构。
- **`EXEC-14` 批次 B3（记忆与进化中心 3 页 1:1 改版 + 长期记忆↔读者画像双槽打通，0 迁移，已封板推送 `05bf9ad`）** 与 **`EXEC-12/13` 批次 B2（`52c6a32`）**、**`EXEC-11` 批次 B（`09178a9`）**、**`EXEC-10` 批次 A2（`3bc992b`）**：均 0 迁移、独立审查 PASS 并已合入 `origin/main`，详见 [progress.md](docs/progress.md)。
- **最新主干与正式库基线（2026-12-05）**：
  - 最新主干 `origin/main`：`05bf9ad`（`EXEC-14`）→ 即将封板推送 **`EXEC-16` 基础对话 Phase 1**（含可逆迁移 `0067`，正式业务库 `knowledgeops` 当前仍为 **`0066`**；待用户授权提交/推送并先 `pg_dump` 备份后再升级正式库至 `0067`）。
  - 下一步顺序：① 封板推送 `EXEC-16` → 备份并升级正式库 `0066 → 0067` → 重启 `scripts/dev.py`（刷新 worker）真机体验；② 启动 **Phase 2（`EXEC-17`，0 迁移）**：`FeatureAdapter` 剥离 `app/runs/` 160 处上层侵入、移除普通对话强制 `interpret_user_intent`、固定顺序 Feature Pack 装配与应用能力自发现、单 Worker 进程 6 线程分级并发（`MAX_ACTIVE_ROOTS=3` / `MAX_ACTIVE_RESEARCH=1`）+ PG `lock_timeout` 与 Progress Watchdog；③ 启动 **Phase 3（`EXEC-18`，0 迁移）**：前端 `ChatShell` + 5 UI 插槽外挂研发（摘取 `backup/exec15-wip` 纯研发修复）与学习对话式重构；④ 恢复主线 Sprint 2 研发试跑 SOP V2 与三份实证报告、Sprint 2B（待恢复通知）、Sprint 3、Sprint 4 封箱。
  - **近期连续封板成果（`03ebe29` → `fd4a5d8` → `7bef6bb` → `66b25f2` → `0e4a862` → `cc52b3e`，均已推送 `origin/main`）**：
    - `cc52b3e`（`EXEC-09` 批次 A，0 迁移）：沉淀 `shared/ui` 统一组件库（`Select` / 四档边框按钮 / `ScrollPanel` / `FeatureGuide` / `UsageGuideDrawer` / `HistoryCleanupDialog` / `StatusPill`），生产源码原生 `<details>` 与 `<select>` 归零；1:1 翻新自进化/深度诊断/浏览器取证/MCP/有效工具/命令执行规则/运行记录；新增复盘单删批清定期维护、运行键集分页批清及检索引擎覆盖率口径对齐；确立 `AGENTS.md` 二.2 前端先预览后实现红线。[EXEC-09 验收](artifacts/verification/exec09/summary.md) · [CMD-07 审查](artifacts/verification/exec09/cmd07-review.md)
    - `EXEC-08`（0 迁移）：提示词前缀稳定化（`prompt_layout_version=1`，固定前缀 + 只追加历史 + 末尾动态块）、继承目录回退可裁剪背景（8/8 有界预览 + `context_background` 哈希复用补读 + 跨 root 权限隔离）、动态尾部精简（运行期撤回过滤 `unavailable_tools`、精简 `publication_choice`、当前活跃轮 `evidence_catalog` 去重与连续分页游标修复、透传可信 `task_origin`）、`7bef6bb` 真实基线布局 0 三重 SHA-256 逐字节兼容与旧 `call_id` 回执复用；同条件 DeepSeek 付费实测（8 请求/6 读取/6 校验码）主 Agent 加权缓存命中率 **`71.37% → 84.82%`**（末步 `76.65% → 89.70%`，全价未命中 token `-54.15%`）；修复 Playwright 活动夹具跨 spec 浮窗/占槽污染及两类过时断言（四份 spec 单 worker 串跑 20/20）。[EXEC-08 验收](artifacts/verification/exec08/summary.md) · [CMD-07 复审与对照](artifacts/verification/exec08/cmd07-patch-review.md)
    - `03ebe29`（`EXEC-06/07`，迁移 `0066`）：思考强度动态映射 `16K/32K/64K` 输出上限（小窗口钳位 `working_window // 4`）、RAG 排除块直读解耦、`0066` 会话置顶/归档/项目批量归档/手动未读/分支、Codex 风格侧栏菜单与自主推进弹窗。[交付与复验报告](artifacts/verification/sprint2-exec06/summary.md)
    - `fd4a5d8`（0 迁移）：升级 `AGENTS.md` 分层独立审查与原始报告/`mtime` 核验规则；对齐 CI 两项旧直读遮蔽断言至 RAG 检索零泄露新合同；将输入框顶部项目归属选择器限定为仅新建会话展示。
    - `7bef6bb`（0 迁移）：修复侧栏未读绿点/待处理橙点永不消退问题（进入活跃会话待 `ApplicationActivity` 首包就绪自动消未读；会话级橙点收窄为真实阻塞含子任务或未读且未被新成功根运行覆盖的失败，完整保留全局 APP-02 契约）；移除侧栏冗余「运行记录」主导航（保留 `/runs` 路由）；「任务详情」改为无箭头轻量胶囊样式并移除思考流底部重复入口。
- **当前指挥会话（2026-12-04～05）**：Antigravity `CMD-11`（`13d95803-8e40-4ff9-beb1-69430b61514f`）承接 Codex `CMD-10`，备份暂停中的 `EXEC-15` 至 `backup/exec15-wip`（`cb309d5`），完成基础对话三阶段总体设计与 Phase 1 v4 1:1 交互预览过审、签发 `EXEC-16` 并完成三轮独立审查 PASS。[发号表](docs/history/session-registry.md) · [EXEC-16 三轮审查](artifacts/verification/exec16/cmd11-review.md)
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
