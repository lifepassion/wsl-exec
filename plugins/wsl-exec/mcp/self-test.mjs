import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const serverPath = fileURLToPath(new URL("./server.mjs", import.meta.url));
const server = spawn(process.execPath, [serverPath], {
    windowsHide: true,
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
});
const responses = new Map();
const unsolicited = [];
const output = createInterface({ input: server.stdout, crlfDelay: Infinity });
const errors = createInterface({ input: server.stderr, crlfDelay: Infinity });
let nextId = 1;
let serverErrors = "";

errors.on("line", (line) => {
    serverErrors += `${line}\n`;
});

output.on("line", (line) => {
    const message = JSON.parse(line);
    const pending = responses.get(message.id);
    if (pending) {
        responses.delete(message.id);
        pending.resolve(message);
    } else {
        unsolicited.push(message);
    }
});

function request(method, params = {}) {
    const id = nextId++;
    return {
        id,
        response: new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                responses.delete(id);
                reject(new Error(`Timed out waiting for ${method}`));
            }, 30_000);
            responses.set(id, {
                resolve: (message) => {
                    clearTimeout(timer);
                    resolve(message);
                },
                reject,
            });
            server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
        }),
    };
}

function notify(method, params = {}) {
    server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
}

async function callTool(name, args) {
    const pending = request("tools/call", { name, arguments: args });
    const message = await pending.response;
    return {
        message,
        result: message.result.structuredContent ?? JSON.parse(message.result.content[0].text),
    };
}

server.on("close", (code) => {
    for (const pending of responses.values()) {
        pending.reject(
            new Error(`Server exited with code ${code}.${serverErrors ? `\n${serverErrors}` : ""}`),
        );
    }
    responses.clear();
});

try {
    const initialization = request("initialize", { protocolVersion: "2025-06-18" });
    const initialized = await initialization.response;
    assert.equal(initialized.result.protocolVersion, "2025-06-18");
    assert.equal(initialized.result.serverInfo.name, "wsl-exec");
    assert.equal(initialized.result.serverInfo.version, "1.0.0");

    const futureInitialization = request("initialize", { protocolVersion: "future-version" });
    const negotiated = await futureInitialization.response;
    assert.equal(negotiated.result.protocolVersion, "2025-11-25");

    const listing = request("tools/list");
    const listed = await listing.response;
    assert.deepEqual(
        listed.result.tools.map((tool) => tool.name),
        [
            "run",
            "start",
            "status",
            "read_output",
            "cancel",
            "list_tasks",
            "run_batch",
            "list_distributions",
        ],
    );
    const runTool = listed.result.tools.find((tool) => tool.name === "run");
    assert.deepEqual(runTool.inputSchema.properties.shell_mode.enum, ["plain", "login"]);
    assert.equal(runTool.inputSchema.properties.shell_mode.default, "plain");
    assert.ok(runTool.outputSchema);

    for (const invalid of [null, [], 17, {}, { jsonrpc: "1.0", method: "ping" }]) {
        server.stdin.write(`${JSON.stringify(invalid)}\n`);
    }
    assert.deepEqual((await request("ping").response).result, {});
    assert.equal(unsolicited.length, 5);
    assert.ok(unsolicited.every((message) => message.error.code === -32600));
    assert.equal((await request("ping", null).response).error.code, -32602);

    const executed = await callTool("run", {
        cwd: "~",
        command:
            "value='hello world'; " +
            'printf \'%s|%s\\n\' "$value" "$(pwd)"; ' +
            "printf 'unicode: 中文 ✅\\n'; " +
            "printf 'stderr-check\\n' >&2",
        timeout_ms: 10_000,
    });
    assert.equal(executed.result.exit_code, 0);
    assert.match(executed.result.stdout, /^hello world\|\/[^\n]+\nunicode: 中文 ✅\n$/);
    assert.equal(executed.result.stderr, "stderr-check\n");
    assert.equal(executed.result.shell_mode, "plain");
    assert.equal(executed.result.timed_out, false);
    assert.equal(executed.result.cancelled, false);
    assert.equal("command" in executed.result, false);
    assert.deepEqual(executed.message.result.structuredContent, executed.result);

    for (const shell_mode of ["plain", "login"]) {
        const longScript = await callTool("run", {
            command:
                "#" +
                "x".repeat(300_000) +
                "\n" +
                "cat <<'WSL_TEST_EOF'\n中文 $literal `literal`\nWSL_TEST_EOF\n" +
                "if read -r unexpected; then exit 99; fi\nprintf 'stdin-eof\\n'\n",
            shell_mode,
            timeout_ms: 10_000,
        });
        assert.equal(longScript.result.exit_code, 0);
        assert.equal(longScript.result.stdout, "中文 $literal `literal`\nstdin-eof\n");
        assert.equal(longScript.result.stderr, "");
    }
    const continuedLine = await callTool("run", { command: "printf '%s' preserved\\\n" });
    assert.equal(continuedLine.result.stdout, "preserved");
    const execCommand = await callTool("run", { command: "exec printf replaced" });
    assert.equal(execCommand.result.stdout, "replaced");
    assert.equal(execCommand.result.exit_code, 0);

    const included = await callTool("run", {
        command: "true",
        include_command: true,
        timeout_ms: 10_000,
    });
    assert.equal(included.result.command, "true");

    const natural124 = await callTool("run", {
        command: "exit 124",
        timeout_ms: 10_000,
    });
    assert.equal(natural124.result.exit_code, 124);
    assert.equal(natural124.result.timed_out, false);
    assert.equal(natural124.result.timeout_source, null);

    const timed = await callTool("run", {
        command: "sleep 2",
        timeout_ms: 1_200,
    });
    assert.equal(timed.result.exit_code, 124);
    assert.equal(timed.result.timed_out, true);
    assert.equal(timed.result.timeout_source, "linux");
    assert.ok(timed.result.duration_ms < 2_500);

    const login = await callTool("run", {
        command: "printf 'login-ran\\n'",
        shell_mode: "login",
        timeout_ms: 1_000,
    });
    assert.equal(login.result.exit_code, 0);
    assert.equal(login.result.stdout, "login-ran\n");
    assert.equal(login.result.timed_out, false);

    const truncated = await callTool("run", {
        command: "printf '%*s' 1200 '' | tr ' ' A; " + "printf '%*s' 1200 '' | tr ' ' Z",
        max_output_chars: 1024,
        timeout_ms: 10_000,
    });
    assert.equal(truncated.result.stdout.length, 1024);
    assert.equal(truncated.result.stdout_truncated, true);
    assert.match(truncated.result.stdout, /^A+/);
    assert.match(truncated.result.stdout, /Z+$/);
    assert.match(truncated.result.stdout, /\[output truncated\]/);
    assert.equal(truncated.result.stdout_total_bytes, 2400);

    const invalid = await callTool("run", {
        command: "true",
        shell_mode: "interactive",
    });
    assert.equal(invalid.message.result.isError, true);
    assert.equal("structuredContent" in invalid.message.result, false);
    assert.match(invalid.result.error, /shell_mode/);

    for (const args of [
        { command: "true", timeot_ms: 1000 },
        { command: "true", timeout_ms: null },
        { command: "true", include_command: null },
    ]) {
        const rejected = await callTool("run", args);
        assert.equal(rejected.message.result.isError, true);
        assert.equal("structuredContent" in rejected.message.result, false);
    }
    const failedLaunch = await callTool("run", {
        command: "#" + "x".repeat(300_000) + "\ntrue",
        distro: "wsl-exec-self-test-nonexistent-distro",
        timeout_ms: 1000,
    });
    assert.ok(failedLaunch.message.result.isError || failedLaunch.result.exit_code !== 0);
    assert.deepEqual((await request("ping").response).result, {});

    const cancellable = request("tools/call", {
        name: "run",
        arguments: {
            command: "sleep 60",
            timeout_ms: 60_000,
        },
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    notify("notifications/cancelled", {
        requestId: cancellable.id,
        reason: "self-test",
    });
    const cancelledMessage = await cancellable.response;
    const cancelled = JSON.parse(cancelledMessage.result.content[0].text);
    assert.equal(cancelled.cancelled, true);
    assert.equal(cancelled.timed_out, false);
    assert.ok(cancelled.duration_ms < 5_000);

    const distributions = await callTool("list_distributions", {});
    assert.equal(distributions.result.distributions.exit_code, 0);
    assert.ok(distributions.result.distributions.stdout.trim().length > 0);
    assert.ok(distributions.result.parsed_distributions.length > 0);
    assert.equal(typeof distributions.result.default_distribution, "string");
    assert.deepEqual(distributions.message.result.structuredContent, distributions.result);

    const run = async (args) => (await callTool("run", args)).result;
    const tool = async (name, args = {}) => (await callTool(name, args)).result;
    const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    async function until(fn) {
        const start = Date.now();
        while (Date.now() - start < 6000) {
            const value = await fn();
            if (value) return value;
            await pause(40);
        }
        assert.fail("Task did not reach expected state");
    }

    for (const shell_mode of ["plain", "login"]) {
        const invalidDir = await callTool("run", {
            cwd: "/proc/no-such-wsl-exec-path",
            command: "echo wrong",
            shell_mode,
        });
        assert.equal(invalidDir.message.result.isError, true);
        assert.equal(invalidDir.result.exit_code, null);
        assert.equal(invalidDir.result.stdout, "");
        assert.match(invalidDir.result.spawn_error, /No such file/);
    }
    const envTest = await run({
        command: 'printf "%s|" "$WSL_EXEC_TEST"; cat',
        cwd: "/tmp",
        env: { WSL_EXEC_TEST: "中文 $PATH 'quoted'" },
        stdin: "abc\0def\r\n",
    });
    assert.equal(envTest.actual_cwd, "/tmp");
    assert.equal(envTest.stdout, "中文 $PATH 'quoted'|abc\0def\r\n");
    assert.equal((await run({ command: 'printf %s "$WSL_EXEC_TEST"' })).stdout, "");
    const binary = await run({ command: "cat", encoding: "base64", stdin_base64: "AP9B" });
    assert.equal(binary.stdout, "AP9B");
    const nul = await run({ command: "printf 'a\\0b\\0'; printf 'a\\0%.0s' {1..200} >&2; exit 124" });
    assert.equal(nul.stdout, "a\0b\0");
    assert.equal(nul.stderr, "a\0".repeat(200));
    assert.equal(nul.stderr_total_bytes, 400);
    assert.equal(nul.timed_out, false);
    const unicode = await run({
        command: "python3 -c \"print('X'+chr(128512)*700+'Y',end='')\"",
        max_output_chars: 1024,
    });
    assert.ok(unicode.stdout.isWellFormed());
    assert.ok(unicode.stdout.length <= 1024);
    const large = await callTool("run", {
        command: "printf A; head -c 200000 /dev/zero | tr '\\0' x; printf Z",
        max_output_chars: 200002,
    });
    assert.equal(large.result.stdout, "A" + "x".repeat(200000) + "Z");
    assert.ok(large.message.result.content[0].text.length < 4096);
    console.log("200002 bytes -> JSON-RPC bytes", Buffer.byteLength(JSON.stringify(large.message)));
    const tail = await run({
        command: "printf '%*s' 12000 '' | tr ' ' A; printf Z",
        max_output_chars: 1024,
        output_mode: "tail",
    });
    assert.equal(tail.stdout, "A".repeat(1023) + "Z");
    const file = await run({ command: "echo log-out; echo log-err >&2", output_mode: "file" });
    for (const stream of ["stdout", "stderr"]) {
        const path = file[stream + "_file"];
        assert.match(path, /^\/tmp\/wsl-exec-[A-Za-z0-9_-]+\.std(out|err)$/);
        const saved = await run({
            command: 'cat -- "$TEST_LOG" && rm -- "$TEST_LOG"',
            env: { TEST_LOG: path },
        });
        assert.equal(saved.stdout, file[stream]);
    }
    for (const invalidArgs of [
        { stdin: "", stdin_base64: "YQ==" },
        { stdin_base64: "!!" },
        { env: { bad: 2 } },
        { user: "--help" },
    ]) {
        assert.equal(
            (await callTool("run", { command: "true", ...invalidArgs })).message.result.isError,
            true,
        );
    }
    assert.equal((await callTool("run", { command: "exit 2", check: true })).message.result.isError, true);
    assert.equal((await tool("run_batch", { commands: ["true", "false", "echo nope"] })).completed, 2);
    const parallel = await Promise.all(
        Array.from({ length: 6 }, (_, i) => run({ command: "sleep 0.05; printf " + i })),
    );
    assert.deepEqual(
        parallel.map((r) => r.stdout),
        ["0", "1", "2", "3", "4", "5"],
    );
    const start = await tool("start", {
        command: "printf first; sleep 0.3; printf '第二段'; printf err >&2",
    });
    const id = { task_id: start.task_id };
    const first = await until(async () => {
        const r = await tool("read_output", id);
        return r.stdout.text && r;
    });
    assert.ok((await tool("list_tasks")).tasks.some((t) => t.task_id === id.task_id));
    const finished = await until(async () => {
        const t = await tool("status", id);
        return t.result && t;
    });
    assert.equal(finished.state, "completed");
    const second = await tool("read_output", { ...id, stdout_offset: first.stdout.next_offset });
    assert.equal(first.stdout.text + second.stdout.text, "first第二段");
    assert.equal(second.stderr.text, "err");
    assert.equal(second.stdout.next_offset, 14);
    const overflow = await tool("start", {
        command: "head -c 410000 /dev/zero | tr '\\0' 1; echo X",
        max_output_chars: 1024,
    });
    const overflowId = { task_id: overflow.task_id };
    await until(async () => (await tool("status", overflowId)).result);
    const rolling = await tool("read_output", { ...overflowId, max_bytes: 262144 });
    assert.equal(rolling.stdout.dropped_bytes, 410002 - 262144);
    assert.equal(rolling.stdout.text, "1".repeat(262142) + "X\n");

    // Exercise both the direct child and a descendant in an independent session.
    const stubborn =
        "trap '' HUP TERM; echo $$; setsid bash -c 'trap \"\" HUP TERM; echo $$; exec sleep 12' & wait";
    for (const timeout of [true, false]) {
        const task = await tool("start", { command: stubborn, timeout_ms: timeout ? 1000 : 15000 });
        const ref = { task_id: task.task_id };
        await until(
            async () => (await tool("read_output", ref)).stdout.text.trim().split("\n").length === 2,
        );
        const ended = timeout
            ? await until(async () => (await tool("status", ref)).result)
            : (await tool("cancel", ref)).result;
        assert.equal(ended.cleanup_ok, true);
        assert.equal(ended.cancelled, !timeout);
        assert.equal(ended.timed_out, timeout);
        assert.match(ended.stdout, /^\d+\n\d+\n$/);
        for (const pid of ended.stdout.trim().split("\n")) {
            assert.equal((await run({ command: "test ! -e /proc/" + pid })).exit_code, 0);
        }
        console.log(timeout ? "timeout" : "cancel", "verified both PIDs gone", ended.duration_ms, "ms");
    }
    const warm = [];
    for (let i = 0; i < 12; i++) warm.push((await run({ command: "true" })).duration_ms);
    console.log("Warm plain (ms):", warm.join(", "), "First plain (ms):", executed.result.duration_ms);

    process.stdout.write("WSL Exec MCP self-test passed.\n");
} finally {
    server.stdin.end();
    server.kill();
}
