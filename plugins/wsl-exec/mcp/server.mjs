import { spawn } from "node:child_process";
import { tools, options } from "./schema.mjs";
import { Job, taskFor, failed, listTasks, shutdown, decodeWindows } from "./jobs.mjs";
import { clip } from "./output.mjs";
import { createInterface } from "node:readline";

const SERVER_NAME = "wsl-exec";
const SERVER_VERSION = "1.0.0";
const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const pending = new Map();
function management(args, signal) {
    return new Promise((resolve) => {
        const start = Date.now(),
            child = spawn("wsl.exe", args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
        let expired = false,
            error = null;
        const timer = setTimeout(() => {
            expired = true;
            child.kill();
        }, 15000);
        const cancel = () => child.kill();
        signal.addEventListener("abort", cancel, { once: true });
        const data = { stdout: [], stderr: [] };
        for (const stream of Object.keys(data)) child[stream].on("data", (b) => data[stream].push(b));
        child.on("error", (e) => {
            error = e.message;
        });
        child.on("close", (code, sig) => {
            clearTimeout(timer);
            signal.removeEventListener("abort", cancel);
            const result = {
                exit_code: code,
                signal: sig,
                spawn_error: error,
                duration_ms: Date.now() - start,
                cancelled: signal.aborted,
                watchdog_expired: expired,
            };
            for (const [name, parts] of Object.entries(data)) {
                const bytes = Buffer.concat(parts);
                const text = decodeWindows(bytes);
                result[name] = clip(text, 50000);
                result[name + "_total_bytes"] = bytes.length;
                result[name + "_truncated"] = text.length > 50000;
            }
            resolve(result);
        });
    });
}

async function distributions(signal) {
    const [list, status] = await Promise.all([
        management(["--list", "--verbose"], signal),
        management(["--status"], signal),
    ]);
    const parsed_distributions = [];
    for (const line of list.stdout.split("\n")) {
        const m = line.match(/^\s*(\*)?\s*(.+?)\s{2,}(.+?)\s+(\d+)\s*$/);
        if (m)
            parsed_distributions.push({
                is_default: !!m[1],
                name: m[2],
                state: m[3],
                version: Number(m[4]),
            });
    }
    return {
        distributions: list,
        status,
        parsed_distributions,
        default_distribution: parsed_distributions.find((d) => d.is_default)?.name ?? null,
    };
}

function toolResult(payload, isError = false, full = false) {
    let text = JSON.stringify(payload);
    if (!full && text.length > 4096) {
        text = JSON.stringify({ preview: clip(text, 3072), complete_result: "structuredContent" });
    }
    return { content: [{ type: "text", text }], structuredContent: payload, isError };
}
function isError(r, a) {
    return !!r.spawn_error || !r.cleanup_ok || (a.check && failed(r));
}
async function execute(name, a, signal) {
    if (name === "list_distributions") {
        const d = await distributions(signal);
        return toolResult(d, d.distributions.exit_code !== 0 || d.status.exit_code !== 0);
    }
    if (name === "list_tasks") return toolResult({ tasks: listTasks() });
    if (name === "start") return toolResult(new Job(a, true).info());
    if (a.task_id !== undefined) {
        const job = taskFor(a.task_id);
        if (name === "read_output") return toolResult(job.read(a));
        if (name === "cancel") {
            job.stop();
            await job.done;
        }
        return toolResult(
            { ...job.info(), result: job.result ?? null },
            !!job.result &&
                (!job.result.cleanup_ok || (name !== "cancel" && isError(job.result, job.args))),
            job.args.output_mode === "full",
        );
    }
    async function wait(args) {
        const job = new Job(args);
        const cancel = () => job.stop();
        signal.addEventListener("abort", cancel, { once: true });
        try {
            return await job.done;
        } finally {
            signal.removeEventListener("abort", cancel);
        }
    }
    if (name === "run_batch") {
        const { commands, stop_on_error, ...common } = a;
        const results = [];
        for (const command of commands) {
            const result = await wait({ ...common, command });
            results.push(result);
            if (signal.aborted || (stop_on_error && failed(result))) break;
        }
        return toolResult(
            { results, completed: results.length },
            results.some((r) => isError(r, a)),
            a.output_mode === "full",
        );
    }
    const r = await wait(a);
    return toolResult(r, isError(r, a), a.output_mode === "full");
}

function send(message) {
    process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendResult(id, result) {
    send({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data) {
    const error = { code, message };
    if (data !== undefined) {
        error.data = data;
    }
    send({ jsonrpc: "2.0", id, error });
}

async function handleRequest(message) {
    const { id, method, params = {} } = message;

    if (method === "initialize") {
        const requestedVersion = params.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requestedVersion)
            ? requestedVersion
            : SUPPORTED_PROTOCOL_VERSIONS[0];
        sendResult(id, {
            protocolVersion,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        });
        return;
    }
    if (method === "ping") {
        sendResult(id, {});
        return;
    }
    if (method === "tools/list") {
        sendResult(id, { tools });
        return;
    }
    if (method === "tools/call") {
        if (!tools.some((t) => t.name === params.name)) return sendError(id, -32602, "Unknown tool");
        if (pending.has(id)) return sendError(id, -32600, "Duplicate request ID");
        const control = new AbortController();
        pending.set(id, control);
        try {
            const a = options(params.name, params.arguments === undefined ? {} : params.arguments);
            sendResult(id, await execute(params.name, a, control.signal));
        } catch (e) {
            sendResult(id, {
                isError: true,
                content: [{ type: "text", text: JSON.stringify({ error: e.message }) }],
            });
        } finally {
            pending.delete(id);
        }
        return;
    }
    sendError(id, -32601, "Method not found: " + method);
}
function handleNotification(message) {
    if (message.method === "notifications/cancelled") pending.get(message.params?.requestId)?.abort();
}
function terminateActiveProcesses() {
    for (const control of pending.values()) control.abort();
    shutdown();
}
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });

input.on("line", (line) => {
    if (!line.trim()) {
        return;
    }

    let message;
    try {
        message = JSON.parse(line);
    } catch (error) {
        sendError(null, -32700, "Parse error", error.message);
        return;
    }

    if (
        !message ||
        typeof message !== "object" ||
        Array.isArray(message) ||
        message.jsonrpc !== "2.0" ||
        typeof message.method !== "string" ||
        (Object.hasOwn(message, "id") &&
            message.id !== null &&
            typeof message.id !== "string" &&
            typeof message.id !== "number")
    ) {
        sendError(null, -32600, "Invalid Request");
        return;
    }
    if (
        message.params !== undefined &&
        (!message.params || typeof message.params !== "object" || Array.isArray(message.params))
    ) {
        if (message.id !== undefined) {
            sendError(message.id, -32602, "params must be an object.");
        }
        return;
    }
    if (message.id === undefined) {
        handleNotification(message);
        return;
    }

    void handleRequest(message).catch((error) => {
        sendError(message.id, -32603, "Internal error", error.message);
    });
});

input.on("close", terminateActiveProcesses);
process.stdout.on("error", (error) => {
    if (error.code === "EPIPE") {
        terminateActiveProcesses();
        process.exit(0);
    }
    throw error;
});
