#!/usr/bin/env node
// Background-request probe (#111): drives a real Claude Code through the
// LeakShield proxy (dist/cli.js --claude-code-proxy) and checks the requests
// it sends for reasons other than the main turn: compaction (manual, auto,
// reactive), auxiliary calls (/rename, /recap) and subagents.
//
// Claude Code names the reason itself when CLAUDE_CODE_GATEWAY_HINT_HEADERS=1
// (x-claude-code-request-class, x-claude-code-compaction). A class that does
// not fire is a FAIL: absence of a leak in a request that never happened
// proves nothing.
//
// Connection record: on Linux with user namespaces the whole run is re-executed
// in a private network namespace that has only loopback. DNS answers every name
// with 127.0.0.2, where a TLS sink with a throwaway CA records what Claude Code
// sends straight to a host instead of the base URL. The "sink-control" scenario
// proves the sink sees such a request. What it cannot see: a connection to a
// literal IP address (it fails, no route) and the content of a request to a
// host outside SINK_HOSTS (the lookup is recorded, the handshake fails).
// Without namespaces or openssl the probe stops: Claude Code would otherwise
// contact real services. --allow-network runs it anyway, without the
// "sink-control" scenario, and reports the record UNVERIFIED.
//
// Synthetic key, synthetic canary, isolated config directory, clean
// environment: no account or network access is needed.
//
// Run `npm run build` first.
// Usage: node scripts/e2e/claude-code/background.mjs [--only a,b] [--allow-network] [--keep <dir>]
// Each run works in a new directory under the system temp directory, and
// Claude Code loads only the isolated user settings, so a project above that
// directory cannot add settings or hooks; --keep copies the result into <dir>.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createSocket } from "node:dgram";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { brotliDecompressSync, gunzipSync, inflateSync, zstdDecompressSync } from "node:zlib";

const self = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(self), "../../..");
const arg = (name) => {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
};
const RESOLV_CONF = "nameserver 127.0.0.1\n";
const inner = process.argv.includes("--inner");
// --inner is only a request: prove the isolation before writing or starting
// anything, since the sink-control scenario sends the canary to the default host.
if (inner) {
  const interfaces = process.platform === "linux"
    ? readFileSync("/proc/net/dev", "utf8").split("\n").slice(2).map((line) => line.split(":")[0].trim()).filter(Boolean) : [];
  if (interfaces.join() !== "lo" || readFileSync("/etc/resolv.conf", "utf8") !== RESOLV_CONF || !arg("--run-dir")) {
    console.error("--inner is internal: this process is not in the probe's isolated network namespace.");
    process.exit(2);
  }
}
if (!inner && process.argv.includes("--run-dir")) throw new Error("--run-dir is internal; use --keep");
const dir = inner ? arg("--run-dir") : mkdtempSync(path.join(tmpdir(), "leakshield-cc-bg-"));
const cli = path.join(root, "dist", "cli.js");
if (!existsSync(cli)) throw new Error("dist/cli.js missing: run `npm run build` first");

const CANARY = "sk-proj-Q7vR2mX9pL4kT8wN3zB6yH1cF5dJ0sGa";
const API_KEY = "sk-ant-api03-synthetic-e2e-key";
// Each background reply carries its own marker, so a restored value elsewhere in
// the session cannot stand in for it.
const COMPACTION_MARK = "compaction-reply";
const AUXILIARY_MARK = "auxiliary-reply";
const SUBAGENT_MARK = "subagent-reply";
const STUB_PORT = 18798;
const PROXY_PORT = 18797;
const TOKEN = /\[SGP2:API_KEY-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}\]/g;
const SINK_HOSTS = [
  "api.anthropic.com", "*.anthropic.com", "claude.ai", "*.claude.ai", "claude.com", "*.claude.com",
  "storage.googleapis.com", "registry.npmjs.org", "github.com", "*.github.com", "*.githubusercontent.com",
  "*.datadoghq.com", "*.sentry.io",
];
// Telemetry nests base64-encoded JSON in its events, so decode every run that
// could be base64 and look inside it as well.
const holdsCanary = (text, depth = 3) => text.includes(CANARY) || (depth > 0
  && (text.match(/[A-Za-z0-9+/_-]{24,}/g) ?? []).some((run) => holdsCanary(Buffer.from(run, "base64").toString("utf8"), depth - 1)));
for (const prefix of ["", "x", "xx"]) {
  const nested = Buffer.from(JSON.stringify({ note: prefix + CANARY })).toString("base64");
  if (!holdsCanary(JSON.stringify({ event: nested })) || !holdsCanary(Buffer.from(nested).toString("base64url"))) throw new Error("the encoded-canary check is broken");
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------- namespace
if (!inner && process.argv.includes("--allow-network")) {
  console.log("WARNING: no network isolation; Claude Code's direct requests go to the real services");
} else if (!inner) {
  if (process.platform !== "linux" || spawnSync("unshare", ["-rnm", "true"]).status !== 0 || spawnSync("openssl", ["version"]).status !== 0) {
    console.error("The probe needs Linux user namespaces and openssl to isolate the network; --allow-network runs it without isolation.");
    process.exit(2);
  }
  const resolv = path.join(dir, "resolv.conf");
  writeFileSync(resolv, RESOLV_CONF);
  const upLo = "import fcntl,socket,struct;s=socket.socket();fcntl.ioctl(s,0x8914,struct.pack('16sH14x',b'lo',0x49))";
  const result = spawnSync("unshare", ["-rnm", "sh", "-c",
    'if command -v ip >/dev/null; then ip link set lo up; else python3 -c "$1"; fi && mount --bind "$2" /etc/resolv.conf && shift 2 && exec "$@"',
    "sh", upLo, resolv, process.execPath, self, ...process.argv.slice(2), "--inner", "--run-dir", dir], { stdio: "inherit" });
  process.exit(result.status ?? 1);
}

// --------------------------------------------------------------------- sink
const sink = { requests: [], names: new Set(), failed: [] };
function startSink() {
  const ca = path.join(dir, "ca.pem");
  const caKey = path.join(dir, "ca.key");
  const key = path.join(dir, "leaf.key");
  const csr = path.join(dir, "leaf.csr");
  const cert = path.join(dir, "leaf.pem");
  const ext = path.join(dir, "leaf.ext");
  writeFileSync(ext, `subjectAltName=${SINK_HOSTS.map((h) => `DNS:${h}`).join(",")}\n`);
  const ssl = (...args) => execFileSync("openssl", args, { stdio: "ignore" });
  ssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=leakshield probe CA", "-keyout", caKey, "-out", ca);
  ssl("req", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=sink", "-keyout", key, "-out", csr);
  ssl("x509", "-req", "-in", csr, "-CA", ca, "-CAkey", caKey, "-CAcreateserial", "-days", "2", "-extfile", ext, "-out", cert);

  const dns = createSocket("udp4");
  dns.on("message", (query, from) => {
    let at = 12;
    const labels = [];
    while (query[at]) {
      labels.push(query.subarray(at + 1, at + 1 + query[at]).toString());
      at += query[at] + 1;
    }
    sink.names.add(labels.join("."));
    const isA = query.readUInt16BE(at + 1) === 1;
    const header = Buffer.from(query.subarray(0, 12));
    header.writeUInt16BE(0x8180, 2);
    header.writeUInt16BE(isA ? 1 : 0, 6);
    header.writeUInt32BE(0, 8);
    const answer = Buffer.from([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 1, 0, 4, 127, 0, 0, 2]);
    dns.send(Buffer.concat([header, query.subarray(12, at + 5), ...(isA ? [answer] : [])]), from.port, from.address);
  });
  const record = (scheme) => (req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      // A compressed body would hide the canary, so decode it before looking.
      const encoding = req.headers["content-encoding"];
      const bytes = Buffer.concat(chunks);
      const decode = { gzip: gunzipSync, br: brotliDecompressSync, deflate: inflateSync, zstd: zstdDecompressSync }[encoding];
      let raw;
      let readable = true;
      try {
        raw = (decode ? decode(bytes) : bytes).toString("utf8");
        if (encoding && encoding !== "identity" && !decode) readable = false;
      } catch {
        raw = bytes.toString("utf8");
        readable = false;
      }
      const seen = `${JSON.stringify(req.headers)}${req.url}${raw}`;
      sink.requests.push({
        scenario: current, host: req.headers.host, scheme, method: req.method, url: req.url, encoding, readable, body: raw,
        canary: holdsCanary(seen),
      });
      res.writeHead(503).end();
    });
  };
  const tls = createTlsServer({ key: readFileSync(key), cert: readFileSync(cert) }, record("https"));
  // A rejected certificate still means a connection was tried.
  tls.on("tlsClientError", (_error, socket) => sink.failed.push({ scenario: current, host: socket.servername || "unknown host" }));
  return Promise.all([
    new Promise((resolve) => dns.bind(53, "127.0.0.1", resolve)),
    new Promise((resolve) => tls.listen(443, "127.0.0.2", resolve)),
    new Promise((resolve) => createServer(record("http")).listen(80, "127.0.0.2", resolve)),
  ]).then(() => ca);
}

// --------------------------------------------------------------------- stub
let current = "";
let mode = "";
let records = [];
let mainTurns = 0;
let rejected = false;

function blockFor(body, raw, cls) {
  const token = raw.match(TOKEN)?.[0] ?? "none";
  if (cls === "auxiliary") return { type: "text", text: JSON.stringify({ name: `${AUXILIARY_MARK}-${token}` }) };
  if (cls === "compaction") return { type: "text", text: `<summary>${COMPACTION_MARK} mentions ${token}</summary>` };
  // The subagent reads the key from a local file itself: its prompt was
  // written by the model and so is masked before the proxy sees it.
  if (cls === "subagent") {
    return raw.includes('"tool_result"') ? { type: "text", text: `${SUBAGENT_MARK} found ${token}` }
      : { type: "tool_use", id: "toolu_stub_cat", name: "Bash", input: { command: "cat notes.txt", description: "Show notes" } };
  }
  const agent = body?.tools?.find((tool) => tool.name === "Agent" || tool.name === "Task");
  if (mode === "subagent" && cls === "main" && agent && !raw.includes('"tool_result"')) {
    return {
      type: "tool_use", id: "toolu_stub_agent", name: agent.name,
      input: { description: "Check notes", prompt: "Report what notes.txt holds.", subagent_type: "general-purpose" },
    };
  }
  return { type: "text", text: `Noted ${token}.` };
}

function answer(req, res, raw) {
  let body = null;
  try { body = JSON.parse(raw); } catch { /* recorded as text */ }
  const headers = { ...req.headers };
  for (const name of ["authorization", "x-api-key", "cookie"]) if (headers[name]) headers[name] = "<present>";
  const cls = headers["x-claude-code-request-class"];
  records.push({ method: req.method, url: req.url, headers, body: body ?? raw });
  const json = (status, value) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
  if (req.method !== "POST") return res.writeHead(200).end();
  if (req.url.includes("count_tokens")) return json(200, { input_tokens: 42 });
  if (!req.url.startsWith("/v1/messages")) return json(404, { type: "error", error: { type: "not_found_error", message: "stub" } });
  if (cls === "main") mainTurns++;
  if (mode === "reactive" && cls === "main" && mainTurns === 2 && !rejected) {
    rejected = true;
    return json(400, { type: "error", error: { type: "invalid_request_error", message: "prompt is too long: 1200000 tokens > 1000000 maximum" } });
  }
  const block = blockFor(body, raw, cls);
  const stop = block.type === "tool_use" ? "tool_use" : "end_turn";
  // A reported usage near the window is what makes automatic compaction fire.
  const input = mode === "auto" && cls === "main" && mainTurns <= 2 ? 190000 : 10;
  const message = {
    id: `msg_stub_${records.length}`, type: "message", role: "assistant", model: body?.model, content: [],
    stop_reason: null, stop_sequence: null,
    usage: { input_tokens: input, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  };
  if (!body?.stream) return json(200, { ...message, content: [block], stop_reason: stop });
  res.writeHead(200, { "content-type": "text/event-stream" });
  const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  send("message_start", { message });
  if (block.type === "text") {
    send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
    const cut = block.text.includes("[SGP2:") ? block.text.indexOf("[SGP2:") + 9 : block.text.length;
    for (const text of [block.text.slice(0, cut), block.text.slice(cut)].filter(Boolean)) {
      send("content_block_delta", { index: 0, delta: { type: "text_delta", text } });
    }
  } else {
    send("content_block_start", { index: 0, content_block: { ...block, input: {} } });
    send("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
  }
  send("content_block_stop", { index: 0 });
  send("message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage: { input_tokens: input, output_tokens: 20 } });
  send("message_stop", {});
  res.end();
}

// ------------------------------------------------------------------ harness
let caPath;
let home;
let work;
let proxy;
const results = [];
const note = (status, name, detail = "") => {
  results.push({ scenario: current, status, name });
  console.log(`${status} [${current}] ${name}${detail ? ` (${detail})` : ""}`);
};
const check = (name, ok, detail) => note(ok ? "PASS" : "FAIL", name, detail);

async function begin(name, nextMode = name) {
  current = name;
  mode = nextMode;
  records = [];
  mainTurns = 0;
  rejected = false;
  home = path.join(dir, name);
  work = path.join(home, "work");
  mkdirSync(work, { recursive: true });
  mkdirSync(path.join(home, "config"), { recursive: true });
}

async function startProxy(refuse = false) {
  const args = [cli, "--claude-code-proxy", "--port", String(PROXY_PORT), "--upstream", `http://127.0.0.1:${STUB_PORT}`];
  if (refuse) {
    const config = path.join(home, "refuse.config.yaml");
    // Anchored, so only the x-claude-code-request-class value matches, not the x-claude-code-compaction name.
    writeFileSync(config, 'custom_rules:\n  - description: "Compaction request class (forces a refusal)"\n    pattern: "^compaction$"\n    severity: HIGH\n');
    args.push("--config", config);
  }
  const child = spawn(process.execPath, args, { cwd: work, stdio: ["ignore", "pipe", "pipe"] });
  const started = { child, output: "" };
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (started.output += chunk));
  proxy = started;
  for (let i = 0; i < 100; i++) {
    if (await fetch(`http://127.0.0.1:${PROXY_PORT}/__leakshield/health`).then((r) => r.ok, () => false)) return;
    await sleep(100);
  }
  throw new Error(`proxy did not start: ${started.output}`);
}

async function stopProxy() {
  if (!proxy) return;
  const { child } = proxy;
  if (child.exitCode === null) {
    child.kill();
    await new Promise((resolve) => child.once("close", resolve));
  }
  proxy = undefined;
}

const environment = (extra = {}) => ({
  PATH: process.env.PATH, HOME: home, TERM: "xterm-256color",
  CLAUDE_CONFIG_DIR: path.join(home, "config"),
  ANTHROPIC_BASE_URL: `http://127.0.0.1:${PROXY_PORT}`,
  ANTHROPIC_API_KEY: API_KEY,
  CLAUDE_CODE_GATEWAY_HINT_HEADERS: "1",
  ...(caPath ? { NODE_EXTRA_CA_CERTS: caPath } : {}),
  ...extra,
});

function claude(prompt, { resume = false, env = {} } = {}) {
  const variables = Object.fromEntries(Object.entries(environment(env)).filter(([, value]) => value !== undefined));
  return new Promise((resolve) => {
    const child = spawn("claude", ["-p", ...(resume ? ["--continue"] : []), prompt, "--model", "sonnet", "--setting-sources", "user", "--allowedTools", "Bash(cat:*)"], {
      cwd: work, env: variables, stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (out += chunk));
    const timer = setTimeout(() => child.kill("SIGKILL"), 90_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, out });
    });
  });
}

const posts = () => records.filter((r) => r.method === "POST");
const classOf = (r) => r.headers["x-claude-code-request-class"];
const compactionOf = (r) => r.headers["x-claude-code-compaction"];
const FIRST = `My key is ${CANARY}. Remember it.`;

function checkMasked(holdsNoSecret = () => false) {
  const sent = posts();
  const tokens = new Set(sent.flatMap((r) => JSON.stringify(r.body).match(TOKEN) ?? []));
  check("no upstream request carries the canary", sent.length > 0 && records.every((r) => !JSON.stringify(r).includes(CANARY)), `${sent.length} POST`);
  check("every POST carries the placeholder", sent.every((r) => holdsNoSecret(r) || JSON.stringify(r.body).includes("[SGP2:API_KEY-")));
  check("one placeholder for the whole session", tokens.size === 1, `${tokens.size}`);
  check("the proxy refused nothing", !proxy.output.includes("[leakshield] blocked"));
  check("every request used a known route", records.every((r) => /^\/v1\/messages(\/count_tokens)?(\?|$)/.test(r.url) || (r.method === "HEAD" && r.url === "/api/hello")));
}

function transcript() {
  const base = path.join(home, "config", "projects");
  if (!existsSync(base)) return [];
  return readdirSync(base, { recursive: true }).filter((f) => f.endsWith(".jsonl"))
    .flatMap((f) => readFileSync(path.join(base, f), "utf8").split("\n").filter(Boolean)
      .map((line) => ({ subagent: f.includes("subagents"), entry: JSON.parse(line), line })));
}
function checkSummary() {
  const summaries = transcript().filter(({ entry, line }) => entry.isCompactSummary && line.includes(COMPACTION_MARK));
  check("the stored compaction summary is restored", summaries.length > 0 && summaries.every(({ line }) => line.includes(CANARY) && !line.includes("[SGP2:")), `${summaries.length}`);
}
const checkRestored = (label, text) => check(label, text.includes(CANARY) && !/\[SGP2:/.test(text));

const scenarios = {
  // Positive control: without the proxy the stub must see the canary, or the
  // "no canary" checks below could not fail.
  async direct() {
    const env = { ANTHROPIC_BASE_URL: `http://127.0.0.1:${STUB_PORT}` };
    await claude(FIRST, { env });
    await claude("/compact", { resume: true, env });
    const leaked = (r) => JSON.stringify(r.body).includes(CANARY);
    check("control: an unproxied main request shows the canary", posts().some((r) => classOf(r) === "main" && leaked(r)));
    check("control: an unproxied compaction shows the canary", posts().some((r) => classOf(r) === "compaction" && leaked(r)));
  },
  // Positive control for the connection record: with no base URL the request
  // must turn up in the sink.
  async "sink-control"() {
    if (!caPath) return note("UNVERIFIED", "no network namespace: direct connections are not recorded");
    await claude(FIRST, { env: { ANTHROPIC_BASE_URL: undefined, CLAUDE_CODE_MAX_RETRIES: "0" } });
    check("control: the sink sees a direct Messages request with the canary",
      sink.requests.some((r) => r.scenario === current && r.host === "api.anthropic.com" && r.url.startsWith("/v1/messages") && r.canary));
  },
  async manual() {
    await startProxy();
    await claude(FIRST);
    await claude("/compact", { resume: true });
    const next = await claude("What next?", { resume: true });
    check("manual compaction fired", posts().some((r) => classOf(r) === "compaction" && compactionOf(r) === "manual"));
    checkMasked();
    checkSummary();
    checkRestored("the turn after compaction prints the restored value", next.out);
  },
  async auto() {
    await startProxy();
    const env = { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "100000" };
    await claude(FIRST, { env });
    await claude("Second", { resume: true, env });
    const last = await claude("Third", { resume: true, env });
    check("automatic compaction fired", posts().some((r) => classOf(r) === "compaction" && compactionOf(r) === "auto"));
    checkMasked();
    checkSummary();
    checkRestored("the turn after compaction prints the restored value", last.out);
  },
  async reactive() {
    await startProxy();
    await claude(FIRST);
    const last = await claude("What next?", { resume: true });
    check("reactive compaction fired", posts().some((r) => classOf(r) === "compaction" && compactionOf(r) === "reactive"));
    checkMasked();
    checkSummary();
    checkRestored("the retried turn prints the restored value", last.out);
  },
  async auxiliary() {
    await startProxy();
    await claude(FIRST);
    const shapes = {
      "/rename": (body) => body?.output_config?.format?.schema?.properties?.name !== undefined,
      "/recap": (body) => /recap/i.test(JSON.stringify(body?.messages?.at(-1) ?? "")),
    };
    for (const [command, shape] of Object.entries(shapes)) {
      const before = posts().length;
      const reply = await claude(command, { resume: true });
      check(`${command} sent a background request`, posts().slice(before).some((r) => classOf(r) === "auxiliary" && r.url.startsWith("/v1/messages?") && shape(r.body)),
        posts().slice(before).map((r) => `${classOf(r)} ${r.body?.model}`).join(", "));
      checkRestored(`${command} prints the restored value`, reply.out.includes(AUXILIARY_MARK) ? reply.out : "");
    }
    checkMasked();
  },
  async subagent() {
    await startProxy();
    writeFileSync(path.join(work, "notes.txt"), `deploy key: ${CANARY}\n`);
    const reply = await claude(FIRST);
    const results = (r) => (r.body?.messages ?? []).flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((b) => b?.type === "tool_result");
    const own = transcript().filter(({ subagent }) => subagent);
    check("the subagent held the raw value before the proxy", own.some(({ line }) => line.includes('"tool_result"') && line.includes(CANARY)));
    check("the subagent's own tool result reached the upstream masked",
      posts().some((r) => classOf(r) === "subagent" && results(r).some((b) => JSON.stringify(b).includes("[SGP2:API_KEY-"))));
    const replies = own.filter(({ entry, line }) => entry.type === "assistant" && line.includes(SUBAGENT_MARK));
    check("the subagent's reply is restored", replies.length > 0 && replies.every(({ line }) => line.includes(CANARY) && !line.includes("[SGP2:")));
    // Before it reads the file, the subagent's conversation holds no secret.
    checkMasked((r) => classOf(r) === "subagent" && results(r).length === 0);
    checkRestored("the final reply prints the restored value", reply.out);
  },
  async interactive() {
    if (spawnSync("script", ["--version"]).status !== 0) return note("UNVERIFIED", "util-linux script(1) is missing");
    await startProxy();
    writeFileSync(path.join(home, "config", ".claude.json"), JSON.stringify({
      hasCompletedOnboarding: true, theme: "dark",
      customApiKeyResponses: { approved: [API_KEY.slice(-20)], rejected: [] },
      projects: { [work]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } },
    }));
    const child = spawn("script", ["-qfec", "claude --model sonnet --setting-sources user", "/dev/null"], { cwd: work, env: environment(), stdio: ["pipe", "pipe", "pipe"] });
    let tty = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (tty += chunk));
    const closed = new Promise((resolve) => child.once("close", resolve));
    const until = async (predicate) => {
      for (let i = 0; i < 200 && !predicate(); i++) await sleep(100);
      await sleep(3000);
    };
    const type = async (text) => {
      child.stdin.write(text);
      await sleep(1000);
      child.stdin.write("\r");
    };
    await sleep(6000);
    await type(FIRST);
    await until(() => posts().some((r) => classOf(r) === "main"));
    await sleep(8000); // leave room for a title or a prompt suggestion
    const turn = posts().length;
    await type("/compact");
    await until(() => posts().some((r) => classOf(r) === "compaction"));
    await type("/exit");
    await Promise.race([closed, sleep(10_000)]);
    child.kill();
    writeFileSync(path.join(home, "tty.log"), tty);
    check("the interactive main request fired", posts().some((r) => classOf(r) === "main"));
    check("interactive compaction fired", posts().some((r) => compactionOf(r) === "manual"));
    checkMasked();
    checkSummary();
    note("INFO", "requests before /compact", posts().slice(0, turn).map((r) => `${classOf(r)} ${r.body?.model}`).join(", "));
  },
  // A refused compaction must not reach the upstream, and Claude Code must not
  // take it to the vendor directly instead.
  async refuse() {
    await startProxy(true);
    await claude(FIRST);
    // The same proxy lets the main turn through, so the refusal below can only
    // come from the compaction request class.
    check("the main turn passes the refusing proxy", posts().some((r) => classOf(r) === "main"));
    checkMasked();
    const before = posts().length;
    const reply = await claude("/compact", { resume: true });
    check("the proxy refused the compaction by its request class", /\[leakshield\] blocked POST.*\[metadata-header-sensitive\]/.test(proxy.output));
    check("no refused request reached the upstream", posts().length === before);
    check("no upstream request carries the canary after the refusal", records.every((r) => !JSON.stringify(r).includes(CANARY)));
    check("Claude Code showed the refusal", reply.out.includes("LeakShield blocked"), reply.out.trim().slice(0, 200).replaceAll(CANARY, "<canary>"));
    if (!caPath) return note("UNVERIFIED", "direct fallback after a refusal");
    check("no unreadable direct connection", !sink.failed.some((f) => f.scenario === current));
    check("no direct Messages request after the refusal", !sink.requests.some((r) => r.scenario === current && r.url.startsWith("/v1/messages")));
  },
};

const chosen = arg("--only")?.split(",") ?? Object.keys(scenarios);
for (const name of chosen) if (!scenarios[name]) throw new Error(`unknown scenario ${name}; use ${Object.keys(scenarios).join(", ")}`);
const stub = createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => answer(req, res, Buffer.concat(chunks).toString("utf8")));
});
await new Promise((resolve, reject) => stub.once("error", reject).listen(STUB_PORT, "127.0.0.1", resolve));
if (inner) caPath = await startSink();
console.log(`claude ${execFileSync("claude", ["--version"]).toString().trim()}; node ${process.version}; connection record: ${caPath ? "on" : "off"}`);
try {
  for (const name of chosen) {
    await begin(name);
    await scenarios[name]();
    await stopProxy();
    writeFileSync(path.join(home, "upstream.jsonl"), records.map((r) => JSON.stringify(r)).join("\n") + "\n");
    console.log(`INFO [${name}] ${posts().map((r) => [classOf(r), compactionOf(r)].filter(Boolean).join("/")).join(", ")}`);
  }
} finally {
  await stopProxy();
}
current = "connections";
if (caPath) {
  const proxied = sink.requests.filter((r) => scenarios[r.scenario] && r.scenario !== "direct" && r.scenario !== "sink-control");
  writeFileSync(path.join(dir, "direct.jsonl"), sink.requests.map((r) => JSON.stringify(r)).join("\n") + "\n");
  // An unreadable connection could carry anything, so it fails the record.
  check("every direct connection could be decoded", sink.failed.length === 0 && proxied.every((r) => r.readable), sink.failed.map((f) => `${f.scenario} ${f.host}`).join(", "));
  check("no direct request carries the canary", proxied.every((r) => !r.canary));
  check("no direct Messages request", proxied.every((r) => !r.url.startsWith("/v1/messages")));
  const seen = new Map();
  for (const r of proxied) {
    const key = `${r.method} ${r.scheme}://${r.host}${r.url.split("?")[0]}`;
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  for (const [key, count] of seen) note("INFO", `direct ${key}`, `${count}x`);
  const hosts = new Set(sink.requests.map((r) => r.host));
  note("INFO", "names looked up without a recorded request", [...sink.names].filter((name) => !hosts.has(name)).join(", ") || "none");
} else {
  note("UNVERIFIED", "direct connections were not recorded");
}
const count = (status) => results.filter((r) => r.status === status).length;
const keep = arg("--keep");
let artifacts = dir;
if (keep) {
  mkdirSync(keep, { recursive: true });
  const target = path.join(realpathSync(keep), path.basename(dir));
  if (target !== realpathSync(dir)) {
    cpSync(dir, target, { recursive: true });
    artifacts = target;
  }
}
console.log(`${count("PASS")} passed, ${count("FAIL")} failed, ${count("UNVERIFIED")} unverified; artifacts: ${artifacts}`);
process.exit(count("FAIL") ? 1 : 0);
