# Claude Code (local proxy)

LeakShield protects Claude Code through a local proxy. Claude Code sends its model requests to `ANTHROPIC_BASE_URL`; point that at the proxy and every Anthropic Messages request is masked before it leaves your machine, while placeholders in the assistant's text are restored before Claude Code shows them. The proxy forwards Claude Code's own credentials and `anthropic-beta` headers unchanged. Claude Code's documentation says the base URL also applies to a claude.ai subscription login; that has not been verified here, and a subscription session may use other body-bearing routes at the base URL, which the proxy blocks.

Status: experimental. Verified with Claude Code 2.1.358 against a loopback stub upstream and a synthetic key, not yet against the real Anthropic API ([first record](evidence/2026-11-21-claude-code-proxy.md), [background requests](evidence/2026-12-29-claude-code-background-requests.md)).

## Setup

1. Start the proxy and leave it running:

   ```bash
   leakshield --claude-code-proxy
   ```

   It listens on `127.0.0.1:8787` and forwards to `https://api.anthropic.com`. Options: `--port <n>`, `--upstream <url>` (another Anthropic-compatible gateway; plain `http` only on loopback), `--config <path>` (the same LeakShield config file the CLI uses; the proxy does not start if the file does not exist), `--attachments allow`.

2. Point Claude Code at it, either in the shell that starts Claude Code:

   ```bash
   export ANTHROPIC_BASE_URL=http://127.0.0.1:8787
   ```

   or in the `env` block of `~/.claude/settings.json` (or a project's `.claude/settings.json`):

   ```json
   { "env": { "ANTHROPIC_BASE_URL": "http://127.0.0.1:8787" } }
   ```

3. Check it:

   ```bash
   leakshield --doctor
   ```

   The `Claude Code:` section says where `ANTHROPIC_BASE_URL` comes from (settings files win over the shell; project-local over project over user, as observed with Claude Code 2.1.321) and whether the LeakShield proxy answers there. It also warns when Bedrock, Vertex or Foundry is enabled, or when `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST` is set, because then Claude Code does not use the base URL from settings. Every OpenCode result keeps its exit code. On a machine without OpenCode, the doctor exits 0 only when Claude Code points at a running LeakShield proxy and no provider or host setting bypasses it; a base URL pointing at a proxy that is not running exits 1. `leakshield --doctor claude-code` runs only this section and exits 0 only behind a healthy proxy.

4. Optional, experimental: let tools receive the original values. It needs LeakShield 0.5.20 or later. Without it, tools receive placeholders. The hook also needs Claude Code 2.1.295 or later. Add the hook to `~/.claude/settings.json`:

   ```json
   {
     "hooks": {
       "PreToolUse": [
         {
           "matcher": "*",
           "hooks": [
             { "type": "command", "command": "leakshield --claude-code-hook", "timeout": 30, "onFailure": "block" }
           ]
         }
       ]
     }
   }
   ```

   `leakshield` must be on the `PATH` Claude Code runs hooks with; otherwise give the full path. With another proxy port, add the same `--port <n>` to the hook command. Keep `"matcher": "*"` and `"onFailure": "block"`: without the second, Claude Code runs the tool when the hook crashes or times out. Then check that it runs, with the proxy running, in a directory you trust:

   ```bash
   leakshield --doctor claude-code --live
   ```

   See [Tool calls](#tool-calls) and [Checking the hook](#checking-the-hook).

If the proxy is not running while `ANTHROPIC_BASE_URL` points at it, Claude Code's requests fail instead of going to Anthropic directly, and the doctor exits 1.

Claude Code started by another app (the Claude desktop app, an Agent SDK host, or a Claude Code session launching another) may take its endpoint from that app instead: in such a child process the shell's `ANTHROPIC_BASE_URL` won over the settings files. Check where requests actually go before relying on it there.

## What the proxy does

- `POST /v1/messages`: the whole body (system prompt, history, tool results, tool schemas, thinking text) is masked in one transaction. A value is replaced by the same placeholder for the whole Claude Code session (keyed by Claude Code's `x-claude-code-session-id` header), so history stays consistent across turns.
- Replies, JSON or SSE: placeholders in assistant text are restored, including a placeholder split across stream events.
- `POST /v1/messages/count_tokens`: masked the same way, because it carries the whole conversation.
- Deferred tools: when Claude Code loads a tool through ToolSearch, the result is a `tool_reference` that names the tool and nothing else. It is forwarded unchanged; a tool name that holds a finding blocks the request.
- Thinking history: Claude Code resends earlier `thinking` blocks. Their text is masked like other text; the `signature` and `redacted_thinking` data cross unchanged, because Anthropic verifies them.
- Bodyless `GET`/`HEAD` (Claude Code sends `HEAD /api/hello`): forwarded when neither the URL nor the name or value of a non-credential header carries a finding.
- Every route: a finding in the request path or query blocks the request. An upstream redirect is neither followed nor relayed: it is answered with a 400, so neither the proxy nor Claude Code resends the request to another host.
- Anything else is **blocked, not forwarded**: a body on another route, a Messages body the masker does not recognise, a content block type it cannot mask, a sensitive value in a header or a structural field (model name, tool name, tool id), or a masking error. Claude Code shows `API Error: 400 LeakShield blocked …` with a code naming the check. Claude Code repeats any 400 by itself (twelve attempts across three models on 2.1.358, six on 2.1.311); each one is blocked.
- `GET /__leakshield/health` is answered by the proxy itself; the doctor uses it. No path under `/__leakshield/` is ever forwarded.

## Tool calls

The model writes placeholders into tool arguments. With the hook from step 4, Claude Code runs the hook before each tool, and the hook asks the proxy about every call that may hold a placeholder ([ADR-0005](adr/0005-claude-code-tool-restore-via-pretooluse.md)):

- **Restored:** the path, content and command fields of `Read`, `Write`, `Edit`, `NotebookEdit`, `Bash` and `Monitor`. Shell commands are restored only where the value stays one plain argument.
- **Placeholder kept:** `Agent.prompt`, `Agent.description`, `Skill.args` and `WebFetch.prompt`. All but the description, which is only shown, become another model request.
- **Refused:** a placeholder anywhere else, including `WebFetch.url`, `WebSearch`, every MCP tool and any tool LeakShield does not list. The tool does not run and the model gets the reason. Calls without a placeholder are not affected.

The hook never approves a call: Claude Code applies your permission rules to the restored input and still asks where it would ask. Another hook that returns `"allow"`, or that rewrites the same call, can undo this.

If the proxy gives no usable answer (not running, another port, another program on its port), a call that may hold a placeholder is denied. The check for "may hold" is broad: any argument with the text `SGP1` or `SGP2` counts.

If the proxy was restarted since the placeholder was made, it answers but no longer knows the value. `Write`, `Edit`, `NotebookEdit`, `Bash` and `Monitor` calls are then denied. Two kinds of call still run with the old placeholder in them: the fields listed above where it is kept anyway, and `Read`, where the path matches no file.

The proxy writes a new random key to `~/.leakshield/claude-code-proxy-<port>.key` (mode `0600`) on every start. The hook and the proxy encrypt and authenticate what they send each other with it (AES-256-GCM) and never send the key, so another program that takes the port after a crash learns nothing from the hook and cannot answer for the proxy. The key keeps other users and web pages out, not programs running as you. On Windows the file has the permissions of your home directory instead.

`Edit` cannot use a placeholder in `old_string` when the file holds the original: Claude Code looks for the text before it runs the hook. Restored values are stored in Claude Code's local transcripts.

The proxy keeps mappings in memory only. After a restart, assistant text in Claude Code's history (restored originals) is masked again under new placeholders. Thinking text and `tool_use` input are never restored, so placeholders from before the restart stay in the history: they pass through unchanged, the model may see two placeholders for one value, and the old ones can no longer be restored. Nothing leaks, but keep the proxy running for the length of a session.

## Checking the hook

`leakshield --doctor claude-code` reads the settings files and starts nothing except `claude --version`. `claude-code-tool-hook` then says one of these:

- No hook found: a warning that tool restoration and refusal are not active. The exit code does not change, because the hook is optional.
- A hook that is disabled or set up so that a tool could run without it: a failure, exit code 1. It checks the matcher, `onFailure`, `timeout`, the port, `if`, `async`, `disableAllHooks`, `allowManagedHooksOnly`, `strictPluginOnlyCustomization` and the Claude Code version.
- A correct entry: a warning that it is not verified to run. The files cannot prove it: policy from a server or device management, and hooks from plugins, are not in them.

`--live` proves it. The doctor starts your Claude Code (`claude -p`) with your settings, but sends its requests to a stand-in inside the doctor, with a synthetic key. The stand-in asks for one `echo` of a placeholder that no session knows, then for a call to a test MCP tool that the doctor serves itself, and to `Write`, `Edit`, `NotebookEdit` and `Monitor` with files in a temporary directory. The check passes only when LeakShield refuses every one of them; a tool that your setup does not offer is left out and not named in the result. Claude Code's telemetry export is turned off for the test. No model is called and no session is saved. Things to know:

- Your other hooks run too, and `claude -p` does not ask whether you trust the directory. Use it only in a directory you trust.
- Managed settings win over the address of the stand-in and could send the test request, with your `CLAUDE.md` and a managed key, to another server. So Claude Code is not started, and the result stays "not verified", when a managed file sets `env`, `policyHelper` or `wslInheritsWindowsSettings` or cannot be read, and when policy exists that the doctor does not read: the server cache `remote-settings.json`, a macOS configuration profile, or the Windows registry (also under WSL).
- It vouches only for the tools it names. For others the doctor only knows the entry in the settings files, and it cannot tell whether that entry or another one answered. `Read` is one of these: it lets an unknown placeholder pass, because such a path matches no file. Another hook that rewrites the same call can still undo a restoration.

`claude-code-mcp` lists the MCP servers in `.mcp.json` and `.claude.json` and warns that calls to them are not tested, also after a passed `--live`, which calls only its own test server. Servers from plugins or your account are not listed.

## What it does not cover

- **Background requests not yet observed.** Compaction (manual, automatic, reactive), `/rename`, `/recap` and subagents are verified. Precomputed compaction (subscription login only), idle compaction, automatic titles and prompt suggestions are not ([#111](https://github.com/jwcrystal/leakshield/issues/111)).
- **Tool execution without the hook.** Unless you add the optional hook, or if it is disabled (`disableAllHooks`, `allowManagedHooksOnly`), a tool receives the placeholder, not the original, and nothing is refused.
- **Traffic that does not use the base URL.** WebFetch's domain safety check sends the hostname (without the path) straight to `api.anthropic.com`; set `skipWebFetchPreflight: true` in Claude Code settings to turn it off. Telemetry, feature flags, startup settings, the fast-mode availability check and update checks also go straight to their hosts; in the [2026-12-29 run](evidence/2026-12-29-claude-code-background-requests.md) none of them carried the test secret. Error reporting, Bedrock/Vertex/Foundry providers, and Claude Code cloud sessions do not go through the proxy either.
- **Server tools.** Claude Code's WebSearch puts `server_tool_use` and `web_search_tool_result` blocks into the history. The masker does not recognise them, so once a session has used WebSearch, its next requests are blocked. Other unrecognised block types are blocked the same way.
- **Images and PDFs.** The default `block` policy refuses the request (`API Error: 400 … [anthropic-content-block-type:…]`, or `[anthropic-tool-result-part:…]` for a file Claude Code read with a tool); the file is not silently dropped. It stays in the conversation, so later turns are refused too: start a new conversation, or restart the proxy with `--attachments allow` and continue. With `allow`, **every image and PDF Claude Code reads is sent without scanning its content**. Only the inline bytes are unscanned: the file name, title and other text are masked, and a link, file id, type field or number that contains a sensitive value refuses the request. This includes signed links with a detectable credential, email address or JWT; send those files inline. An Azure SAS signature alone is not detected. A name written inside the bytes (PDF properties, EXIF) is not checked. With `allow`, document blocks with inline plain text are masked like any other text; a document source other than a PDF, a web link, a file id or inline plain text is refused (`[anthropic-document-source:…]`). The proxy never sees what a link or file id points to. When a response contains citations, placeholders in the quoted text are not restored, and in a non-streaming response the answer text keeps its placeholders too.
- **Large sessions.** A request body over the configured cap (default 8 MiB, `settings.max_body_bytes`) is blocked.
- **Long-running proxy.** One proxy process tracks at most 4096 Claude Code sessions and never releases them, because Claude Code sends no session-end signal. After that every new session is blocked until the proxy is restarted.
- **Plan file names.** Claude Code names a plan file after the first words of the prompt, in lower case and cut short, and sends the path to the model. The proxy masks values it has detected in the session in such `.md` names. It cannot do so for a value it has not seen, for example when the proxy was restarted and the prompt is no longer in the history. When the name cuts a value short, a remainder under 4 characters stays visible, as does one under 20 characters in a name that does not end the way plan names do. An ordinary `.md` name that holds a value, or ends like a plan name right after the start of one, is masked too; without the hook, a tool call with that path does not find the file.
- **Your disk.** Claude Code's transcripts, logs and files keep the originals. The proxy protects the model boundary only.
- **Signed thinking after a new detection.** If an earlier thinking block holds a value LeakShield now detects (for example after you add a rule), masking changes the signed text and Anthropic rejects the request.
- Detection gaps listed in the [README](../README.md#what-this-protects--and-what-it-does-not) apply here too.
