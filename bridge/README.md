# Research Workbench 宿主机连接器

使用 Python 3.11 及以上版本和 Git。在独立虚拟环境中从项目根目录执行以下命令。Windows 实机检查由 CMD-25 执行。

```powershell
python -m pip install ./bridge
rw-bridge doctor
rw-bridge run --url http://localhost:8787 --workspace-root D:\rw-workspaces
```

`doctor` 报告本机发现的工具路径与版本。Antigravity 使用 agy，Codex 需要 codex.exe 和 codex-acp。工具发现不能证明 ACP 登录或对话已成功。先在宿主机完成工具自己的登录。

`run` 在终端隐藏输入配对令牌。也可通过本进程的 RW_BRIDGE_TOKEN 提供，启动时取出后即移除。不要在命令行、项目文件或 Git 远端 URL 中填写令牌。非本机回环地址必须使用 HTTPS。请将地址改成工作台实际源地址，不含 /api。

宿主机自动放行默认关闭。仅在信任任务与工具时使用 `rw-bridge run --auto-approve`，这会向 Antigravity 透传 `--dangerously-skip-permissions`，跳过逐次权限确认。
Codex 启动参数保持不变。工作台只读显示此模式，关闭时请在宿主机去掉该参数重新启动连接器。

使用空的专用工作区根目录。每个系列按 verifier 和 candidate 分开，上一次副本会保留在同级带 .previous- 后缀的目录。任务说明在 .research-context/TASK.md。凭证仅供连接器执行拉推，ACP 进程使用白名单环境。工作区隔离不提供操作系统沙箱，请只运行信任的本机工具。断线后旧委派必须由用户重新发起，撤销或被新连接替换后客户端退出。

## MCP 接入

委派通过本机管道复用已有连接。新工作台可下发只读工具，未提供工具清单时仅保留澄清与进度通知。

独立桌面客户端可将 `RW_MCP_TOKEN` 从安全存储注入子进程环境，启动 `rw-bridge mcp --url http://localhost:8787`。填写工作台源地址，转发器自动补齐端点。非回环地址须用 HTTPS。命令行不接受令牌，桌面客户端凭证与委派配对凭证不可混用。
