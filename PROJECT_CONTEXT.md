# Research Workbench 项目上下文

更新：2026-11-28。开发对象：本 Git 仓库。历史批次交付流水已无损归档至 [历史上下文归档](docs/history/project-context-archive-20261124.md)，本文只维护当前接续状态与核心基线。

## 一、当前接续状态

- **最新迁移、Git 与工作树基线（2026-11-28）**：
  - 数据库迁移与正式业务库 `knowledgeops` 保持在 `0065`。
  - `origin/main` 已推送至 **`583f219`**（含冲刺包 1 `3eb1fd7`、冲刺包 2 阶段 1 `09fef9c` 及联调前热修批次 1&2 + 两轮独立代码审查修补，共 33 文件、0 DB 迁移）。
  - **本批合并交付（43 文件：38 修改 + 2 新增 + 3 删除，0 DB 迁移）**：
    - 试用热修（14 文件）：① `compose.embedding.yaml` 修复 TEI `--max-concurrent-requests`（32/64）根治长文档 429；② `retrieval/vector.py` + `RetrievalPage` 对齐 `index_queue` 与 `library_only=True` 口径并拆出 `ephemeral_failed`；③ `app/runs/details.py` + `TaskActivity.tsx` 在任务详情页内联呈现 `captured_sources`（直达阅读 + 一键保存到材料库）、`screenshots`（PNG 预览）与 `?conversation_id=` 入口；④ `app/routes/runs.py` + `details.py` + `TaskActivity.tsx` + `RunsPage.tsx` 实现单步工具手风琴按需展开（`GET /api/runs/{id}/tools/{call_id}`）与页内 `概览与产出 / 深度诊断` 切换；⑤ `EvidenceLink.tsx` + `components.tsx` 实现引用悬停 200ms 防抖预览浮卡（200 条缓存，零首屏请求）。
    - 前端统一交互与白底改造：⑥ 全站统一切换为配色方案 A（纯白主画布 `#ffffff` + 浅中性灰侧栏 `#f6f7f8` + 中性灰边框 `#e5e7eb` + 深墨绿 `#225d4d` 主色）；⑦ 新增 `GET /api/runs/{id}/process` 与 `RunProcessTrace.tsx`，在已完成助手消息上方提供编程智能体风格的嵌套折叠思考/工具时间线（默认收起、首屏零请求、展开后按 `sequence` 交替展示可折叠思考段落与内层可再折叠工具组，支持单步入参输出展开）；⑧ 将原割裂的记忆复盘与技能进化弹窗统一为「记忆与进化」三标签中心（`记忆清单` 默认落地 / `复盘中心` 支持全部·长期记忆·技能补丁筛选 / `周期整理` 平级集成 `CuratorPanel`），技能页改轻入口跳 `/memories?tab=review&kind=skill` 并下线旧二层弹窗及前端「方法改进提案」组件与测试；⑨ `RunPage` 移除右上角重复 `诊断` 按钮、去重 `后台复盘` 徽章，并在 `/summary` 内联展示 `evolution_review` 复盘结果与 Diff/回滚控制。
    - 真机试用即时精修（6 项）：⑩ `sources/service.py` + `EvidenceLink.tsx` 引用浮卡对本地材料/知识展示工作区路径、网页来源保留原始链接；⑪ `harness/runtime/control.py` 挂载知识集按 `knowledge_only` 分流提示词（默认允许联网检索补充并区分本地/网页证据）；⑫ `harness/browser/transport.py` + `capture.py` + `sources/web.py` 将浏览器抓取升级为可见 DOM HTML → `trafilatura` 结构化 Markdown，并新增 `normalize_trafilatura_markdown()` 修复 `trafilatura` 行尾粘连 ```` ``` ```` 围栏翻转与截断闭合问题；⑬ `AssetDeletion.tsx` 隐藏已完成删除历史，仅保留进行中/失败项的删除重试入口；⑭ `ContextUsage.tsx` 重构为底栏环形+百分比直显、多段彩条与紧凑分项表；⑮ `ChatPage.tsx` 重构用户消息为右对齐自适应圆角气泡并附外置时间戳与一键复制按钮。
    - 全量串行离线验收全绿：后端 Ruff 0 告警、回归与浏览器抓取 Pytest 全绿；前端 `tsc --noEmit`、`eslint`、全量单 worker Vitest、`vite build` 全绿。
- **阶段收口已完成项**：
  - 通用辅助模型工具 `call_model` 与 `auxiliary` 工具组已彻底下线（迁移 `0057`，见 [决策 0032](docs/decisions/0032-retire-auxiliary-call-model.md)），应用内部单次调用及历史兼容保留。
  - 工程治理与 CI（2026-11-24）：新增 [数据库总览与核心状态机](docs/database-and-state-machines.md)（7 大表群、5 条 DB 红线、五轨状态机）；[AGENTS.md](AGENTS.md) 将 OpenAI Codex 列入长期参考对象；已新增离线零付费 GitHub CI（[.github/workflows/ci.yml](.github/workflows/ci.yml)），CD 镜像发布暂缓。
- **研发助手主线进展**：
  - 按 [团队研发功能 PRD V0.4](docs/product/团队研发功能PRD.md)、[研发工作台技术设计 V0.6](docs/technical/研发工作台技术设计.md) 与 [产品设计进度](docs/product-design-progress.md) 沿 `main` 推进（先个人研发工作台，再两账号协作试用）。
  - **主线 A（Hermes 完整在线自进化体系，`0062`–`0063`，✅ 已推 `origin/main`）**：双槽记忆、隔离后台复盘、会话级 Prompt Cache 冻结快照、安全扫描与 `Pin/Lock`、Skill 不可变快照回滚 + 持久遥测 + Curator 整理、Learning Journey 时间线。2026-11-28 实测 Stage 0（14 步工具）后已自动触发 `skill_review` 并成功给 `deep-research/SKILL.md` 应用修订 2 补丁。[0062 复核](artifacts/verification/hermes-evolution-0062-review/summary.md) · [0063 验收](artifacts/verification/hermes-evolution-0063/summary.md)
  - **主线 B（Playwright MCP 动态浏览器取证，`0064`，✅ 已推 `origin/main`）**：容器无头 `launch` + Windows 本机可见浏览器 `attach`（CDP）、7 个只读工具、不可变网页快照与 PNG 截图归档。[0064 交付](artifacts/verification/playwright-mcp-0064/summary.md) · [0064 复核](artifacts/verification/playwright-mcp-0064-review/summary.md)
  - **冲刺包 1（RAG 向量知识库自动化与管理 UI，`0065`，✅ 已推 `origin/main` 且正式库升级至 `0065`）**：入库自动 Celery 异步向量化（`rag_index_jobs` 事务外盒）、逻辑知识集、只读 Chunk 预览与单块启停开关、在线 Hit Testing、聊天底栏挂载知识集。[0065 交付](artifacts/verification/rag-workbench-0065/summary.md) · [0065 复核](artifacts/verification/rag-workbench-0065-review/summary.md)
  - **冲刺包 2 · 阶段 1 + 联调热修（0 迁移，✅ 已推 `583f219`）**：聊天无边框流式 Markdown + 可折叠思考/工具步骤、任务详情与诊断页重构、路线 A2 会话删除与无主临时材料/草稿回收、控制锁顺序统一防 AB-BA 死锁、联调热修 1&2（含两轮独立代码审查修补）。[阶段 1 验收](artifacts/verification/chat-runs-ux/summary.md)
  - **冲刺包 2 · 阶段 2（进行中 ~65%）**：
    - 正式库 `knowledgeops` 已备好干净的 6 份支付网关压测/配置/复盘/RFC 专题材料包（知识集 `[联调] 支付网关高可用专题` `80aa6e96`，6 篇 14/14 分块全部向量就绪；集合外对照文档 `746d6346` 前端灰度规范），并产出完整人工试用手册 [research-workbench-trial-sop.md](artifacts/verification/sprint2-e2e/research-workbench-trial-sop.md)（含 F1–F10 事实清单与 Stage 0–6）。
    - 用户已完成 Stage 0 实测（`712ac409`，14 步工具、0 泄露、自动触发技能复盘），随后完成 5 项试用热修、全站白底与前端交互统一改造以及 6 项真机试用精修（含浏览器可见 DOM Markdown 提取与围栏翻转修复），均已通过离线串行验收并实机确认恢复，准备进入 Stages 1–6 全链路试用与 3 份收口报告。
    - 中长期架构演进池已沉淀至 [research-and-concurrency-backlog.md](docs/plans/research-and-concurrency-backlog.md)（其中分层并发配额与舱壁隔离合入 Sprint 3；子树实验锁与通用 `python-sandbox-v1` 留待封箱后 v2）。
- **下一步接续重点（按 [roadmap-2026-11.md](docs/plans/roadmap-2026-11.md) 优先级）**：
  1. **本地提交当前 43 个已验证文件**（待用户确认推送时机再执行 `git push`），随后继续人工试用 SOP。
  2. **完成用户人工试用 SOP（Stages 1–6）与 Sprint 2 阶段 2 三大交付物**：
     - 主交付：研发工作台全链路实证报告 + 同 6 份资料下普通单轮聊天 vs 6 阶段研发工作台 F1–F10 客观对照 + 真实账本耗时/成本 + 截图与演示 SOP（`artifacts/verification/sprint2-e2e/`）。
     - 核心后端交付：5 类离线零付费故障注入可靠性报告（停 TEI，在 `knowledgeops_test` + Redis DB 15：杀 worker 不自动续跑、重复投递幂等、SSE `Last-Event-ID` 断线续传、工具超时/未知回执防重发、预算熔断，`artifacts/verification/sprint2-fault-injection/`）。
     - 轻量辅助交付：25–30 题零付费纯检索 RAG 消融表（`BM25` vs `pgvector` vs `Hybrid RRF` vs `+ bge-reranker-v2-m3`，6 篇核心 + 10–12 篇同域干扰项，仅看 Hit@1/Recall@3/5/MRR@5/延迟/禁用块零泄露 + 2–3 个真实 Bad Case，不花钱跑 LLM Judge，`artifacts/verification/sprint2-rag-ablation/`）。
     - 收尾清理临时 `[联调]` 演示数据（保留用户原 3 个 LangGraph 会话与资产）。
  3. **Sprint 3**：最小 JWT 鉴权 + `owner_id` IDOR 隔离 + Redis 限流 + 分层并发配额（`MAX_ACTIVE_ROOTS=3`、`MAX_ACTIVE_RESEARCH=1`、Celery 6 线程）+ `ModelGateway` 429/5xx 重试与 Fallback + Dependabot 清理。
  4. **Sprint 4**：重写 `README.md` + 图文 `SHOWCASE.md` + 简历数字对齐后封箱。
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
