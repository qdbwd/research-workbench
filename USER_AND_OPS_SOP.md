# Research Workbench 用户使用指南与单实例生产运维 SOP（v1 终版 · `0075`）

- **适用版本**：Research Workbench v1（`3aa2942`，数据库结构版本 **`0075`**）
- **文档定位**：面向两类读者——**第一篇**面向终端使用者（研究者、工程师、知识管理者），介绍全站日常操作与最佳实践；**第二篇**面向部署与运维人员，提供 Docker 单实例生产部署、安全门锁、备份恢复、升级迁移与故障排查标准操作流程（SOP）。

---

# 第一篇：用户使用指南

## 1. 工作区总览与界面导航

打开系统首页（默认 `http://127.0.0.1:8787`），界面采用「左侧可折叠导航栏 + 中央主工作区 + 右侧常驻资料分栏」三栏工作台布局：

| 导航入口 | 路径 | 核心用途 |
| :--- | :--- | :--- |
| **+ 新对话** | `/` | 快速发起通用问答、资料分析、深度搜索或研发任务 |
| **研发工作台** | `/research` | 管理长期深度调研课题，进入 5-Tab 完整工作台（简报/地图/实验/分支/成果） |
| **知识库** | `/knowledge` | 浏览、编辑、版本对比、归档已发布知识文章；切「草稿与审阅」审阅 Agent 变更提案 |
| **材料与来源** | `/sources` | 上传本地文件（Markdown/TXT/PDF/Word/PPT/Excel）、抓取公开网页与管理工作区交付物 |
| **记忆与进化** | `/memories` | 管理双槽长期记忆（含 30 天回收站）、查看后台自动复盘中心与周期整理 |
| **学习与整理** | `/learning` | 创建交互式或委托式系统学习任务，维护个人「学习风格与偏好」（读者画像） |
| **智能体设置** | `/tools` | 统一管理内置工具、技能包（Skills）、MCP 连接、只读子智能体与检索/搜索引擎 |
| **系统与维护** | `/system` | 监控系统就绪度、基础依赖、Worker 队列、访问保护状态与 24h/7d 模型稳定性 |

### 高频界面交互技巧
- **三栏自由拖拽调宽与折叠**：桌面端可拖动左/右侧分隔柄无硬上限自由调宽（仅保留最小可读下限：左 `200px` / 中 `380px` / 右 `320px`）；点击左上角折叠图标可隐藏左侧栏并在任意页面一键展开；布局偏好自动持久化至浏览器本地。
- **右侧多标签资料分栏**：在聊天、知识库、研究地图、研发成果或实验产物中，普通左键点击材料、文章、网页快照或 PNG 图表链接会在右侧分栏无缝打开（支持多标签并排预览、收起后顶部恢复条一键重开）；按住 `Ctrl`/`Cmd` 或中键点击则在新标签整页打开。

---

## 2. 基础对话、上下文管理与运行控制

### 2.1 多能力正交挂载（互不静默覆盖）
输入框底部支持按需自由组合能力胶囊，发送后跨轮保持（除单轮「深度搜索」外）：
- **`向量知识库`**：选择一个或多个专题知识库，使对话精准聚焦目标材料；
- **`+` 菜单**：可开启 **研发模式**、**深度搜索（单轮生效）**、**知识与学习**、**网页取证（无头浏览器）**、**导入材料** 或调整本次任务高级设置；
- **`请求批准`**：设置执行权限（默认「请求批准」——只读工具直接放行，Shell/文件写/外部 MCP 需确认；也可选「替我审批」由独立无工具模型预审，关键写操作与固定禁止始终人工兜底）；
- **思考强度与模型选择**：按任务复杂度切换推理档位，并随会话保存默认值。

### 2.2 运行中干预：插话（Steer）、排队与 250ms 秒停
- **排队消息**：当前任务运行时继续发送普通消息会进入有序队列，可随时编辑或取消排队；
- **直发插话（Steer）**：在输入框输入补充约束并按 **`Alt+Enter`**（或点击队列条上的「引导当前任务」），直接在安全点注入当前运行、不产生伪任务；
- **250ms 秒停（`■`）**：点击右下角停止按钮在约 250ms 内中断上游模型流，**已生成的可见半截正文自动保留入对话历史**，随后直接回复「继续」即可无缝续写；
- **透明上下文面板**：点击输入框右下角圆形百分比图标，可展开查看 **6 段真实占用**（工作对话 / 工具定义 / 系统规则 / 必需背景 / 可补读背景 / 协议基础量）、**缓存复用比例** 及手动「立即压缩上下文」入口。

---

## 3. 材料库、混合 RAG 与向量知识库

### 3.1 导入多格式资料（`/sources`）
- **支持格式**：Markdown (`.md`)、纯文本 (`.txt`)、PDF (`.pdf`，后台异步文本抽取 + OCR)、Word (`.docx`)、PowerPoint (`.pptx`)、Excel (`.xlsx`，上限 10 MiB，内置防 Zip Bomb / XXE / OOM 五重安全护栏）；
- **L1 持久化保护**：普通上传或显式保留的材料均属于 **L1 持久资产**，删除临时对话**绝不会**误删你的材料或未发布草稿。

### 3.2 向量知识库、单块启停与召回测试（`/retrieval`）
1. **建组与挂载**：在「向量知识库与文档索引」新建专题集合并勾选关联文章或材料，系统自动通过 Celery 外盒异步向量化；
2. **精准排除噪声块**：点击任意资料的「查看分块与向量」，可对目录、行政附录等无关分块关闭开关（`enabled=False`），混合检索与重排将 **100% 屏蔽**禁用分块；
3. **在线召回测试（Hit Testing）**：切至「召回测试」页签，选择 `纯 BM25` / `纯向量` / `混合 RRF` / `混合 + 重排`，指定集合范围输入查询，即可直观核验每条命中的词法分、余弦相似度、RRF 分、重排分及各阶段毫秒耗时。

---

## 4. A1 在线搜索与深度搜索

### 4.1 发起深度搜索与计划门控
1. 在新对话左下角 `+` 菜单开启 **「深度搜索（单轮生效）」**，可选来源偏好（全部 / 技术文档 / 学术论文 / 开源代码）；
2. 发送问题后，Agent 会先分析本地缺口并停在 **「搜索计划门控卡片」**（卡片内直接列出编号检索维度与说明）：
   - **确认并开始搜索**：启动多源并发搜索（DDGS / arXiv / OpenAlex / GitHub 及可选扩展源）与 4 通道高保真网页抽取；
   - **改为普通轻搜索**：放弃深搜计划，快速轻检索作答；
   - **自定义微调**：输入修正要求后直接按新范围开搜；
   - **取消深搜**：立即取消本轮。

### 4.2 L3 临时快照与「精选保留」
- 深度搜索抓取的大量网页默认存入 **L3 临时网页快照**（24 小时后自动清理，零污染 L1 材料库）；
- 回答结束后展开底部「本次产出与变更」，点击 **「精选保留到材料库…」**，勾选权威一级来源（可选同步加入指定向量知识库），即可一键升格为永久 L1 资料并触发向量化。
- 搜索参数与黑/白名单域名可在 `/retrieval?tab=web-search` 随时配置。

---

## 5. 深度研发工作台（5-Tab 全流程）

### 5.1 开启与日常推进
1. 在新对话底栏挂载专题向量知识库，点 `+` 开启 **「研发模式」**，输入调研目标与约束发送——系统同事务创建研发任务并立即进入第 1 轮调研；
2. 点击顶栏「进入完整工作台 ↗」进入 5-Tab 全景视图：
   - **Tab 1 · 简报与方法**：3 秒态势简报（目标/焦点/结论/缺口/踩坑）、**`RESEARCH_RULES.md`（课题守则）与 `HANDOFF.md`（跨会话交接备忘）**双固定文档、4 阶段可编辑研究提示词（支持恢复默认与同步全局默认）及固定锚定资料轻分类；
   - **Tab 2 · 研究地图**：列表树 / 导图双视图管理多层研究议题，每个节点支持快捷状态切换、**「已排除方向 / 踩坑记录」（`ruled_out`）**沉淀与「在对话中发起实验」快捷入口；
   - **Tab 3 · 独立实验**：见第 6 节；
   - **Tab 4 · 分支与提交**：类 Git 版本控制——手动提交（Commit）4 维不可变快照、**创建分支**（可选「分叉并继承当前会话历史」或「新开干净会话」）、**2 选 1 切换工作分支**（绝不抢占原会话，历史研发会话保留只读归属）、**全分支 4 维 A/B Split Diff**、跨分支采纳（支持原地替换或 **`clone_as_new` 保留为独立新节点**）与一键 **导出标准只读 `.zip`**；
   - **Tab 5 · 研发成果**：审阅 Agent 提交的正式交付物（`待验收` 写锁保护），支持 **要求修订**、**✓ 通过验收**（自动封存里程碑 Commit）、**一键转为知识库草稿**（Diff 审阅发布后直达正式知识文章）以及 **基于本次验收开启新一轮研发**。
3. **结案与重开**：验收完成后可点击「标记为已完成」归档任务；后续需要补充研究时可随时「重新打开任务」恢复活跃态。

---

## 6. A2 两阶段防作弊断网沙箱实验

针对需要数据验证、算法评测或量化仿真的研究节点，可在 Tab 2 节点点击 **「在对话中发起实验」**：

1. **起草实验系列（`draft`）**：Agent 提出 5 要素实验设计框架（`design_plan`：可证伪假设、基线对照、单变量控制、数据有效性、裁判检查）、只读输入清单与独立裁判脚本 `verifier.py`；
   - **防作弊输入分级**：可将公开开发集设为 **`公开输入（shared）`**（挂入 `/input/`），将留出测试集/真值设为 **`仅裁判可见（verifier_only）`**（挂入 `/judge_input/`，阶段 1 候选代码受 Linux 内核 Landlock 物理拦截绝对不可读）。
2. **人工锁定评测裁判**：进入 Tab 3 核对设计框架、输入分级与 `verifier.py` 源码后，点击 **「锁定评测裁判」**（一经锁定不可篡改评分标准，杜绝 AI 自己画靶子射箭）。
3. **单轮批准或有界自动迭代**：
   - 锁定后 Agent 提出候选脚本 `experiment.py`，用户逐轮审阅批准在断网 `python-sandbox-v1` 容器内执行；
   - 也可点击 **「开启有界自动迭代」**（签发独立预算袋 `exp-loop`，默认上限 ≤ 5 有效轮、单轮硬超时、连续无提升自动早停），查看每轮 **指标榜单（`keep/discard/crash`）**、**相邻轮代码 Unified Diff**、**300-DPI PNG 图表分栏预览** 与一键 **复现（Reproduce）**；
   - 实验运行期间，目标节点及祖先前提节点自动受 `409` 软写锁保护，而研究地图上其他无关兄弟子树支持并发推进（最多 2 槽）。

---

## 7. 记忆自进化、学习与整理及扩展生态

- **记忆与进化（`/memories`）**：
  - **双槽严格隔离**：`用户画像（user）` 驱动对话偏好与读者画像；`环境与系统知识（system）` 仅作 Agent 工作经验，绝不注入读者画像；删除记忆先入 **30 天回收站**，可随时恢复或物理清除；
  - **复盘中心与周期整理**：后台在空闲槽位自动触发低优先级 `evolution_review` 复盘记忆与技能补丁（支持按项回滚）；「周期整理」支持零费用本地扫描（Curator）。
- **学习与整理（`/learning`）**：支持「交互学习」（随问随答不擅自刷课）与「委托整理」（起草 → 读者替身找障碍 → 独立审读 → 受控发布），并在「学习风格与偏好」独立维护可版本回滚的个人读者画像。
- **技能包 / 子智能体 / MCP（`/tools`）**：
  - **技能包（`/skills`）**：支持上传单文件 `SKILL.md`、文件夹或 ZIP，预览后默认停用导入，按需启停、更新、回滚与导出；
  - **子智能体（`/subagents`）**：自定义只读委派角色，按「工具组 / 工具 / 技能」三卡精确授权，共享根任务预算；
  - **MCP 连接（`/mcp`）**：支持导入 `mcpServers` JSON（stdio / Streamable HTTP），先准备依赖与测试发现，再按工具粒度设审批许可；审批卡中外部 MCP 工具与本地内置工具严格隔离展示，防止重名混淆。

---

# 第二篇：单实例生产部署与运维 SOP

## 1. 硬件与系统前置条件

| 组件 | 最低要求 | 推荐配置 |
| :--- | :--- | :--- |
| **操作系统与内核** | Linux（或 Windows WSL2 Docker Desktop） | **Linux 内核 `>= 6.12`**（启用 A2 断网沙箱 Landlock ABI≥6 必需） |
| **容器运行时** | Docker Engine + Compose `>= 2.24.4` | Docker Desktop / Docker Engine 最新稳定版 |
| **内存与磁盘** | 8 GB RAM / 20 GB 可用盘 | 16 GB RAM / 50 GB SSD（含 PG 数据与受管工作区卷） |
| **GPU（可选）** | 无需 GPU（纯 BM25 检索 + CPU 沙箱即可满血运行） | 6–8 GB VRAM（用于本地运行 TEI 嵌入与重排容器开启混合 RAG） |

---

## 2. 生产 `.env` 安全配置核对清单

复制 `.env.example` 为 `.env`（`chmod 600 .env`，严禁提交 Git），按以下红线核对 4 组关键参数：

### 2.1 数据库与模型网关（必填）
```ini
POSTGRES_PASSWORD=<强随机密码，初始化后勿随意改动>
MODEL_CALLS_ENABLED=true
OPENAI_BASE_URL=https://api.deepseek.com
OPENAI_API_KEY=<你的 API Key>
AGENT_MODEL=deepseek-flash

# 可选：主备自动容灾（主渠道连续 429/5xx 自动切换）
MODEL_MAX_RETRIES=2
MODEL_FALLBACK_ENABLED=false
MODEL_FALLBACK_BASE_URL=
MODEL_FALLBACK_API_KEY=
MODEL_FALLBACK_MODEL=
```

### 2.2 单实例访问保护与三档限流（公网/局域网部署必开！）
> **防裸奔硬守卫**：当 `API_ALLOWED_HOSTS` 包含非本机地址（非 `localhost`/`127.0.0.1`/`::1`）且 `AUTH_ENABLED=false` 时，后端会**直接拒绝启动**。

```ini
AUTH_ENABLED=true
AUTH_ADMIN_USERNAME=admin
# 二选一：推荐用 scrypt 预哈希（AUTH_ADMIN_PASSWORD_HASH），或设置 12 位以上强口令（AUTH_ADMIN_PASSWORD）
AUTH_ADMIN_PASSWORD=<12位以上高强度口令>
# 32 字节以上随机密钥：python -c "import secrets; print(secrets.token_hex(32))"
AUTH_SESSION_SECRET=<64位十六进制随机串>
AUTH_COOKIE_SECURE=auto
RATE_LIMIT_ENABLED=true
RATE_LIMIT_LOGIN_PER_MINUTE=10
RATE_LIMIT_WRITE_PER_MINUTE=30
TRUSTED_PROXY_IPS=127.0.0.1,::1,172.16.0.0/12,10.0.0.0/8,192.168.0.0/16
```

### 2.3 A2 断网实验沙箱（推荐开启）
```ini
SANDBOX_ENABLED=true
# 32 字节随机令牌，切勿留空（留空时 sandbox 容器自动静默不监听端口）
SANDBOX_TOKEN=<64位十六进制随机串>
SANDBOX_MAX_CONCURRENCY=2
SANDBOX_DEFAULT_TIMEOUT_SECONDS=30
```

**多环境实验侧车（可选）**

在 `.env` 中设置 `SANDBOX_PROVISIONER_ENABLED=true`，并为 `SANDBOX_PROVISIONER_TOKEN` 单独生成随机令牌。宿主机已配置 NVIDIA Container Toolkit 时，叠加 GPU 配置启动侧车，让它通过 `nvidia-smi` 只读探测一张显卡。

```bash
docker compose -f compose.yaml -f compose.gpu.yaml --profile provisioner up -d --build sandbox-provisioner
```

纯 CPU 机器去掉 `-f compose.gpu.yaml`。开发环境在 `-f compose.yaml` 后加 `-f compose.dev.yaml`。

更改开关或令牌后，按上面的命令更新侧车。开发环境需手动重启 `python scripts/dev.py` 管理的 API 和 worker。生产环境需按 §3.3 重建 `api` 和 `worker` 容器，仅重启不会刷新配置。

在「系统与维护 → 多环境实验引擎」查看「本机显卡显存」。若探测失败，先查看侧车启动日志。实验档位还需要对应的运行镜像。

### 2.4 端口与反代绑定
```ini
# 默认仅监听本机回环，由宿主机外置 HTTPS 反代（Nginx/Caddy）统一终结 TLS
KNOWLEDGEOPS_BIND_HOST=127.0.0.1
KNOWLEDGEOPS_PORT=8787
API_ALLOWED_HOSTS=localhost,127.0.0.1,::1,your-domain.example.com
```

---

## 3. 单实例生产部署与 HTTPS 反代接入 SOP

### 3.1 启动与健康验收
```bash
# 1. 构建并拉起生产容器组（init 迁移完成后 api/worker/web/sandbox/postgres/redis 自动就绪）
docker compose up -d --build

# 2. 核对全部容器健康状态（init 退出码 0 为正常）
docker compose ps -a

# 3. 核对后端健康与沙箱内核能力
curl -fsS http://127.0.0.1:8787/api/health
```

### 3.2 外置 HTTPS 反向代理关键配置（以 Nginx 为例）
生产 `web` 容器内置白名单 `map` 自动保留受信任反代透传的 `X-Forwarded-Proto: https`，外置反代务必开启 **SSE 防缓冲** 与真实协议头透传：

```nginx
server {
    listen 443 ssl http2;
    server_name workbench.example.com;

    client_max_body_size 20m;

    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        # 关键：关闭 SSE 事件流缓冲，避免流式输出卡顿或 60s 断流
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 3600s;
    }
}
```

### 3.3 修改配置后的标准生效方式
> 生产容器环境变量为创建时快照，`docker compose restart` **不会**刷新 `.env`！

```bash
# 仅改 .env 参数（如改密、调限流、开切备）时：
docker compose up -d --no-deps --no-build --force-recreate api worker

# 修改 SANDBOX_TOKEN 时需同步重建 sandbox：
docker compose up -d --no-deps --no-build --force-recreate api worker sandbox
```

---

## 4. 日常巡检与监控 SOP（`/system`）

管理员可随时访问 `/system`（只读面板，不领取或修改任何任务）执行巡检：
1. **顶栏 4 格总览**：确认数据库版本与当前代码一致（`0075`）、Worker 租约有效、队列无长期积压；
2. **访问保护与模型稳定性（24h / 7d）**：关注成功率（正常应 ≥ 98%）、P95 首字延迟、自动重试/切备次数，勾「仅看严重失败」定位上游渠道异常；
3. **基础依赖（5/5）**：实时监控 API 进程、业务库、迁移版本、独立账本回执库与受管工作区卷可写状态。

---

## 5. 全量备份、恢复与正式库三步无损升级 SOP

> **黄金铁律**：业务数据由 **① 业务库 `knowledgeops`、② 独立账本库 `knowledgeops_accounting`、③ 受管工作区命名卷 `agent-workspace`（含不可变正文、原件与实验产物）** 组成，备份必须三者同步留存，切勿只备数据库！

### 5.1 停写一致全量备份
```bash
# 1. 停止应用写入进程（保留 postgres 运行）
docker compose stop api worker

# 2. 导出无 BOM 全量 SQL 备份（业务库 + 账本库）
DATE=$(date +%Y%m%d-%H%M)
docker compose exec -T postgres pg_dump -U knowledgeops -d knowledgeops > backups/knowledgeops-${DATE}.sql
docker compose exec -T postgres pg_dump -U knowledgeops -d knowledgeops_accounting > backups/accounting-${DATE}.sql

# 3. 校验 SQL 备份完整性（必须包含完整尾标）
tail -n 5 backups/knowledgeops-${DATE}.sql | grep "PostgreSQL database dump complete"

# 4. 打包受管工作区与技能命名卷
docker run --rm -v knowledgeops-agent_agent-workspace:/src:ro -v "$(pwd)/backups:/dst" alpine \
  tar -czf /dst/agent-workspace-${DATE}.tar.gz -C /src .

# 5. 恢复应用服务
docker compose start api worker
```

### 5.2 版本升级三步无损迁移 SOP
1. **第 1 步（先备份）**：按 5.1 执行完整备份并核验文件非空、无 BOM 且含 `dump complete` 尾标；
2. **第 2 步（隔离预演）**：在新版本代码下于隔离测试库验证 `alembic upgrade head` 及 `downgrade → upgrade` 往返无报错；
3. **第 3 步（正式升级与对账）**：执行 `docker compose up -d --build`（由 `init` 持维护租约执行迁移），完成后进入 `/system` 核对新版本号并抽检核心表（会话/知识文档/材料/研发任务）行数零损失。

---

## 6. 常见故障应急排查手册

| 故障现象 | 根因定位 | 标准处置步骤 |
| :--- | :--- | :--- |
| **服务重启后运行中任务停在「已中断」** | 系统红线设计：**绝不自动重跑未完成任务**，防止重复扣费或重复外部副作用 | 核对任务进度与产出，无异常后在聊天页或 `/runs/:id` 点击 **「继续/恢复」** 从 PG 检查点续跑 |
| **会话提示「执行结果未知」且无法删除（409）** | 命令/工具已触发但回执提交前超时或断连，系统防重与删会话护栏生效 | 先人工检查目标文件或外部状态，再在任务详情页明确选择 **「跳过并继续」** 或 **「明确重试一次」**，收敛后即可恢复正常操作 |
| **登录后全站写操作报 `403`（外置 HTTPS 反代）** | 反代未透传 `X-Forwarded-Proto: https` 或反代 IP 未列入 `TRUSTED_PROXY_IPS` | 检查外置反代配置与 `.env` 中 `TRUSTED_PROXY_IPS`，修正后 `--force-recreate api` |
| **修改管理员密码后旧浏览器仍需踢下线** | Cookie 签名混入密码指纹，改密重启即全量失效 | 修改 `.env` 的 `AUTH_ADMIN_PASSWORD` / `HASH` 并重建 `api`，所有旧 Cookie 立即作废 |
| **对话提示 `429` 限流冷却** | 触发单分钟写限流（默认 `30次/分`）或登录限流（`10次/分`） | 输入框会自动保留草稿与材料并倒计时，冷却结束直接重发即可；如需调大限额修改 `RATE_LIMIT_WRITE_PER_MINUTE` |
| **实验沙箱不可用 / 报 Landlock 错误** | `SANDBOX_TOKEN` 未配置或宿主 Linux 内核 `< 6.12` 不支持 Landlock ABI≥6 | 检查 `.env` `SANDBOX_ENABLED=true` 与非空 `SANDBOX_TOKEN`；在宿主机执行 `uname -r` 确认内核版本；查看 `docker compose logs sandbox` |
| **紧急止损切断模型付费调用** | 需立即停止全部上游模型开销 | 将 `.env` 设 `MODEL_CALLS_ENABLED=false` 并重建 `api worker`（系统立即切入只读离线模式，不影响已有知识浏览与历史检索） |
