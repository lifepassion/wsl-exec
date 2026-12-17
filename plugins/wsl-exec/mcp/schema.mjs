const string = { type: "string" };
const bool = { type: "boolean" };
const integer = (minimum, maximum, value) => ({ type: "integer", minimum, maximum, default: value });
const choice = (items, description) => ({ ...string, enum: items, default: items[0], description });
const command = {
    ...string,
    minLength: 1,
    description: "Bash script, including multiline text and here-docs.",
};
const job = {
    command,
    cwd: {
        ...string,
        default: "~",
        description: "Absolute Linux directory or ~. Missing directory aborts execution.",
    },
    distro: { ...string, description: "WSL distribution. Defaults to the Windows default." },
    user: { ...string, description: "Optional Linux account for wsl.exe --user." },
    shell_mode: choice(
        ["plain", "login"],
        "Use login only for profile initialization. Separate 30s startup limit.",
    ),
    timeout_ms: integer(1000, 604800000, 120000),
    max_output_chars: integer(1024, 2000000, 32768),
    output_mode: choice(
        ["compact", "full", "tail", "file"],
        "compact limits duplicate text. full duplicates JSON. tail keeps newest output. file also saves raw /tmp logs until removed.",
    ),
    encoding: choice(
        ["utf8", "base64"],
        "base64 returns binary-safe output, retaining the tail if truncated.",
    ),
    env: {
        type: "object",
        additionalProperties: string,
        description: "Environment overrides, applied before loading any login profile.",
    },
    stdin: { ...string, description: "UTF-8 input, independent of the Bash script." },
    stdin_base64: {
        ...string,
        description: "Binary stdin as standard padded Base64. Exclusive with stdin.",
    },
    include_command: { ...bool, default: false },
    check: { ...bool, default: false, description: "Mark nonzero exit as an MCP tool error." },
};
const { command: _, ...common } = job;
const task_id = { ...string, description: "Task ID returned by start in this MCP server session." };
const offset = integer(0, Number.MAX_SAFE_INTEGER, 0);
const shape = (properties, required = []) => ({
    type: "object",
    properties,
    required,
    additionalProperties: false,
});
function tool(name, description, schema, readOnlyHint = false) {
    return {
        name,
        description,
        inputSchema: schema,
        outputSchema: { type: "object", additionalProperties: true },
        annotations: {
            readOnlyHint,
            destructiveHint: !readOnlyHint && name !== "cancel",
            idempotentHint: readOnlyHint,
            openWorldHint: !readOnlyHint,
        },
    };
}

export const tools = [
    tool(
        "run",
        "Run a fresh Bash inside WSL. Can modify files and processes. Returns exit status and bounded stdout/stderr.",
        shape(job, ["command"]),
    ),
    tool(
        "start",
        "Start a background Bash task. Poll status or read_output; tasks belong to this MCP session.",
        shape({ ...job, timeout_ms: integer(1000, 604800000, 86400000) }, ["command"]),
    ),
    tool(
        "status",
        "Inspect a background task. Includes result when finished.",
        shape({ task_id }, ["task_id"]),
        true,
    ),
    tool(
        "read_output",
        "Read incremental stdout/stderr. Pass each next_offset back as that stream's byte offset. Check dropped_bytes for gaps.",
        shape(
            {
                task_id,
                stdout_offset: offset,
                stderr_offset: offset,
                max_bytes: integer(16, 262144, 32768),
            },
            ["task_id"],
        ),
        true,
    ),
    tool("cancel", "Stop a background task and wait for cleanup.", shape({ task_id }, ["task_id"])),
    tool("list_tasks", "List current and recent background tasks in this session.", shape({}), true),
    tool(
        "run_batch",
        "Run up to 16 fresh Bash scripts sequentially with common settings. Stops on failure by default.",
        shape(
            {
                ...common,
                commands: { type: "array", items: command, minItems: 1, maxItems: 16 },
                stop_on_error: { ...bool, default: true },
            },
            ["commands"],
        ),
    ),
    tool(
        "list_distributions",
        "Inspect installed WSL distributions and Windows WSL status.",
        shape({}),
        true,
    ),
];
const nullable = (type) => ({ type: [type, "null"] });
const resultFields = {
    distro: string,
    cwd: string,
    actual_cwd: nullable("string"),
    shell_mode: string,
    timeout_ms: { type: "integer" },
    timed_out: bool,
    timeout_source: nullable("string"),
    cancelled: bool,
    watchdog_expired: bool,
    signal: nullable("string"),
    exit_code: nullable("integer"),
    spawn_error: nullable("string"),
    duration_ms: { type: "integer" },
    cleanup_ok: bool,
    stdout: string,
    stderr: string,
    stdout_total_bytes: { type: "integer" },
    stderr_total_bytes: { type: "integer" },
    stdout_truncated: bool,
    stderr_truncated: bool,
    encoding: string,
};
tools[0].outputSchema = shape(
    { ...resultFields, command: string, stdout_file: string, stderr_file: string },
    Object.keys(resultFields),
);
for (const t of tools.slice(1)) {
    const fields = {
        list_distributions: {
            distributions: { type: "object" },
            status: { type: "object" },
            parsed_distributions: { type: "array", items: { type: "object" } },
            default_distribution: nullable("string"),
        },
        list_tasks: { tasks: { type: "array", items: { type: "object" } } },
        run_batch: {
            results: { type: "array", items: tools[0].outputSchema },
            completed: { type: "integer" },
        },
    }[t.name];
    if (fields) t.outputSchema = shape(fields, Object.keys(fields));
    else
        Object.assign(t.outputSchema, {
            properties: { task_id, state: string },
            required: ["task_id", "state"],
        });
}

function validate(value, spec, key) {
    function fail() {
        throw new Error("Invalid argument: " + key);
    }
    if (spec.type === "integer") {
        if (!Number.isSafeInteger(value) || value < spec.minimum || value > spec.maximum) fail();
    } else if (spec.type === "array") {
        if (!Array.isArray(value) || value.length < spec.minItems || value.length > spec.maxItems) fail();
        value.forEach((v) => validate(v, spec.items, key));
    } else if (spec.type === "object") {
        if (!value || typeof value !== "object" || Array.isArray(value)) fail();
        for (const field of spec.required ?? [])
            if (!Object.hasOwn(value, field)) throw new Error("Missing " + field);
        for (const [field, v] of Object.entries(value)) {
            if (
                key === "env" &&
                (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(field) || typeof v !== "string" || v.includes("\0"))
            )
                fail();
            const child = Object.hasOwn(spec.properties ?? {}, field)
                ? spec.properties[field]
                : spec.additionalProperties;
            if (!child) throw new Error("Unknown argument: " + field);
            validate(v, child, key === "env" ? "environment value" : field);
        }
    } else {
        if (typeof value !== spec.type || (spec.enum && !spec.enum.includes(value))) fail();
        if (
            spec.type === "string" &&
            (!value.isWellFormed() ||
                (key !== "stdin" && value.includes("\0")) ||
                (spec.minLength && !value.trim()))
        )
            fail();
    }
}

export function options(name, input) {
    const schema = tools.find((t) => t.name === name).inputSchema;
    validate(input, schema, "arguments");
    const args = { ...input };
    for (const [k, spec] of Object.entries(schema.properties)) {
        if (args[k] === undefined && spec.default !== undefined) args[k] = spec.default;
    }
    if (args.cwd !== undefined && args.cwd !== "~" && !args.cwd.startsWith("/"))
        throw new Error("Invalid cwd");
    for (const k of ["user", "distro"]) {
        if (args[k] !== undefined && (!args[k].trim() || args[k].length > 128 || /^-|[\r\n]/.test(args[k])))
            throw new Error("Invalid " + k);
    }
    if (
        args.stdin_base64 !== undefined &&
        (args.stdin !== undefined ||
            Buffer.from(args.stdin_base64, "base64").toString("base64") !== args.stdin_base64)
    )
        throw new Error("Invalid or conflicting stdin_base64");
    if (name === "run_batch" && args.max_output_chars * args.commands.length > 2000000)
        throw new Error("Batch output limit exceeded");
    return args;
}
