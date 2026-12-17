---
name: wsl-exec
description: Run Linux commands through WSL Exec MCP for projects under \\wsl.localhost, WSL-only instructions, Bash scripts, background jobs, incremental logs and cancellation. Avoid PowerShell quoting and Windows command-line length limits.
---

# WSL Exec

Prefer these tools for WSL projects. Keep Windows-native operations on Windows. Apply the same authorization, destructive-operation checks and workspace boundaries as for other shell commands. Select a different Linux user only when authorized.

## Run

- Pass complete Bash text as run.command without a leading wsl. Set cwd to an absolute Linux path or ~. An invalid directory stops the task. The result includes actual_cwd.
- Omit distro for the default. Use list_distributions when unclear. Each distro/user combination reuses a worker. Every command gets a new Bash and must not rely on state from earlier calls.
- Prefer plain. Set env to a string map for overrides. login runs a Bash login profile with a 30-second startup limit before the command timeout. Profiles can override env.
- stdin accepts text, stdin_base64 accepts binary. Supply only one. Otherwise stdin is empty. Scripts and here-documents are supported.
- Use run_batch with commands for up to 16 sequential independent scripts sharing options. Each has a separate timeout. stop_on_error defaults to true.
- Inspect structuredContent, especially exit_code, timed_out, timeout_source, cancelled, spawn_error and cleanup_ok. check marks nonzero exits as tool errors. Avoid automatically retrying mutations after a transport failure.
- compact limits redundant text in the MCP response. full duplicates the entire result in text. tail keeps the end of each stream. file also writes raw logs to private files in Linux /tmp. Clean up generated logs when appropriate. encoding base64 is binary-safe. max_output_chars defaults to 32768 per stream. Command echo is opt-in.
- Unknown fields and explicit nulls are rejected.

## Long tasks

Use start instead of appending &. Save task_id, poll status for the final result, and use read_output for logs. Pass stdout.next_offset and stderr.next_offset as stdout_offset and stderr_offset on the next call. Offsets count raw bytes. Check dropped_bytes. For high-volume work use output_mode file to keep full logs. Python may need -u for live output.

list_tasks lists recent tasks. cancel waits for cleanup. Tasks are scoped to this MCP server session. A command's remaining descendants are cleaned up on exit. Closing the session cancels active jobs. Completed tasks can expire after 30 minutes or earlier under memory pressure. Use a persistent external job manager if work must survive session closure.
