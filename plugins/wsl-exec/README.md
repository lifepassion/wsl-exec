# WSL Exec 1.0.0

在 Windows 上通过 MCP 执行 WSL Bash，支持前台命令、批处理、后台任务、日志读取和取消。每条命令使用独立 Bash。插件会复用同一发行版、同一用户的 Linux 工作进程，空闲 60 秒后释放。

## 运行条件与安装

Windows 需要 WSL、可从 PATH 启动的 Node.js 22 或更高版本。Linux 需要 /bin/bash、/usr/bin/python3 3.9 或更高版本，以及支持 memfd、子进程收养和 /proc/thread-self/children 的内核。使用 Python 标准库，无需 npm 或 pip 安装依赖。已在 Ubuntu WSL 2、Python 3.12 上验证。

在 Windows PowerShell 中安装。已通过其他市场安装同名插件时，只启用一个副本。

```powershell
codex plugin marketplace add lifepassion/wsl-exec --ref main
codex plugin add wsl-exec@wsl-exec-tools
codex plugin list -m wsl-exec-tools
```

重启 Codex 后检查 WSL Exec 的工具列表。开发者可在仓库根目录运行 `node plugins/wsl-exec/mcp/self-test.mjs`。单独使用 MCP 时，执行 `node plugins/wsl-exec/mcp/server.mjs`，通过标准输入输出传输 JSON-RPC。

## 常用操作

| 工具 | 用途 |
| --- | --- |
| run | 执行脚本并等待结果。默认超时 120 秒 |
| run_batch | 依次运行 1 到 16 条脚本，共用参数。默认遇错即停 |
| start | 立即返回 task_id。默认超时 24 小时 |
| status | 查看状态、PID 和完成后的 result |
| read_output | 读取指定字节偏移后的标准输出和错误输出 |
| cancel | 请求取消，等待清理结果。可重复调用 |
| list_tasks | 列出当前 MCP 服务保留的后台任务 |
| list_distributions | 列出发行版、默认项及 WSL 状态 |

### 执行命令

将下面的参数交给 run。目录必须存在。cwd 支持绝对 Linux 路径或单独的 ~。不指定 distro 或 user 时使用 WSL 默认值。

```json
{
  "command": "printf '%s\\n' \"$LABEL\"; cat",
  "cwd": "/tmp",
  "env": {"LABEL": "测试输入"},
  "stdin": "你好",
  "check": true
}
```

二进制输入可用 stdin_base64 代替 stdin。env 的值必须是字符串，在加载登录配置前注入。shell_mode 默认为 plain。login 会加载登录配置，初始化上限 30 秒，命令单独计时。timeout_ms 范围为 1000 到 604800000。脚本通过管道传给工作进程，与标准输入和完成事件分开。

### 后台任务

向 start 传入以下参数，保存返回的 task_id。

```json
{"command":"for n in 1 2 3; do echo $n; sleep 1; done","output_mode":"tail"}
```

向 read_output 传入以下参数，替换示例 ID。后续读取时分别使用 stdout.next_offset 和 stderr.next_offset 更新两个偏移。max_bytes 限制每个流单次读取的原始字节数。若 dropped_bytes 大于 0，说明旧日志已被覆盖。读取 Base64 数据时应逐段解码后再拼接。

```json
{"task_id":"替换为返回的 ID","stdout_offset":0,"stderr_offset":0,"max_bytes":32768}
```

status 和 cancel 仅需要 task_id。状态有 starting、running、stopping、completed、failed、cancelled、timed_out。任务属于当前 MCP 服务进程，服务关闭时会请求清理。任务结束后残留子进程也会被清理，避免把需要持续运行的任务放在末尾的 & 后。跨会话任务请用独立作业管理器。

## 输出及兼容性

- 使用 structuredContent 获取完整的限长结果。compact 为默认模式，大于 4096 字符时文本部分返回预览。旧客户端如依赖完整文本 JSON，请设 output_mode 为 full。
- max_output_chars 默认由 200000 调整到 32768，每个流独立计算，范围为 1024 到 2000000。compact 和 full 保留首尾，tail 保留末尾。encoding 默认为 utf8，保留 NUL 和 CRLF。base64 保留可独立解码的末尾字节。
- file 模式返回末尾预览和 stdout_file、stderr_file。原始日志保存在对应发行版 /tmp 下的私有文件中，文件大小不受预览上限限制。留意磁盘空间并在使用后自行清理文件。
- run_batch 的 commands 接受脚本数组，stop_on_error 默认为 true。脚本间不共享 Shell 状态。每个脚本的 max_output_chars 与脚本数的乘积上限为 2000000。
- check 默认关闭。目录无效或启动失败时检查 spawn_error，命令非零退出时检查 exit_code。主动退出 124 与 timed_out 分开判断。cleanup_ok 为 false 表示无法确认进程已清理，需先核实任务状态再决定是否重试。
- 同时最多运行 16 条命令，最多 8 个工作进程。后台任务每个流至少保留最近 256 KiB，最多保留 32 个任务，完成约 30 分钟后过期，128 MiB 的输出缓存预算紧张时可能提前淘汰。工作进程断开后下一次调用会重新启动，已提交的命令不会自动重放。
- 命令以所选 Linux 账户权限运行，独立 Bash 和进程清理不提供文件系统隔离。不要执行不可信的命令。
