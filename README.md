# Research Workbench

[![CI (Offline Checks)](https://github.com/qdbwd/research-workbench/actions/workflows/ci.yml/badge.svg)](https://github.com/qdbwd/research-workbench/actions/workflows/ci.yml)
![Python 3.12](https://img.shields.io/badge/Python-3.12-3776AB?logo=python&logoColor=white)
![React 19 + Vite 8](https://img.shields.io/badge/Frontend-React%2019%20%2B%20Tailwind%20v4-225D4D)
![PostgreSQL 17](https://img.shields.io/badge/PostgreSQL-17%20%28pg__search%20%2B%20pgvector%29-336791)
![Sandbox](https://img.shields.io/badge/Experiment%20Sandbox-Landlock%20%2B%20seccomp-1E293B)

**以聊天为主交互、面向技术调研与知识沉淀的 AI 个人研发工作台**——将「可追溯知识库与混合 RAG」「在线深度搜索与多格式资料解析」「类 Git 多分支深度研发工作台」「两阶段防作弊断网计算沙箱」与「生产级容错治理」统一于同一条可扩展的 Agent Harness 之上。

> **高清实景图文演示**：完整端到端实战案例与 8 张 2× Retina 无损实拍图见 **[SHOWCASE.md](SHOWCASE.md)**；完整日常操作手册与单实例生产部署/反代/备份/升级/排障流程见 **[USER_AND_OPS_SOP.md](USER_AND_OPS_SOP.md)**。

![对话主界面、右侧多标签分栏预览与 6 段上下文窗口面板](assets/showcase/01-chat-split-context.png)

---

## 核心能力全景

| 能力域 | 核心特性 | 关键工程保障 |
| :--- | :--- | :--- |
| **基础对话与上下文引擎** | 无边框流式 Markdown、去绿线统一过程流、66+ 工具自然中文动作名、右侧多标签分栏预览、三栏自由拖拽与折叠、6 段上下文占用与缓存命中透明面板 | `Conversation` 级 SSE（Redis Streams + PG 断线自愈）、`Alt+Enter` 直发 Steer 零伪 Run、250ms 秒停并保留半截正文、Feature Pack 按序冻结稳定前缀（DeepSeek 64-token Prompt Cache 实测单轮命中达 **94.5%–99.5%**） |
| **混合 RAG 与可追溯知识库** | Markdown / TXT / PDF（异步 OCR）/ Office（`.docx` / `.pptx` / `.xlsx` MarkItDown 五重安全护栏）导入；`pg_search` BM25 + `pgvector` 语义 RRF + 可选 GPU 重排；逻辑向量知识库、单块启停开关与在线召回测试（Hit Testing）；知识草稿 Diff 审阅、版本回滚、合并/拆分/归档 | **单一正文真相源**：受管工作区存可编辑 Markdown、不可变历史与原件（`O_NOFOLLOW` + 原子写 + `fsync`），PostgreSQL 存版本、哈希、引用与派生索引；L1 资产 / L2 会话 / L3 过程缓存三层物理隔离 |
| **在线与深度搜索（A1）** | 多源并发检索（DDGS / arXiv / OpenAlex / GitHub + 可选 SearXNG / Tavily / Brave）、4 通道高保真 HTML→Markdown 抽取（支持 `Accept: text/markdown` 协商、Shiki/Docusaurus 代码块与安全图片渲染）、在线纯文本 PDF 直读、Playwright 双模式动态取证（容器无头 `launch` + 本机 CDP `attach`） | 程序化搜索计划门控（批准 / 降级轻搜索 / 微调 / 取消）；参考网页默认落 L3（24h TTL 自动清理不污染材料库），支持一键「精选保留」升格 L1 并同步向量化 |
| **深度研发工作台** | 同页 5-Tab 一体化工作台：简报与方法（3 秒实时态势简报、`RESEARCH_RULES.md`/`HANDOFF.md` 双固定文档、4 阶段可编辑提示词）、研究地图（列表树/导图双视图、`ruled_out` 踩坑沉淀）、独立实验、类 Git 分支与提交、研发成果与知识库一键转化 | 分支会话独占模型（历史研发会话只读 409 防护、2 选 1 切分支、分叉继承历史）、全分支 4 维 A/B Split Diff、跨分支 `clone_as_new` 独立节点采纳、单向只读标准目录 `.zip` 导出、验收自动封存里程碑 Commit |
| **两阶段防作弊实验沙箱（A2）** | 独立断网伴生容器 `python-sandbox-v1`（预装 `numpy`/`scipy`/`pandas`/`matplotlib`）；5 要素结构化 `design_plan`、确定性 `1 主指标 + N 硬约束` 榜单（`keep/discard/crash/needs_review`）、相邻代码 Unified Diff、单轮复现与有界自动迭代（独立预算袋 `exp-loop`） | 零 `docker.sock` 暴露、只读根文件系统、非特权 `65534:65534`、物理断网（`internal: true`）；**两阶段独立进程 + Linux 内核 Landlock ABI≥6 & `libseccomp`**：阶段 1（`experiment.py`）仅读公开 `input/`、物理禁读 `judge_input/`（`errno=13`），阶段 2 独立进程（`verifier.py`）只读隐藏真值算分；子树 2 并发 + 祖先前提 `409` 软锁 |
| **记忆、自进化与可扩展工具** | 双槽长期记忆（`user` 用户画像 vs `system` 环境经验严格隔离，配 30 天回收站）、隔离后台复盘（`evolution_review`）与零费用周期整理（Curator）、Skills 完整包导入/启停/回滚、可配置只读子智能体、MCP（stdio / Streamable HTTP）接入、细粒度执行审批与命令白名单规则 | 所有技能、记忆与工具均按运行冻结修订快照；外部 MCP 与本地工具审批按 `protocol` 严格隔离；学习模式支持「交互学习」与「委托整理」双轨且独立维护个人读者画像 |
| **单实例安全与容灾观测** | 可选单实例管理员访问门锁（`scrypt` 恒定时间校验 + `HttpOnly; SameSite=Lax` HMAC-SHA256 Cookie、非本机监听防裸奔拒启）、受信任代理 IP + Redis Lua 三档原子限流、`ModelGateway` 受控可取消退避重试与可选主备自动切换、`/system` 24h/7d 模型稳定性与 P95 观测看板 | 独立账本库 `knowledgeops_accounting` 请求前持久化预占根预算（子任务与重试共享、跨重启不清空、禁止静默提额）；生产默认全量 Docker 命名持久卷，无宿主机源码目录依赖 |

---

## 系统架构分层

```mermaid
flowchart TB
    subgraph Client["前端 SPA · React 19 + TypeScript + Tailwind v4"]
        UI["ChatShell (5 插槽薄壳) · 研发工作台 5-Tab · 知识库/RAG · 记忆进化 · 系统观测"]
        Store["ThreadStore (SSE 实时流) · IndexedDB 草稿 · PreviewPane 多标签分栏"]
    end

    subgraph App["Web 接入与任务编排 · FastAPI + Celery 6 线程 Worker"]
        API["FastAPI HTTP / SSE 边界 · 单实例 Cookie 门锁 · Redis Lua 三档限流"]
        Runs["RunService · Outbox 事务外盒 · 分级并发配额 (3 根 / 1 研发) · ProgressWatchdog"]
        Domains["领域模块：knowledge · research · sources · retrieval · memory · evolution · learning"]
    end

    subgraph Harness["Agent Harness · LangChain create_agent / LangGraph / Deep Agents"]
        Runtime["Feature Pack 固定拼装 (core → knowledge → research → learning) · Prompt Cache 稳定化"]
        Gateway["ModelGateway：统一预算预占 · 可取消退避重试 · 可选主备切换 · 容灾观测"]
        Tools["执行门控与审批 · Skills · MCP 会话池 · Playwright 取证 · 本地工作区"]
    end

    subgraph Sandbox["独立断网伴生计算沙箱 · internal: true (零外网 / 零 docker.sock)"]
        S1["阶段 1 子进程：experiment.py (Landlock 只读 input/ + 可写 work/)"]
        S2["阶段 2 独立裁判：verifier.py (只读 input/ + judge_input/ + work/ → out/metrics.json)"]
        S1 -->|"validate_work 护栏"| S2
    end

    subgraph Infra["持久化与推理基础设施"]
        PG["PostgreSQL 17 (ParadeDB pg_search BM25 + pgvector) · 正式库 (0075) + 独立账本库"]
        Redis["Redis 7.4 · Celery Broker (DB 0) · SSE Streams & 检查点加速层 (DB 1)"]
        FS["受管工作区卷 (FileStore：O_NOFOLLOW + 原子写 + fsync)"]
        TEI["可选 GPU TEI · Embedding + Reranker"]
    end

    UI <-->|"同源 /api + SSE"| API
    Store <--> UI
    API --> Runs
    Runs --> Domains
    Runs --> Runtime
    Runtime --> Gateway
    Runtime --> Tools
    Domains -->|"HTTP + X-Sandbox-Token"| S1
    API --> PG
    Runs --> PG
    Runs <--> Redis
    Domains --> FS
    Domains -.->|"混合检索与重排"| TEI
    Gateway --> PG
```

- 后端目录导航见 [backend/README.md](backend/README.md)，前端目录导航与正向设计准则见 [frontend/README.md](frontend/README.md) 与 [frontend/DESIGN_GUIDELINES.md](frontend/DESIGN_GUIDELINES.md)。

---

## 实证基准与可靠性成绩单

### 1. V4 全栈真机实证（真实 DeepSeek + GPU TEI + 断网 Landlock 沙箱，2026-12-17）

在 6 容器全开环境下，围绕真实前沿课题 **《长周期 Agent 上下文工程：Prompt Cache 经济学与动态压缩策略评测》** 完整跑通混合 RAG、普通基线对照、A1 深度搜索（Manus + Anthropic 一手文献）、Office `.xlsx` 上传、研发工作台 2 层地图与类 Git 分支 Diff、A2 两阶段防作弊断网沙箱实验、验收里程碑与知识库正式发布：

| 实证维度 | 实测数据（独立账本库直查） | 说明 |
| :--- | :--- | :--- |
| **模型调用总计与成功率** | **150 次 · 99.3%** | 149 成功 / **0 失败** / 1 人工秒停取消；0 次被动重试或切备 |
| **首字响应与总耗时** | 首字平均 **928 ms**（P95 **2.07 s**）；总耗时平均 **8.71 s** | `/system` 观测面板与账本 SQL 100% 吻合 |
| **Prefix Cache 真实命中率** | 整趟加权 **71.49%**（`7.08M / 9.90M` tokens） | 普通长轮基线 **94.5%**（末步 **99.5%**）；47 步研发首轮 **79.4%** |
| **整趟 API 估算总费用（`deepseek-flash` 高峰）** | **¥8.97**（空闲时段约 ¥4.48） | 按官方人民币阶梯价（命中 ¥0.04 / 未命中 ¥2.00 / 输出 ¥8.00 / 1M），仅 Prefix Cache 机制单趟节省 **¥13.88**（输入降本 **70.1%**） |
| **GPU TEI 混合 + 重排检索** | **511–570 ms** | 禁用噪声分块与集外对照文档 **100% 零泄露** |
| **A2 两阶段防作弊沙箱实跑** | **`3,525 ms` · 判定 `keep / 最佳`** | 物理隔离隐藏集（40 条长尾轨迹 / 1,783 步，沿用专题 DeepSeek-Chat 美元公开计费模型仿真）：**`\$0.1333`**（较故障基线 `\$1.87` 降本 **92.9%**）、命中率 **`88.76%`**、**`0` 爆窗**、关键证据留存 **`98.44%`**，自动产出 300-DPI 2×2 科研图表 |
| **前端与后台稳定性** | **0 Console 报错 / 0 HTTP ≥ 400** | 自动触发并完成 10 条 `evolution_review` 后台复盘记录 |

### 2. 五类离线零付费故障注入演练（5/5 用例 · 27/27 断言全绿）

可随时在隔离测试库重复运行 `pytest tests/test_sprint2_fault_injection.py`：

| 故障场景 | 注入手段 | 验证核心不变量与实测指标 |
| :--- | :--- | :--- |
| **F1 · 进程强杀与卡死释放** | 独立子进程实落 15 条 PG 检查点后 `SIGKILL(-9)`；6 线程满载注入停滞流与过时 `generation`/`worker_id` Watchdog | 重启落 `interrupted` 绝不静默重跑，人工 `resume` 续跑事件 `17/17` 连续；Watchdog 在 `1.48 s` 释放卡死槽位并立即放行排队会话，运行态 `gen=2` 双路防误杀 |
| **F2 · 重复投递与写入口幂等** | 外盒 `Barrier(2)` 并发重复投递与过时代次；`/messages`、`/steer`、`/research-task` 同键重放与改载冲突 | 严格 `ModelStep = 1`；3 个核心写入口同键重放幂等、同键改载荷 `3/3` 返回 `409` |
| **F3 · SSE 断线 + Redis 清流自愈** | 真实 FastAPI TCP SSE 断线期间写入并 `DEL` Redis Stream key，携 `Last-Event-ID` 重连 | 由 PG `conversation_events` 无缝补齐断线缺口并衔接实时流（`12/12` 连续，**0 丢 / 0 乱 / 0 重**） |
| **F4 · 命令失联 `unknown` 与删会话护栏** | 真实本地命令执行产生磁盘副作用后注入回执超时；尝试自动重发、`resume` 与删除会话 | 落 `execution_unknown` 并硬阻断 `resume(409)` 与删会话 `409`；人工 `resolve(skip)` 确认无重复执行（`exec_count = 1`）后方可删除 |
| **F5 · 根预算熔断与 250ms 秒停** | 小额根预算 `root_limit=2` 跨子任务耗尽后尝试静默提额与重启；流式输出中触发 `POST /cancel` | 跨子任务与跨重启稳定熔断；`253 ms` 关闭上游流、`318 ms` 落盘非故障 `cancelled` 并完整保留真实用量 |

### 3. 自动化测试与零付费 GitHub CI

仓库已启用 6 分片离线零付费 CI（[.github/workflows/ci.yml](.github/workflows/ci.yml)），推送与 PR 自动校验：
- **后端**：`ruff check` 0 违规 + 6 分片离线 Pytest（覆盖迁移往返、Prompt Cache 历史基线字节校验、双端架构边界 AST 守卫、故障注入与安全对抗）；
- **前端**：TypeScript `tsc --noEmit` + ESLint + **477 项** Vitest 单测/组件测试 + Vite 生产构建 + 零 Mock Playwright 浏览器端到端回归（`npm audit` **0 漏洞**）。

---

## 快速启动（Docker 部署）

> 仅支持 Docker（Docker Desktop Linux 容器模式或 Docker Engine + Compose `>= 2.24.4`），宿主机无需安装 Python、Node.js 或 PostgreSQL。

### 1. 首次准备 `.env`

```powershell
# Windows PowerShell（Linux/macOS 使用 cp .env.example .env）
if (-not (Test-Path -LiteralPath '.env')) {
    Copy-Item -LiteralPath '.env.example' -Destination '.env'
}
```

编辑 `.env`（密钥仅存本机，严禁提交 Git；完整参数注释见 [.env.example](.env.example)）：

| 必填 / 核心配置 | 说明 |
| :--- | :--- |
| `POSTGRES_PASSWORD` | 首次初始化 PostgreSQL 必设密码 |
| `MODEL_CALLS_ENABLED` | 离线体验设为 `false`；真实调用模型设为 `true` |
| `OPENAI_BASE_URL` / `OPENAI_API_KEY` | 模型接口地址与密钥（默认容量档案适配 DeepSeek 兼容接口） |
| `AGENT_MODEL` | 默认 `deepseek-flash`（更换渠道须同步核对 `config/model-capacity.json`） |
| `SANDBOX_ENABLED` / `SANDBOX_TOKEN` | 启用 A2 断网实验沙箱时设 `true` 并填写 32 字节随机令牌（需 Linux 内核 `>= 6.12` 支持 Landlock ABI≥6） |
| `AUTH_ENABLED` / `AUTH_ADMIN_PASSWORD` / `AUTH_SESSION_SECRET` | **公网或非本机部署必开**：开启单实例管理员门锁（非本机 `API_ALLOWED_HOSTS` 且未开锁启动会自动拒绝防裸奔） |
| `MODEL_FALLBACK_ENABLED` / `MODEL_FALLBACK_*` | 可选：配置 1 组备用模型渠道，主渠道连续 429/5xx 时自动切备并在 `/system` 观测 |

### 2. 单实例生产部署（命名持久卷，无源码目录依赖）

```powershell
# 启动 api、worker、web(Nginx)、sandbox、postgres、redis；init 自动完成迁移与默认技能初始化
./scripts/start.ps1 -Mode production
# 或直接使用 Compose：
docker compose up -d --build
```

就绪后访问 **`http://127.0.0.1:8787`**（生产默认绑定 `127.0.0.1`，外置 HTTPS 反代部署时可通过 `KNOWLEDGEOPS_BIND_HOST` 与 `TRUSTED_PROXY_IPS` 透传 `X-Forwarded-Proto`）。业务工作区、技能与 MCP 均存于独立 Docker 命名卷（`agent-workspace`、`agent-skills`、`agent-mcp`）。

### 3. 开发与离线回归模式

```powershell
# 1) 首次准备开发容器、Linux 命名卷依赖 (.venv / node_modules) 与数据库迁移
./scripts/start.ps1 -Mode development

# 2) 在 dev 容器内一键拉起 API + 6 线程 Celery Worker + Vite 前端（热重载）
docker exec -it knowledgeops-agent-dev-1 /workspace/.venv/bin/python scripts/dev.py
```

常用离线零付费验证命令（在既有 `dev` 容器内串行执行，严禁触碰正式库）：

```powershell
# 后端 lint 与定向离线回归
docker exec knowledgeops-agent-dev-1 /workspace/.venv/bin/ruff check backend/src tests
docker exec -e MODEL_CALLS_ENABLED=false -e BROWSER_ENABLED=false -e BROWSER_LOCAL_ATTACH_ENABLED=false -e WEB_SEARCH_EXTERNAL_ENABLED=false knowledgeops-agent-dev-1 /workspace/.venv/bin/python scripts/dev.py --run /workspace/.venv/bin/pytest tests/test_sprint2_fault_injection.py -q

# 前端类型检查、Lint、全量串行 Vitest 与生产构建
docker exec -w /workspace/frontend knowledgeops-agent-dev-1 sh -c "npm run typecheck && npm run lint && npx vitest run --maxWorkers=1 && npm run build"
```

> **提示**：开发模式下 `worker` 不自动热重启，修改后端代码或 `.env` 后请 `Ctrl+C` 重跑 `scripts/dev.py`。如需开启本地 GPU 混合向量检索与重排，请额外启动对应的 TEI Embedding / Reranker 容器并在 `/retrieval` 启用档案。

---

## 仓库结构

```text
.
├── backend/src/knowledgeops_agent/   FastAPI 接入、Agent Harness 与 7 大业务领域包
├── frontend/                         React 19 + TypeScript + Tailwind v4 SPA 与 Playwright E2E
├── sandbox/                          独立断网两阶段物理隔离计算沙箱 (Landlock + seccomp)
├── migrations/                       Alembic 可逆数据库迁移（当前正式版本 0075）
├── tests/                            后端集成测试、Prompt Cache 基线、AST 守卫与故障注入套件
├── config/                           模型容量/推理档位、领域策略与默认搜索配置
├── skill-seeds/                      内置初始技能包模板（Deep Research、论文审读、分析等）
├── scripts/                          dev.py、bootstrap.sh、数据库初始化与维护脚本
├── infra/                            后端/沙箱 Dockerfile 与数据库初始化脚本
├── assets/showcase/                  2× Retina 实机展示高清截图
├── compose.yaml / compose.dev.yaml   单实例生产部署与开发覆盖编排
├── SHOWCASE.md                       端到端真机实战画廊与实测指标解读
├── USER_AND_OPS_SOP.md               终端用户使用指南与单实例生产运维 SOP
└── AGENTS.md / PROJECT_CONTEXT.md    工程协作规则与当前版本接续基线
```

---

## v2 演进路线图

v1 已完整交付个人/单实例全栈研发工作台（`0075`）。以下高体量能力明确规划在 **v2** 专项演进：

1. **计算资产仓（Compute Asset Vault）+ 审批式自主下载 + 声明式多镜像 GPU 执行器**：将面向人类阅读/RAG 的 L1 材料库与面向容器计算的二进制数据集/模型权重卷物理分离；智能体仅通过白名单 `runtime_profile`（如 `cpu-lite` / `pytorch-gpu` / `vllm-gpu` / `sglang-gpu`）声明环境，由独立白名单 Provisioner（或云端 Serverless MicroVM 如 Modal/E2B）按需拉起一次性容器、只读挂载大卷、跑完即毁，同时延续阶段 2 独立断网裁判防作弊机制。
2. **对外暴露 MCP Server**：让宿主机上的专业编程智能体（Claude Code / Codex / Antigravity / Cursor）挂载本工作台作为私有「知识大脑 + 深度调研与量化实验后端」。
3. **多账号注册与全库 `owner_id` 租户隔离、对象存储（OSS/MinIO）及暗色主题**。
