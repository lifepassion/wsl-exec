import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { Output } from "./output.mjs";

const script = readFileSync(new URL("./worker.py", import.meta.url)).toString("base64");
const bootstrap = "import base64;exec(base64.b64decode('" + script + "'))";
const workers = new Map(),
    history = new Map(),
    active = new Map();
const maxMemory = 128 * 1024 * 1024;
const streams = ["stdout", "stderr"];

function retire(worker) {
    clearTimeout(worker.idle);
    if (workers.get(worker.key) === worker) workers.delete(worker.key);
    worker.child.stdin.end();
}

export function decodeWindows(bytes) {
    const wide = (bytes[0] === 255 && bytes[1] === 254) || bytes.includes(0);
    return bytes
        .toString(wide ? "utf16le" : "utf8")
        .replace(/^\uFEFF/, "")
        .replace(/\r\n/g, "\n");
}

function acquire({ distro, user }) {
    const key = JSON.stringify([distro, user]);
    const cached = workers.get(key);
    if (cached && cached.child.exitCode === null && cached.child.stdin.writable) {
        clearTimeout(cached.idle);
        return cached;
    }
    if (workers.size >= 8) {
        const spare = [...workers.values()].find((w) => !w.jobs.size);
        if (!spare) throw new Error("All 8 WSL workers busy");
        retire(spare);
    }
    const params = [];
    if (distro) params.push("--distribution", distro);
    if (user) params.push("--user", user);
    params.push("--cd", "/", "--exec", "/usr/bin/python3", "-I", "-u", "-c", bootstrap);
    const child = spawn("wsl.exe", params, { windowsHide: true, stdio: "pipe" });
    const worker = { key, child, jobs: new Map() };
    workers.set(key, worker);
    let errors = Buffer.alloc(0),
        diagnostic = "";
    child.stderr.on("data", (b) => {
        errors = Buffer.concat([errors, b]).subarray(-8192);
    });
    function lost(msg) {
        if (workers.get(key) === worker) workers.delete(key);
        clearTimeout(worker.idle);
        for (const task of worker.jobs.values()) task.finish({ error: msg, clean: false });
    }
    child.on("error", (e) => lost(e.message));
    child.stdin.on("error", (e) => {
        diagnostic ||= e.message;
    });
    child.on("close", (code) =>
        lost(
            decodeWindows(errors).trim() ||
                diagnostic ||
                "WSL worker exited (" + code + "). Requires Bash and /usr/bin/python3 >= 3.9.",
        ),
    );
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => {
        let event;
        try {
            event = JSON.parse(line);
        } catch {
            diagnostic = line.replaceAll("\0", "").slice(0, 1024);
            return;
        }
        worker.jobs.get(event?.id)?.event(event);
    });
    return worker;
}

function reserve(bytes) {
    if (active.size >= 16) throw new Error("Too many active tasks (16)");
    let used = [...active.values(), ...[...history.values()].filter((t) => t.result)].reduce(
        (n, t) => n + t.budget,
        0,
    );
    for (const [id, t] of history) {
        if (!t.result) continue;
        if (history.size >= 32 || used + bytes > maxMemory || Date.now() - t.end > 1800000) {
            history.delete(id);
            used -= t.budget;
        }
    }
    if (bytes + used > maxMemory) throw new Error("Output budget exceeded. Lower max_output_chars.");
}

export class Job {
    constructor(args, background = false) {
        this.id = randomUUID();
        this.start = Date.now();
        this.args = args;
        this.state = "starting";
        this.files = {};
        this.done = new Promise((resolve) => {
            this.resolve = resolve;
        });
        this.budget =
            (args.include_command ? 2 * args.command.length : 0) +
            4 * Math.max(background ? 262144 : 0, args.max_output_chars * 3) +
            4 * args.max_output_chars;
        reserve(this.budget);
        for (const s of streams) this[s] = new Output(args, background);
        const w = (this.worker = acquire(args));
        active.set(this.id, this);
        w.jobs.set(this.id, this);
        if (background) history.set(this.id, this);
        this.timer = setTimeout(() => this.stop("watchdog"), 40000);
        w.child.stdin.write(JSON.stringify({ id: this.id, args }) + "\n");
    }

    event(e) {
        if (e.stream) this[e.stream].append(Buffer.from(e.data, "base64"));
        if (e.pid) {
            this.pid = e.pid;
            this.cwd = e.actual_cwd;
        }
        if (e.log) this.files[e.log + "_file"] = e.path;
        if (e.started && !this.stopping) {
            this.state = "running";
            clearTimeout(this.timer);
            this.timer = setTimeout(() => this.stop("watchdog"), this.args.timeout_ms + 6000);
        }
        if (e.done) this.finish(e);
        else if (e.closed) this.finish({ error: "Linux supervisor disconnected", clean: false });
    }

    stop(reason = "cancelled") {
        if (this.result || this.stopping) return;
        clearTimeout(this.timer);
        this.stopping = reason;
        this.state = "stopping";
        if (this.worker.child.stdin.writable)
            this.worker.child.stdin.write(JSON.stringify({ id: this.id, cancel: true }) + "\n");
        this.timer = setTimeout(() => {
            const w = this.worker;
            this.finish({ error: "Cleanup not confirmed by Linux worker", clean: false });
            if (!w.jobs.size) {
                retire(w);
                w.child.kill();
            }
        }, 5000);
    }

    finish(e) {
        if (this.result) return;
        clearTimeout(this.timer);
        this.end = Date.now();
        const w = this.worker,
            a = this.args;
        w.jobs.delete(this.id);
        active.delete(this.id);
        if (!w.jobs.size && workers.get(w.key) === w) w.idle = setTimeout(() => retire(w), 60000).unref();
        const why = this.stopping ?? e.reason;
        const timed = why === "linux" || why === "watchdog";
        const signalled = e.code < 0;
        this.result = {
            distro: a.distro ?? "(default)",
            cwd: a.cwd,
            actual_cwd: this.cwd ?? null,
            shell_mode: a.shell_mode,
            timeout_ms: a.timeout_ms,
            timed_out: timed,
            timeout_source: timed ? why : null,
            watchdog_expired: why === "watchdog",
            cancelled: why === "cancelled",
            cleanup_ok: e.clean === true,
            exit_code: timed ? 124 : why || e.error ? null : signalled ? 128 - e.code : (e.code ?? null),
            signal: signalled
                ? ({ 1: "SIGHUP", 2: "SIGINT", 9: "SIGKILL", 15: "SIGTERM" }[-e.code] ?? "SIG" + -e.code)
                : null,
            spawn_error: e.error ?? null,
            duration_ms: this.end - this.start,
            encoding: a.encoding,
            ...this.files,
        };
        for (const s of streams) {
            const [text, truncated] = this[s].result();
            this.result[s] = text;
            this.result[s + "_truncated"] = truncated;
            this.result[s + "_total_bytes"] = this[s].total;
        }
        if (a.include_command) this.result.command = a.command;
        this.state = timed ? "timed_out" : why ? "cancelled" : failed(this.result) ? "failed" : "completed";
        this.args = { encoding: a.encoding, check: a.check, output_mode: a.output_mode };
        this.worker = null;
        this.resolve(this.result);
    }

    info() {
        return {
            task_id: this.id,
            state: this.state,
            pid: this.pid ?? null,
            actual_cwd: this.cwd ?? null,
            duration_ms: (this.end ?? Date.now()) - this.start,
            stdout_total_bytes: this.stdout.total,
            stderr_total_bytes: this.stderr.total,
            encoding: this.args.encoding,
            ...this.files,
        };
    }

    read(a) {
        const out = this.info();
        for (const s of streams) out[s] = this[s].read(a[s + "_offset"], a.max_bytes, !!this.result);
        return out;
    }
}

export function failed(r) {
    return r.spawn_error !== null || !r.cleanup_ok || r.exit_code !== 0;
}
export function taskFor(id) {
    const t = history.get(id);
    if (!t) throw new Error("Unknown or expired task_id");
    return t;
}
export function listTasks() {
    return [...history.values()].map((t) => t.info());
}
setInterval(() => {
    for (const [id, t] of history) if (t.end && Date.now() - t.end > 1800000) history.delete(id);
}, 60000).unref();

export function shutdown() {
    for (const t of active.values()) t.stop();
    for (const w of workers.values()) retire(w);
}
