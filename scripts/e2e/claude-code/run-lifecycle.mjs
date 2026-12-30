#!/usr/bin/env node
// #145. Build first. Only synthetic data, in a Linux loopback-only namespace.
// stdout is the evidence stream. Never log a request, transcript or credential.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../../../dist/cli.js", import.meta.url));
const keys = ["sk-proj-Q7vR2mX9pL4kT8wN3zB6yH1cF5dJ0sGa", "sk-proj-V9bK4qF6zN2mT8rY3pA5jH7sD1xL0wCe"];
const token = /\[SGP2:API_KEY-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}\]/;
const stub = "http://127.0.0.1:18798";
const proxy = "http://127.0.0.1:18797";
const summary = "lifecycle-summary";
const marker = "Lifecycle key: ";
const hits = (raw) => keys.reduce((n, k) => n + raw.split(k).length - 1, 0);
const masked = (rows) => {
  assert(rows.length > 0, "no upstream capture");
  assert(rows.every(r => r.hits === 0), "raw canary reached upstream");
};
function observe(raw, headers) {
  return {
    hits: hits(raw),
    cls: headers["x-claude-code-request-class"],
    session: headers["x-claude-code-session-id"],
    carried: raw.includes(summary),
    prompt: raw.includes(marker),
    value: raw.match(token)?.[0],
  };
}

function reply(res, body, text, id) {
  const message = {
    id: "msg_lifecycle_" + id, type: "message", role: "assistant", model: body.model,
    content: [], stop_reason: null, stop_sequence: null,
    usage: { input_tokens: 15, output_tokens: 8, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  };
  if (!body.stream) return json(res, 200, { ...message, content: [{ type: "text", text }], stop_reason: "end_turn" });
  res.writeHead(200, { "content-type": "text/event-stream" });
  const send = (type, data) => res.write("event: " + type + "\ndata: " + JSON.stringify({ type, ...data }) + "\n\n");
  send("message_start", { message });
  send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
  send("content_block_delta", { index: 0, delta: { type: "text_delta", text } });
  send("content_block_stop", { index: 0 });
  send("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: message.usage });
  send("message_stop", {});
  res.end();
}
function json(res, status, data) {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));
}

function recorder() {
  const all = [];
  let current;
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString();
      const row = observe(raw, req.headers);
      all.push(row);
      const path = new URL(req.url, stub).pathname;
      if (req.headers["content-encoding"] && req.headers["content-encoding"] !== "identity") throw Error();
      if (path === "/v1/messages/count_tokens") return json(res, 200, { input_tokens: 15 });
      if (path !== "/v1/messages" || req.method !== "POST") return json(res, 404, {});
      current.rows.push(row);
      const body = JSON.parse(raw);
      if (row.cls === "main" && current.retry && !current.sent) {
        current.sent = true;
        row.status = current.retry;
        return json(res, row.status, { type: "error", error: {
          type: row.status === 529 ? "overloaded_error" : "api_error", message: "temporary failure",
        } });
      }
      row.status = 200;
      const own = row.value ?? "no-token";
      const text = row.cls === "compaction" ? "<summary>" + summary + " " + own + "</summary>"
        : "own=" + own + (current.foreign ? " previous=" + current.foreign : "");
      reply(res, body, text, all.length);
    } catch {
      all.push({ invalid: true });
      res.destroy();
    }
  });
  return { server, all, start(options) { current = { rows: [], ...options }; return current; } };
}

function isolatedEnv(dir) {
  const bin = join(dir, "bin");
  mkdirSync(bin);
  for (const name of ["security", "secret-tool"]) writeFileSync(join(bin, name), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  const config = join(dir, "config");
  mkdirSync(config);
  return {
    HOME: dir, PATH: bin + ":" + process.env.PATH, CLAUDE_CONFIG_DIR: config,
    XDG_DATA_HOME: join(dir, "data"), XDG_CONFIG_HOME: config, TMPDIR: dir,
    CLAUDE_CODE_GATEWAY_HINT_HEADERS: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    ANTHROPIC_API_KEY: "sk-ant-api03-synthetic-e2e-key",
  };
}

async function turn(log, cwd, env, name, prompt, options = {}) {
  const start = log.all.length;
  const state = log.start(options);
  const base = options.direct ? stub : proxy;
  const args = ["-p", ...(options.resume ? ["--continue"] : []), prompt, "--setting-sources", "user", "--model", "sonnet"];
  const child = spawn("claude", args, {
    cwd, env: { ...env, ANTHROPIC_BASE_URL: base }, timeout: 90000, killSignal: "SIGKILL",
    stdio: ["ignore", "pipe", "ignore"],
  });
  let out = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { out += chunk; });
  const [code] = await once(child, "close");
  const capture = log.all.slice(start);
  const rows = state.rows.filter(r => r.cls === (options.cls ?? "main"));
  console.log(JSON.stringify({ name, code, requests: capture.length, hits: capture.map(r => r.hits),
    attempts: rows.map(r => r.status), placeholders: rows.map(r => Boolean(r.value)) }));
  assert(!capture.some(r => r.invalid), "invalid or encoded capture");
  return evaluate(capture, rows, options, code, out);
}

function evaluate(capture, rows, options, code, out) {
  if (options.direct) {
    assert(rows.length && rows.every(r => r.hits > 0 && r.prompt), "no unmasked control");
    assert.throws(() => masked(capture), /raw canary/);
  } else {
    masked(capture);
    assert(rows.length && rows.every(r => r.value && r.session), "missing placeholder or session");
    assert(rows.every(r => r.session === rows[0].session), "session changed during request");
  }
  if (options.retry) assert(rows[0].status === options.retry, "failure not injected");
  if (options.retry && rows.length === 1 && code !== null && code !== 0) return { notRetried: true };
  assert(code === 0 && rows.at(-1).status === 200, "turn did not complete");
  return { out, rows, ...rows[0] };
}

async function runLifecycle(log, cwd, env) {
  const first = marker + keys[0];
  const probe = (name, prompt, options) => turn(log, cwd, env, name, prompt, options);
  let incomplete = false;
  const controls = new Map();
  for (const retry of [529, 503]) {
    controls.set(retry, await probe("direct-" + retry, first, { direct: true, retry }));
  }
  const boundary = log.all.length;
  for (const [retry, control] of controls) {
    const actual = await probe("proxy-" + retry, first, { retry });
    if (!actual.notRetried) {
      assert(actual.rows.length >= 2 && actual.rows.every(r => r.prompt), "missing retry payload");
      assert(actual.out.includes("own=" + keys[0]), "retry did not restore");
    }
    if (control.notRetried || actual.notRetried) {
      console.log("UNVERIFIED retry " + retry + ": no second attempt in at least one run");
      incomplete = true;
    }
  }
  const original = await probe("first", first);
  assert(original.prompt && original.out.includes("own=" + keys[0]), "initial control failed");
  const resumed = await probe("continue", "Repeat it.", { resume: true });
  assert(resumed.session === original.session && resumed.prompt && resumed.value === original.value, "history not replayed");
  assert(resumed.out.includes("own=" + keys[0]), "same-session restoration failed");
  const compact = await probe("compact", "/compact", { resume: true, cls: "compaction" });
  assert(compact.prompt && compact.value === original.value, "summary request missing masked history");
  const next = await probe("after-compact", "What next?", { resume: true });
  assert(next.carried && next.session === original.session && next.out.includes("own=" + keys[0]), "summary not carried or restored");
  const fresh = await probe("fresh", marker + keys[1], { foreign: original.value });
  assert(fresh.session !== original.session && fresh.value !== original.value, "session not fresh");
  assert(fresh.prompt && fresh.out.includes("own=" + keys[1]), "fresh control failed");
  assert(fresh.out.includes("previous=" + original.value) && !fresh.out.includes(keys[0]), "foreign token not preserved");
  masked(log.all.slice(boundary));
  if (incomplete) process.exitCode = 2;
  else console.log("PASS session, retry, compaction and direct controls");
}

async function main() {
  if (!process.argv.includes("--inner")) {
    if (process.platform !== "linux" || spawnSync("unshare", ["-rn", "true"]).status !== 0) {
      console.error("UNVERIFIED: Linux user/network namespaces required. No host started.");
      process.exitCode = 2;
      return;
    }
    const run = spawnSync("unshare", ["-rn", "sh", "-c", 'ip link set lo up && exec "$@"',
      "sh", process.execPath, process.argv[1], "--inner"], { stdio: "inherit" });
    process.exitCode = run.status ?? 1;
    return;
  }
  const interfaces = readFileSync("/proc/net/dev", "utf8").split("\n").slice(2)
    .map(line => line.split(":")[0].trim()).filter(Boolean);
  assert.deepEqual(interfaces, ["lo"]);
  const dir = mkdtempSync(join(tmpdir(), "leakshield-lifecycle-"));
  const log = recorder();
  let child;
  try {
    const env = isolatedEnv(dir);
    const cwd = join(dir, "work");
    mkdirSync(cwd);
    const version = execFileSync("claude", ["--version"], { cwd, env, encoding: "utf8", timeout: 10000 });
    console.log("Claude Code", version.trim(), "Node", process.version, process.platform, process.arch);
    log.server.listen(18798, "127.0.0.1");
    await once(log.server, "listening");
    child = spawn(process.execPath, [cli, "--claude-code-proxy", "--port", "18797", "--upstream", stub],
      { cwd, env, stdio: "ignore" });
    for (let i = 0; ; i++) {
      assert(i < 100 && child.exitCode === null, "proxy did not start");
      const ready = await fetch(proxy + "/__leakshield/health", { signal: AbortSignal.timeout(1000) })
        .then(r => r.ok, () => false);
      if (ready) break;
      await sleep(100);
    }
    await runLifecycle(log, cwd, env);
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const closed = once(child, "close");
      child.kill("SIGKILL");
      await closed;
    }
    log.server.close();
    log.server.closeAllConnections();
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv.includes("--self-test")) {
  const sample = "[SGP2:API_KEY-abcd-abcd-abcd]";
  const clean = observe(marker + sample, {});
  assert.equal(clean.value, sample);
  masked([clean]);
  assert.throws(() => masked([]), /no upstream/);
  const leak = observe(JSON.stringify({ metadata: keys.join(" "), history: keys[0] }), {});
  assert.equal(leak.hits, 3);
  assert.throws(() => masked([clean, leak]), /raw canary/);
  const error = { ...clean, session: "a", status: 529 };
  const ok = { ...error, status: 200 };
  const retry = { retry: 529 };
  assert(evaluate([error], [error], retry, 1, "").notRetried);
  assert.throws(() => evaluate([error], [error], retry, 0, ""), /did not complete/);
  assert.throws(() => evaluate([error, leak], [error, ok], retry, 0, ""), /raw canary/);
  assert.equal(evaluate([error, ok], [error, ok], retry, 0, "").rows.length, 2);
  console.log("PASS offline capture and retry checks only");
} else {
  await main();
}
