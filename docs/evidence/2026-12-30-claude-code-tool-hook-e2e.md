# Claude Code 2.1.358：工具 hook 與 `--doctor --live` 端對端（issue #91）

日期：2026-12-30 · Claude Code 2.1.358 · Node.js 24.24.0 · Linux。驗證 [ADR-0005](../adr/0005-claude-code-tool-restore-via-pretooluse.md) 的規則在真實 Claude Code 上成立。

## 方法

腳本：[`scripts/e2e/claude-code/tools.mjs`](../../scripts/e2e/claude-code/tools.mjs)，先 `npm run build` 再執行，結果 **137 項全部通過**。CI 不執行它。

真實的 `claude -p` 經過 `dist/cli.js --claude-code-proxy`，工具經過 `dist/cli.js --claude-code-hook`。上游是本機替身，依腳本要求每個工具，參數放它收到的 placeholder。金鑰與密鑰都是合成值，設定目錄獨立，網路只有 loopback。**沒有使用真實模型。** 每個情境都檢查：Claude Code 確實提供該工具、模型收到每個工具結果、送往上游的內容都不含原值。

## 工具

| 工具 | 結果 |
|---|---|
| `Bash`、`Monitor` | 指令收到原值；`Bash` 印出的原值在下一個請求重新遮罩 |
| `Write`、`Edit`（`new_string`）、`NotebookEdit` | 檔案內容是原值 |
| `Read` | 開啟原本的路徑 |
| `Bash`，沒有權限 | 還原後仍要求確認，未執行 |
| `Agent` | 子 agent 的提示保留 placeholder；它自己的 `Bash` 收到原值 |
| `Skill` | 以 placeholder 執行 |
| `WebFetch` | `url` 含 placeholder 時拒絕；只有 `prompt` 含時不拒絕（網路隔離，未實際取得網頁） |
| `WebSearch`、`CronCreate`、`ScheduleWakeup`、`SendMessage`、`Workflow` | 拒絕，附原因 |
| MCP | 含 placeholder 時拒絕，server 未收到呼叫；不含時照常執行 |

## 失敗與 doctor

| 情況 | 工具呼叫 | `--doctor claude-code --live` |
|---|---|---|
| hook 正常 | 見上表 | 通過，結束碼 0，工具列為 `protected` |
| 沒有 hook | 工具帶著 placeholder 執行 | 警告「未啟用」，結束碼 0 |
| hook 的埠沒有 proxy | 拒絕，未執行 | 失敗，結束碼 1（由設定判定） |
| hook 程式不存在 | 由 `onFailure: "block"` 擋下 | 失敗，結束碼 1（**只有實際執行才能發現**） |
| `disableAllHooks` | 本次未測 | 失敗，結束碼 1（由設定判定） |
| 設定正確，但環境變數 `CLAUDE_CODE_SIMPLE=1` 關閉 hook | 本次未測 | 失敗，結束碼 1（**只有實際執行才能發現**） |
| 設定正確，但實際生效的 hook 只涵蓋部分工具（`Bash`；`Bash` 與 MCP；`Write` 以外） | 本次未測 | 失敗，結束碼 1（**只有實際執行才能發現**） |
| 從子目錄執行，儲存庫根目錄的 `settings.local.json` 停用 hook | 本次未測 | 失敗，結束碼 1（由設定判定） |
| `/etc/claude-code` 的受管理設定指定 `env` | 本次未測 | 警告「尚未確認」，結束碼 0，未啟動 Claude Code |

`allowManagedHooksOnly` 與 `strictPluginOnlyCustomization` 另比對 6 種合併情況（含 `null`、`false` 與加引號的 `"false"`），doctor 的判定都與 hook 實際有無執行一致。

`disableAllHooks` 以最後一個布林值為準，但專案層的 `false` 無法解除使用者設定的 `true`；本機與受管理設定的 `false` 可以。[官方文件](https://code.claude.com/docs/en/hooks#disable-or-remove-hooks)說專案層可以解除，與 2.1.358 的實測不符，doctor 依實測判定。Hook 所在的使用者、專案或本機設定檔若把它寫成非布林值，該檔的 hook 不會執行。腳本比對其中 5 種組合；另以一次性腳本實測 216 筆（含各層組合、資料夾信任狀態、git 儲存庫與子目錄，部分重複），靜態判定全部一致。互動模式未測。

上表最後一項有對照組：同一份受管理設定下直接執行 `claude -p --settings …`，請求確實送往受管理的位址，而不是 `--settings` 指定的位址。

「通過」表示 `Bash`、一個 MCP 工具、`Write`、`Edit`、`NotebookEdit` 與 `Monitor` 的測試呼叫都被拒絕。`Read` 不在其中：路徑含未知 placeholder 時依規則放行。使用者設定或 shell 啟用 OTLP 遙測（含 `OTEL_LOG_RAW_API_BODIES=1`）時，一般執行會送到收集端，`--live` 則沒有送出任何資料。另以手動實測確認：子目錄與根目錄都有 `settings.local.json` 時兩者都會讀取，衝突時以根目錄為準。

`--live` 執行後，上游沒有收到任何請求，輸出不含 API key，也沒有留下 session 紀錄。

## 未驗證

真實模型、互動模式、auto 模式、訂閱登入、macOS、Windows 與 WSL（含登錄檔與設定描述檔的偵測）、伺服器或裝置管理下發的政策、外掛註冊的 hook。直接連線不在本次記錄內，見[背景請求的紀錄](2026-12-29-claude-code-background-requests.md)。
