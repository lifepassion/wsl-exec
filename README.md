# WSL Exec

[中文使用指南](plugins/wsl-exec/README.md) · [MIT License](LICENSE)

Run Bash commands inside WSL from Codex on Windows. Scripts travel over stdin without PowerShell quoting. A reusable Linux worker launches a fresh Bash for each command, tracks descendants and streams stdout and stderr separately.

## Install

Use Windows with WSL 2, Node.js 22+ on PATH, and a Linux distribution with Bash and Python 3.9+ at /usr/bin/python3. Tested on Ubuntu with Python 3.12. No npm or pip dependencies.

```powershell
codex plugin marketplace add lifepassion/wsl-exec --ref main
codex plugin add wsl-exec@wsl-exec-tools
codex plugin list -m wsl-exec-tools
```

Restart Codex and ask it to “Use WSL Exec to list my distributions and run pwd inside /tmp.” Enable only one copy if you already use a local installation.

## Tools

| Tool | Purpose |
| --- | --- |
| `run` | Execute a script with optional working directory, environment, stdin and timeout |
| `run_batch` | Run up to 16 independent scripts in order |
| `start` | Start a session-scoped background job |
| `status`, `list_tasks` | Inspect jobs and completed results |
| `read_output` | Follow logs using separate byte offsets for each stream |
| `cancel` | Request termination and check cleanup |
| `list_distributions` | Inspect WSL distributions and the default selection |

Example arguments for `run`

```json
{"cwd":"/tmp","command":"printf '%s\\n' \"$LABEL\"; cat","env":{"LABEL":"Example"},"stdin":"Hello from WSL"}
```

Commands have the selected Linux user's permissions, including access to mounted drives. Only run trusted scripts. Jobs are cleaned up when the MCP session closes. File output mode leaves private logs in /tmp until you remove them. See the [skill](plugins/wsl-exec/skills/wsl-exec/SKILL.md) for timeout, output and cancellation behavior.

## Development

From the repository root on Windows, run the integration tests against the default WSL distribution.

```powershell
node plugins/wsl-exec/mcp/self-test.mjs
```

For standalone MCP use, launch `node plugins/wsl-exec/mcp/server.mjs` over stdio.
