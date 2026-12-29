# Claude Code 2.1.358：背景請求經過 proxy（#111）

日期：2026-12-29 · Claude Code 2.1.358 · Node 24.24.0 · Linux x64 · leakshield `main` `f34c1d0`（分支 `test/claude-code-background-probe`，執行期程式碼未改），以 `npm run build` 產生的 `dist/cli.js --claude-code-proxy` 執行。

## 結論

- 以 API key 登入時，手動、自動、被動（reactive）compaction、`/rename`、`/recap` 與 subagent 都走 `POST /v1/messages`，全部被遮罩，回覆也正確還原。
- `surfaces.background` **維持 `unknown`**：預先計算的 compaction 需要訂閱登入，另有數種背景請求沒有觸發（見「未涵蓋」）。
- Claude Code 另有不走 base URL 的直連請求（遙測、功能旗標等）。本次記錄到的內容都沒有測試密鑰，也沒有 Messages 請求。

## 方法

- 腳本：[`scripts/e2e/claude-code/background.mjs`](../../scripts/e2e/claude-code/background.mjs)。真實的 `claude`，每個情境用獨立的 `CLAUDE_CONFIG_DIR`、乾淨環境變數、合成金鑰與合成密鑰。**沒有使用真實模型，也沒有連到 Anthropic。**
- 請求類別由 Claude Code 自己標示：`CLAUDE_CODE_GATEWAY_HINT_HEADERS=1` 時會送出 `x-claude-code-request-class` 與 `x-claude-code-compaction`（[官方文件](https://code.claude.com/docs/en/llm-gateway-protocol)）。類別沒有出現就算失敗，不會當成通過。
- 觸發方式：手動為 `/compact`；自動為替身回報 190000 input tokens 並設 `CLAUDE_CODE_AUTO_COMPACT_WINDOW=100000`；被動為替身回一次 400 `prompt is too long`；subagent 為替身回 `tool_use Agent`，它的 prompt 不含密鑰，密鑰由 subagent 自己執行 `cat notes.txt` 後，經工具結果進入請求。
- 還原檢查：每種背景回覆帶有各自的標記，compaction 只看 transcript 中 `isCompactSummary` 的紀錄，避免由主對話的還原結果代替。
- 直連紀錄：整個流程在只有 loopback 的網路命名空間內執行，無法隔離時腳本預設不執行；DNS 一律回 `127.0.0.2`，由使用臨時 CA 的 TLS 接收端解密並記錄。
- 對照組：不經 proxy 時，替身在主請求與 compaction 都看到密鑰；拿掉 base URL 時，接收端看到帶密鑰的 `api.anthropic.com/v1/messages`。兩者證明檢查確實會失敗。

## 結果

68 項檢查全部通過。

| 情境 | 替身收到的請求類別 | 含密鑰 | placeholder | 還原 |
|---|---|---|---|---|
| 手動 compaction | main、compaction/manual、main | 0 | 全程同一個 | 摘要與下一輪輸出 |
| 自動 compaction | main ×2、compaction/auto、main | 0 | 全程同一個 | 摘要與下一輪輸出 |
| 被動 compaction | main ×2（第 2 個被回 400）、compaction/reactive、main | 0 | 全程同一個 | 摘要與重試後的輸出 |
| `/rename`、`/recap` | main、auxiliary（`claude-haiku-5-5`）、auxiliary（`claude-sonnet-5-6`） | 0 | 全程同一個 | 指令輸出 |
| subagent | main ×2、subagent ×2、main | 0 | 全程同一個（subagent 讀檔前的第一個請求沒有密鑰） | subagent 回覆與最終輸出 |
| 互動模式 `/compact` | main、compaction/manual | 0 | 全程同一個 | 摘要 |
| compaction 被拒絕（同一個 proxy 放行 main，只拒絕 compaction 類別） | main；compaction 0 個 | 0 | — | Claude Code 顯示 LeakShield 的拒絕訊息；沒有改為直連 |

### 請求內容的形狀

| 類別 | 形狀 |
|---|---|
| compaction | 既有 `messages` 歷史，最後加一則字串內容的 user 指令（`Respond with TEXT ONLY`）；帶 `system`、`tools`、`thinking`、`context_management`。被動 compaction 的歷史可能被截短 |
| `/rename` | 單一 user 訊息，以 `<conversation>` 包住對話；`output_config.format` 為 `json_schema`（`name`） |
| `/recap` | 既有歷史，最後的 user 訊息含本機指令紀錄與摘要指令；沒有 schema |
| subagent | 自己的 prompt 與 `system`；header 帶 `x-claude-code-agent-type: general-purpose` |

共同點：歷史可能含 `role: "system"` 訊息，`metadata.user_id` 是 JSON 字串。這些形狀已加入 `tests/claude-code-proxy.test.ts`。

### 不走 base URL 的直連請求

- `api.anthropic.com`：`/api/event_logging/v2/batch`（遙測）、`/api/eval/…`（功能旗標）、`/api/claude_cli/bootstrap`、`/api/directory/server-urls`、`/api/claude_code_penguin_mode`（fast mode 可用性）。
- 其他主機：`raw.githubusercontent.com`（更新紀錄）、`downloads.claude.ai`（外掛目錄）、`registry.npmjs.org`（版本檢查）。
- 所有內容都能讀取，沒有密鑰；遙測事件內巢狀的 base64 也已逐層解碼檢查。接收端一律回 503，因此沒有觀察到這些請求成功後的後續行為。
- DNS 查詢另有 `github.com` 與執行環境本身的主機，沒有對應的 HTTP 請求。

### 既有情境在 2.1.358 重跑

- `run.mjs --scenario mask`：8/8。
- `run.mjs --scenario refuse`：沒有請求到達上游，但嘗試次數為 12，超過原本的上限 6。對照：不經 proxy、替身固定回 400 時，2.1.358 同樣送 12 次（3 個模型各 4 次），2.1.311 為 6 次。這是 Claude Code 自己的行為，因此 `run.mjs` 改為每次先量測同版本不經 proxy 的次數，再要求拒絕次數不超過它；修改後重跑為 4/4（12／12）。

## 未涵蓋

- **預先計算的 compaction**：需要訂閱方案登入與功能旗標（[設定文件](https://code.claude.com/docs/en/settings-reference)），合成金鑰無法觸發。
- **閒置 compaction、自動 session 標題、提示建議**：本次沒有觸發，不能視為不存在。
- 真實模型、真實 Anthropic API、macOS 與 Windows。
- 直連紀錄看不到連往固定 IP 的請求（會因沒有路由而失敗），也沒有檢查 WebSocket，不能用來關閉 #113。
- `/v1/messages` 只依路由遮罩，不看請求類別；因此未觸發的類別若走同一路由，預期也會被遮罩，但這是推論，不是實測。
