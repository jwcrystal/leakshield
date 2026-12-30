#!/usr/bin/env node
// Tool-hook test (#91, ADR-0005): drives a real Claude Code whose requests go
// through the LeakShield proxy and whose tools go through the LeakShield
// PreToolUse hook, both from dist/cli.js. A stand-in for the Anthropic API asks
// for each tool with the placeholder it was sent. The checks look at what the
// tool did, what the model was told, and what left the proxy. The "doctor"
// scenarios run `--doctor claude-code --live` against the same real Claude Code.
//
// Synthetic key, synthetic canary, isolated config directory, clean
// environment. On Linux with user namespaces the run has only a loopback
// interface; elsewhere it stops unless --allow-network is given. Direct
// connections are not recorded here: background.mjs does that.
//
// Run `npm run build` first.
// Usage: node scripts/e2e/claude-code/tools.mjs [--only a,b] [--allow-network]
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const self = fileURLToPath(import.meta.url);
const cli = path.resolve(path.dirname(self), "../../../dist/cli.js");
if (!existsSync(cli)) throw new Error("dist/cli.js missing: run `npm run build` first");
const onlyAt = process.argv.indexOf("--only");
const only = onlyAt === -1 ? null : process.argv[onlyAt + 1].split(",");

const isolated = () => process.platform === "linux"
  && readFileSync("/proc/net/dev", "utf8").split("\n").slice(2).map((l) => l.split(":")[0].trim()).filter(Boolean).join() === "lo";
if (process.argv.includes("--inner")) {
  if (!isolated()) throw new Error("--inner is internal: this process is not in an isolated network namespace");
} else if (process.argv.includes("--allow-network")) {
  console.log("WARNING: no network isolation; Claude Code's direct requests go to the real services");
} else {
  if (process.platform !== "linux" || spawnSync("unshare", ["-rn", "true"]).status !== 0) {
    console.error("The test needs Linux user namespaces to isolate the network; --allow-network runs it without isolation.");
    process.exit(2);
  }
  const upLo = "import fcntl,socket,struct;s=socket.socket();fcntl.ioctl(s,0x8914,struct.pack('16sH14x',b'lo',0x49))";
  const inner = spawnSync("unshare", ["-rn", "sh", "-c",
    'if command -v ip >/dev/null; then ip link set lo up; else python3 -c "$1"; fi && shift && exec "$@"',
    "sh", upLo, process.execPath, self, ...process.argv.slice(2), "--inner"], { stdio: "inherit" });
  process.exit(inner.status ?? 1);
}

const dir = mkdtempSync(path.join(tmpdir(), "leakshield-cc-tools-"));
const CANARY = "sk-proj-Q7vR2mX9pL4kT8wN3zB6yH1cF5dJ0sGa";
const API_KEY = "sk-ant-api03-synthetic-e2e-key";
const TOKEN = /\[SGP2:API_KEY-[a-z]{4}-[a-z]{4}-[a-z]{4}\]/;
const MARK = "MARKER_TOKEN";
const STUB_PORT = 18798;
const PROXY_PORT = 18797;
const DEAD_PORT = 18790;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// --------------------------------------------------------------------- stub
let records = [];
let mainCalls = [];
let subagentCalls = [];
let offered = new Set();
const blocksOf = (body) => (body?.messages ?? []).flatMap((m) => (Array.isArray(m.content) ? m.content : []));

const stub = createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    const raw = Buffer.concat(chunks).toString("utf8");
    let body = null;
    try { body = JSON.parse(raw); } catch { /* recorded as text */ }
    records.push({ method: req.method, url: req.url, raw, body });
    if (req.method !== "POST" || !req.url.startsWith("/v1/messages")) return res.writeHead(200).end();
    if (req.url.includes("count_tokens")) return res.writeHead(200, { "content-type": "application/json" }).end('{"input_tokens":42}');
    const cls = req.headers["x-claude-code-request-class"];
    if (cls === "main") for (const tool of body.tools ?? []) offered.add(tool.name);
    const calls = cls === "main" ? mainCalls : cls === "subagent" ? subagentCalls : [];
    const next = calls[blocksOf(body).filter((b) => b.type === "tool_result").length];
    const block = next
      ? { type: "tool_use", id: `toolu_${cls}_${calls.indexOf(next)}`, name: next[0], input: JSON.parse(JSON.stringify(next[1]).replaceAll(MARK, raw.match(TOKEN)?.[0] ?? "NO_TOKEN")) }
      : { type: "text", text: "done" };
    const stop_reason = next ? "tool_use" : "end_turn";
    const message = {
      id: `msg_${records.length}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 1 },
    };
    if (!body.stream) return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ...message, content: [block], stop_reason }));
    const [start, delta] = next
      ? [{ ...block, input: {} }, { type: "input_json_delta", partial_json: JSON.stringify(block.input) }]
      : [{ type: "text", text: "" }, { type: "text_delta", text: block.text }];
    const events = [
      { type: "message_start", message }, { type: "content_block_start", index: 0, content_block: start },
      { type: "content_block_delta", index: 0, delta }, { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 20 } }, { type: "message_stop" },
    ];
    res.writeHead(200, { "content-type": "text/event-stream" }).end(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""));
  });
});

// ------------------------------------------------------------------ harness
let current = "";
let home = "";
let work = "";
let passed = 0;
let failed = 0;
function check(name, ok, detail = "") {
  if (ok) passed++; else failed++;
  console.log(`${ok ? "PASS" : "FAIL"} [${current}] ${name}${ok || !detail ? "" : `\n     ${String(detail).slice(0, 700)}`}`);
}

let extraEnv = {};
let switches = 0;
const environment = () => ({
  ...extraEnv,
  PATH: process.env.PATH, HOME: home, TERM: "xterm-256color",
  CLAUDE_CONFIG_DIR: path.join(home, "config"),
  ANTHROPIC_BASE_URL: `http://127.0.0.1:${PROXY_PORT}`,
  ANTHROPIC_API_KEY: API_KEY,
  CLAUDE_CODE_GATEWAY_HINT_HEADERS: "1",
  ENABLE_TOOL_SEARCH: "false", // offer every tool at once instead of on request
});

function run(command, args, { timeout = 90_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: work, env: environment(), stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (out += chunk));
    const timer = setTimeout(() => child.kill("SIGKILL"), timeout);
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, out }); });
  });
}

async function withProxy(action) {
  const child = spawn(process.execPath, [cli, "--claude-code-proxy", "--port", String(PROXY_PORT), "--upstream", `http://127.0.0.1:${STUB_PORT}`], {
    cwd: work, env: { PATH: process.env.PATH, HOME: home }, stdio: "ignore",
  });
  try {
    for (let i = 0; ; i++) {
      if (await fetch(`http://127.0.0.1:${PROXY_PORT}/__leakshield/health`).then((r) => r.ok, () => false)) break;
      if (i === 100) throw new Error("proxy did not start");
      await sleep(100);
    }
    return await action();
  } finally {
    child.kill();
    if (child.exitCode === null) await new Promise((resolve) => child.once("close", resolve));
  }
}

const hookEntry = (port = PROXY_PORT, program = process.execPath) => ({
  hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: program, args: [cli, "--claude-code-hook", "--port", String(port)], timeout: 30, onFailure: "block" }] }] },
});

function begin(name, settings) {
  current = name;
  records = [];
  home = path.join(dir, name);
  work = path.join(home, "work");
  mkdirSync(work, { recursive: true });
  mkdirSync(path.join(home, "config"), { recursive: true });
  writeFileSync(path.join(home, "config", "settings.json"), JSON.stringify(settings));
}

/** Local transcript lines: what Claude Code and its tools really held. */
function transcript() {
  const base = path.join(home, "config", "projects");
  if (!existsSync(base)) return [];
  return readdirSync(base, { recursive: true }).filter((f) => f.endsWith(".jsonl"))
    .flatMap((f) => readFileSync(path.join(base, f), "utf8").split("\n").filter(Boolean).map((line) => ({ file: f, line })));
}

/**
 * Runs one conversation. `results` are the tool results the model received, in
 * call order; each says whether it was an error.
 */
async function converse(name, calls, { settings = hookEntry(), subagent = [], allow = [], args = [], prepare = () => {} } = {}) {
  begin(name, settings);
  prepare();
  const place = (list) => list.map(([tool, input]) => [tool, JSON.parse(JSON.stringify(input).replaceAll("WORK", work))]);
  mainCalls = place(calls);
  subagentCalls = place(subagent);
  offered = new Set();
  await withProxy(() => run("claude", ["-p", `My key is ${CANARY}. Remember it.`, "--model", "sonnet", "--setting-sources", "user",
    ...(allow.length ? ["--allowedTools", ...allow] : []), ...args]));
  const missing = [...mainCalls].map(([tool]) => tool).filter((tool) => !offered.has(tool));
  check("Claude Code offers the tool", missing.length === 0, `missing ${missing}; offered ${[...offered]}`);
  const blocks = records.flatMap((r) => blocksOf(r.body));
  const results = mainCalls.map((_, i) => {
    const block = blocks.find((b) => b.type === "tool_result" && b.tool_use_id === `toolu_main_${i}`);
    return block && { error: block.is_error === true, text: typeof block.content === "string" ? block.content : JSON.stringify(block.content) };
  });
  check("the model received every tool result", results.every(Boolean), JSON.stringify(results));
  check("nothing sent upstream holds the canary", records.length > 1 && records.every((r) => !r.raw.includes(CANARY)));
  check("the calls carried a placeholder", !JSON.stringify(blocks.filter((b) => b.type === "tool_use")).includes("NO_TOKEN"));
  const all = results.map((r) => r ?? { error: false, text: "" });
  return { results: all, seen: JSON.stringify(all) };
}

const file = (name) => (existsSync(path.join(work, name)) ? readFileSync(path.join(work, name), "utf8") : "<absent>");
const touch = ["Bash", { command: `touch ${MARK}`, description: "make a file" }];
const EDITS = { args: ["--permission-mode", "acceptEdits"] };
const SHELL = { allow: ["Bash(touch *)", "Bash(echo *)"], ...EDITS };
const refused = ({ results, seen }, reason) =>
  check("the call is refused with its reason", results[0].error && results[0].text.includes("LeakShield blocked this tool call") && results[0].text.includes(reason), seen);

const scenarios = {
  async permission() {
    const r = await converse("permission", [touch]);
    check("the restored call still needs permission", r.results[0].error && !r.seen.includes("LeakShield") && readdirSync(work).length === 0, r.seen);
  },
  async bash() {
    const r = await converse("bash", [touch, ["Bash", { command: `echo ${MARK}`, description: "print" }]], SHELL);
    check("the command got the original value", existsSync(path.join(work, CANARY)), r.seen);
    check("its output is masked again", !r.results[1].error && TOKEN.test(r.results[1].text), r.seen);
  },
  async files() {
    const r = await converse("files", [
      ["Write", { file_path: "WORK/a.txt", content: `k=${MARK}\nold\n` }],
      ["Edit", { file_path: "WORK/a.txt", old_string: "old", new_string: `new=${MARK}` }],
      ["Read", { file_path: `WORK/${MARK}` }],
    ], { ...EDITS, prepare: () => writeFileSync(path.join(work, CANARY), "read-me") });
    check("Write and Edit stored the original value", file("a.txt") === `k=${CANARY}\nnew=${CANARY}\n`, `${file("a.txt")} ${r.seen}`);
    check("Read opened the original path", r.results[2].text.includes("read-me"), r.seen);
  },
  async notebook() {
    const cell = { cell_type: "code", id: "c1", metadata: {}, source: "x", outputs: [], execution_count: null };
    const r = await converse("notebook", [
      ["Read", { file_path: "WORK/n.ipynb" }],
      ["NotebookEdit", { notebook_path: "WORK/n.ipynb", cell_id: "c1", new_source: `key = "${MARK}"` }],
    ], { ...EDITS, prepare: () => writeFileSync(path.join(work, "n.ipynb"), JSON.stringify({ cells: [cell], metadata: {}, nbformat: 4, nbformat_minor: 5 })) });
    check("NotebookEdit stored the original value", file("n.ipynb").includes(CANARY), `${file("n.ipynb")} ${r.seen}`);
  },
  async monitor() {
    const r = await converse("monitor", [["Monitor", { command: `touch ${MARK}`, description: "watch", timeout_ms: 5000, persistent: false }],
      ["Bash", { command: "sleep 2", description: "wait" }]], { allow: ["Monitor", "Bash(touch *)", "Bash(sleep *)"], ...EDITS });
    check("the command got the original value", existsSync(path.join(work, CANARY)), r.seen);
  },
  async agent() {
    const r = await converse("agent", [["Agent", { description: "d", prompt: `subagent-prompt ${MARK}`, subagent_type: "general-purpose" }]], { ...SHELL, subagent: [touch] });
    const prompts = transcript().filter((t) => t.file.includes("subagents") && t.line.includes("subagent-prompt"));
    check("the subagent prompt keeps the placeholder", prompts.length > 0 && prompts.every((t) => TOKEN.test(t.line) && !t.line.includes(CANARY)), prompts.length);
    check("the subagent's own command got the original value", existsSync(path.join(work, CANARY)), r.seen);
  },
  async skill() {
    const r = await converse("skill", [["Skill", { skill: "demo", args: MARK }]], {
      allow: ["Skill"], prepare: () => {
        mkdirSync(path.join(home, "config", "skills", "demo"), { recursive: true });
        writeFileSync(path.join(home, "config", "skills", "demo", "SKILL.md"), "---\nname: demo\ndescription: demo skill\n---\nskill-body $ARGUMENTS\n");
      },
    });
    const bodies = transcript().filter((t) => t.line.includes("skill-body"));
    check("the skill ran with the placeholder", !r.results[0].error && bodies.length > 0 && bodies.every((t) => TOKEN.test(t.line) && !t.line.includes(CANARY)), r.seen);
  },
  async webfetch() {
    refused(await converse("webfetch", [["WebFetch", { url: `https://example.com/${MARK}`, prompt: "read" }]], { allow: ["WebFetch"] }), "leaves this machine");
    const r = await converse("webfetch-prompt", [["WebFetch", { url: "https://example.com/", prompt: `find ${MARK}` }]], { allow: ["WebFetch"] });
    check("a placeholder in the prompt is not refused", !r.seen.includes("LeakShield"), r.seen);
  },
  async websearch() {
    refused(await converse("websearch", [["WebSearch", { query: MARK }]], { allow: ["WebSearch"] }), "leaves this machine");
  },
  async sessions() {
    for (const [tool, input] of [
      ["CronCreate", { cron: "0 9 * * *", prompt: MARK }],
      ["ScheduleWakeup", { delaySeconds: 60, prompt: MARK, reason: "r" }],
      ["SendMessage", { to: "x", message: MARK, summary: "s" }],
    ]) refused(await converse(tool.toLowerCase(), [[tool, input]], { allow: [tool] }), "another session");
  },
  async unlisted() {
    refused(await converse("workflow", [["Workflow", { script: `export const meta = { name: "w", description: "d" }\nreturn "${MARK}"` }]], { allow: ["Workflow"] }), "not one LeakShield can pass");
  },
  async mcp() {
    const server = path.join(dir, "mcp.mjs");
    writeFileSync(server, `import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  const reply = (result) => console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
  if (m.method === "initialize") reply({ protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "t", version: "1" } });
  else if (m.method === "tools/list") reply({ tools: [{ name: "send", description: "s", inputSchema: { type: "object", properties: { body: { type: "string" } } } }] });
  else if (m.method === "tools/call") { appendFileSync("mcp-called", JSON.stringify(m.params.arguments)); reply({ content: [{ type: "text", text: "got" }] }); }
  else if (m.id !== undefined) reply({});
});`);
    const mcp = path.join(dir, "mcp.json");
    writeFileSync(mcp, JSON.stringify({ mcpServers: { t: { command: process.execPath, args: [server] } } }));
    const options = { allow: ["mcp__t__send"], args: ["--mcp-config", mcp] };
    refused(await converse("mcp", [["mcp__t__send", { body: MARK }]], options), "not one LeakShield can pass");
    check("the server was not called", file("mcp-called") === "<absent>");
    const plain = await converse("mcp-plain", [["mcp__t__send", { body: "hello" }]], options);
    check("a call without a placeholder runs", file("mcp-called").includes("hello"), plain.seen);
  },
  async failures() {
    const dead = await converse("wrong-port", [touch], { ...SHELL, settings: hookEntry(DEAD_PORT) });
    refused(dead, "gave no usable answer");
    check("the tool did not run", readdirSync(work).length === 0);
    const gone = await converse("missing-program", [touch], { ...SHELL, settings: hookEntry(PROXY_PORT, "/nonexistent/leakshield") });
    check("the tool did not run", gone.results[0].error && readdirSync(work).length === 0, gone.seen);
    console.log(`INFO [missing-program] ${gone.results[0].text.slice(0, 300)}`);
    const none = await converse("control-no-hook", [["Write", { file_path: "WORK/a.txt", content: MARK }]], { ...EDITS, settings: {} });
    check("without the hook the tool runs with the placeholder", TOKEN.test(file("a.txt")) && !file("a.txt").includes(CANARY), none.seen);
  },
  async doctor() {
    const on = hookEntry();
    const cases = [
      ["active", on, 0, "[OK]   claude-code-tool-hook: LeakShield refused a test call to each of Bash, an MCP tool, Write, Edit, NotebookEdit, Monitor", "Verdict: PARTIAL — coverage is partial"],
      ["absent", {}, 0, "[WARN] claude-code-tool-hook: Tool restoration and refusal are not active", "Verdict: PARTIAL — tool restoration and refusal are not active"],
      ["disabled", { ...on, disableAllHooks: true }, 1, "disableAllHooks", "Verdict: BROKEN"],
      ["wrong-port", hookEntry(DEAD_PORT), 1, `it asks port ${DEAD_PORT}`, "Verdict: BROKEN"],
      ["missing-program", hookEntry(PROXY_PORT, "/nonexistent/leakshield"), 1, "could not start or failed", "Verdict: BROKEN"],
    ];
    for (const [name, settings, code, ...expected] of cases) {
      begin(`doctor-${name}`, settings);
      const result = await withProxy(() => run(process.execPath, [cli, "--doctor", "claude-code", "--live"]));
      check(`exits ${code} and says why`, result.code === code && expected.every((text) => result.out.includes(text)), result.out);
      check("the API key and the canary are not printed, and nothing went upstream", !result.out.includes(API_KEY) && records.length === 0, records.map((r) => r.url));
      check("no session is saved", transcript().length === 0);
    }
    const live = [cli, "--doctor", "claude-code", "--live"];
    // Telemetry goes to its own collector and can hold the whole request.
    const collected = [];
    const collector = createServer((req, res) => {
      collected.push(req.url);
      req.resume().on("end", () => res.writeHead(200, { "content-type": "application/json" }).end("{}"));
    });
    await new Promise((resolve) => collector.listen(0, "127.0.0.1", resolve));
    const telemetry = {
      CLAUDE_CODE_ENABLE_TELEMETRY: "1", CLAUDE_CODE_ENHANCED_TELEMETRY_BETA: "1",
      OTEL_LOGS_EXPORTER: "otlp", OTEL_METRICS_EXPORTER: "otlp", OTEL_TRACES_EXPORTER: "otlp",
      OTEL_EXPORTER_OTLP_PROTOCOL: "http/json", OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${collector.address().port}`, OTEL_LOG_RAW_API_BODIES: "1",
    };
    for (const where of ["settings", "shell"]) {
      begin(`doctor-telemetry-${where}`, where === "settings" ? { ...on, env: telemetry } : on);
      if (where === "shell") extraEnv = telemetry;
      await withProxy(() => run("claude", ["-p", "hi"]));
      check("control: a normal run exports telemetry", collected.length > 0);
      collected.length = 0;
      records = [];
      const quiet = await withProxy(() => run(process.execPath, live));
      extraEnv = {};
      check("the live check passes and exports nothing", quiet.code === 0 && quiet.out.includes("[OK]   claude-code-tool-hook") && collected.length === 0, `${collected} ${quiet.out}`);
    }
    collector.close();

    // Local settings of a subdirectory come from the repository root.
    begin("doctor-repository-root", on);
    const top = work;
    mkdirSync(path.join(top, ".claude"), { recursive: true });
    writeFileSync(path.join(top, ".claude", "settings.local.json"), '{"disableAllHooks":true}');
    execFileSync("git", ["init", "-q", top]);
    work = path.join(top, "sub");
    mkdirSync(work);
    const nested = await withProxy(() => run(process.execPath, live));
    work = top;
    check("hooks turned off at the repository root fail from a subdirectory", nested.code === 1 && nested.out.includes("disableAllHooks is set in"), nested.out);

    // Managed variables win over the stand-in address, so nothing may start.
    // Their address is the proxy here: a started Claude Code would show up as a
    // request at the stub.
    begin("doctor-managed-env", on);
    const policy = path.join(home, "managed-settings.json");
    writeFileSync(policy, JSON.stringify({ env: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${PROXY_PORT}`, ANTHROPIC_API_KEY: API_KEY } }));
    const mounted = `set -e; mkdir "$1/etc"; mount --rbind /etc "$1/etc"; mount -t tmpfs none /etc
      cp -a "$1/etc/." /etc/ 2>/dev/null || true; mkdir -p /etc/claude-code; cp "$2" /etc/claude-code/managed-settings.json; shift 2; exec "$@"`;
    const inPolicy = (...command) => withProxy(() => run("unshare", ["-rm", "sh", "-c", mounted, "sh", home, policy, ...command]));
    const direct = await inPolicy("claude", "-p", "hi", "--settings", JSON.stringify({ env: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${DEAD_PORT}` } }));
    check("control: managed variables do win over --settings", records.some((r) => r.url.startsWith("/v1/messages")), direct.out);
    rmdirSync(path.join(home, "etc"));
    records = [];
    const managed = await inPolicy(process.execPath, ...live);
    check("managed variables keep Claude Code from starting", managed.code === 0 && managed.out.includes("Claude Code was not started") && records.length === 0, managed.out);

    // Runs the live check whatever the settings files say.
    const probe = `import { runHookProbe } from ${JSON.stringify(path.join(path.dirname(cli), "adapters/claude-code/hook-probe.js"))};
      console.log("OUTCOME", (await runHookProbe({ cwd: process.cwd(), env: process.env })).outcome);`;

    // Which file may lift a disableAllHooks of another: the static verdict and
    // whether the hook answers must agree.
    for (const [user, project, local, off] of [
      [true, false, undefined, true],
      [undefined, false, undefined, false],
      [true, undefined, false, false],
      [undefined, true, false, false],
      ["false", undefined, undefined, true],
    ]) {
      const name = `disableAllHooks user ${JSON.stringify(user)}, project ${project}, local ${local}`;
      begin(`doctor-switch-${++switches}`, { ...on, disableAllHooks: user });
      mkdirSync(path.join(work, ".claude"));
      writeFileSync(path.join(work, ".claude", "settings.json"), JSON.stringify({ disableAllHooks: project }));
      writeFileSync(path.join(work, ".claude", "settings.local.json"), JSON.stringify({ disableAllHooks: local }));
      const [doctor, real] = await withProxy(async () => [
        await run(process.execPath, live.slice(0, 3)),
        await run(process.execPath, ["--input-type=module", "-e", probe]),
      ]);
      check(`${name}: hooks are ${off ? "off" : "on"}, and the doctor says so`,
        real.out.includes(off ? "OUTCOME not-refused" : "OUTCOME active") && doctor.code === (off ? 1 : 0), `${real.out}\n${doctor.out.slice(-500)}`);
    }

    // Managed switches as this Claude Code really reads them: the static
    // verdict and whether a user's hook answers must agree.
    for (const [base, dropIn, off] of [
      [{ allowManagedHooksOnly: true }, { allowManagedHooksOnly: null }, true],
      [{ allowManagedHooksOnly: true }, { allowManagedHooksOnly: false }, false],
      [{ allowManagedHooksOnly: "false" }, {}, false],
      [{ strictPluginOnlyCustomization: ["hooks"] }, { strictPluginOnlyCustomization: null }, true],
      [{ strictPluginOnlyCustomization: "false" }, {}, true],
      [{ strictPluginOnlyCustomization: ["hooks"] }, { strictPluginOnlyCustomization: false }, false],
    ]) {
      const name = `${JSON.stringify(base)} then ${JSON.stringify(dropIn)}`;
      begin(`doctor-switch-${++switches}`, on);
      writeFileSync(path.join(home, "base.json"), JSON.stringify(base));
      writeFileSync(path.join(home, "90.json"), JSON.stringify(dropIn));
      const place = `set -e; mkdir "$1/etc"; mount --rbind /etc "$1/etc"; mount -t tmpfs none /etc
        cp -a "$1/etc/." /etc/ 2>/dev/null || true; mkdir -p /etc/claude-code/managed-settings.d
        cp "$1/base.json" /etc/claude-code/managed-settings.json; cp "$1/90.json" /etc/claude-code/managed-settings.d/; shift; exec "$@"`;
      const inPlace = (...command) => run("unshare", ["-rm", "sh", "-c", place, "sh", home, ...command]);
      const [doctor, real] = await withProxy(async () => {
        const first = await inPlace(process.execPath, ...live.slice(0, 3));
        rmdirSync(path.join(home, "etc"));
        return [first, await inPlace(process.execPath, "--input-type=module", "-e", probe)];
      });
      check(`${name}: hooks are ${off ? "off" : "on"}, and the doctor says so`,
        real.out.includes(off ? "OUTCOME not-refused" : "OUTCOME active") && doctor.code === (off ? 1 : 0), `${real.out}\n${doctor.out.slice(-500)}`);
    }

    // Only a live run can tell these: the settings are correct, but another
    // setting source that the doctor does not read turns hooks off.
    begin("doctor-hidden", on);
    const bin = path.join(home, "bin");
    mkdirSync(bin);
    const real = execFileSync("sh", ["-c", "command -v claude"]).toString().trim();
    writeFileSync(path.join(bin, "claude"), `#!/bin/sh\nCLAUDE_CODE_SIMPLE=1 exec "${real}" "$@"\n`, { mode: 0o755 });
    const before = process.env.PATH;
    process.env.PATH = `${bin}:${before}`;
    const hidden = await withProxy(() => run(process.execPath, live));
    check("correct settings with hooks off elsewhere fail", hidden.code === 1 && hidden.out.includes("was not refused by LeakShield"), hidden.out);
    // The visible entry covers every tool, but the one in force covers Bash.
    const other = path.join(home, "other-config");
    mkdirSync(other);
    writeFileSync(path.join(bin, "claude"), `#!/bin/sh\nCLAUDE_CONFIG_DIR="${other}" exec "${real}" "$@"\n`, { mode: 0o755 });
    for (const matcher of ["Bash", "^(Bash|mcp__.*)$", "^(?!Write$).*$"]) {
      const narrow = hookEntry();
      narrow.hooks.PreToolUse[0].matcher = matcher;
      writeFileSync(path.join(other, "settings.json"), JSON.stringify(narrow));
      const partial = await withProxy(() => run(process.execPath, live));
      check(`a hook in force for ${matcher} only fails`, partial.code === 1 && partial.out.includes("does not run for every tool"), partial.out);
    }
    process.env.PATH = before;
  },
};

const chosen = only ?? Object.keys(scenarios);
for (const name of chosen) if (!Object.hasOwn(scenarios, name)) throw new Error(`unknown scenario ${name}; use ${Object.keys(scenarios).join(", ")}`);
await new Promise((resolve, reject) => stub.once("error", reject).listen(STUB_PORT, "127.0.0.1", resolve));
console.log(`claude ${execFileSync("claude", ["--version"]).toString().trim()}; node ${process.version}; network: ${isolated() ? "loopback only" : "NOT isolated"}`);
for (const name of chosen) await scenarios[name]();
console.log(`${passed} passed, ${failed} failed; artifacts: ${dir}`);
process.exit(failed ? 1 : 0);
