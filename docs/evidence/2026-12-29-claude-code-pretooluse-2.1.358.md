# Claude Code 2.1.358：PreToolUse 改寫行為重測（issue #91）

日期：2026-12-29 · Claude Code 2.1.358 · Node.js 24.24.0 · Linux。補充 [2.1.330 的紀錄](2026-11-22-claude-code-tool-shapes-pretooluse.md)，作為 [ADR-0005](../adr/0005-claude-code-tool-restore-via-pretooluse.md) 2026-12-29 修訂的依據。**這裡只記錄觀察。**

## 方法

真實的 `claude -p` 直接連到本機替身（不經 LeakShield proxy），由替身依腳本發出工具呼叫。沿用 [`background.mjs`](../../scripts/e2e/claude-code/background.mjs) 的網路隔離，API key 是合成值。hook 把參數中的一般文字標記 `MARKER_TOKEN` 換成只有 hook 知道的合成值，下稱「還原值」。**沒有使用真實模型、LeakShield 的 placeholder 或還原程式。** 探測腳本未納入 repo；除非另有註明，每種情況只跑 1 次。

## 權限

探測指令是 `printf … > out.txt`，在預設權限模式下需要確認；`-p` 沒有人能確認，所以會被拒絕。

| hook 回傳 | 結果 |
|---|---|
| `updatedInput` ＋ `permissionDecision: "allow"` | **執行**，跳過確認 |
| 只有 `updatedInput` | 要求確認，未執行 |
| 只有 `updatedInput`，同時設定 `--allowedTools "Bash(printf *)"` 與 `--permission-mode acceptEdits`（未分開測試各自的作用） | 執行，檔案內容是還原值 |
| `updatedInput` ＋ `"ask"` | 要求確認，未執行 |
| `"allow"`，另有 deny 規則指向還原後的指令 | 被 deny 規則擋下；給模型的錯誤訊息**含還原值** |

權限規則是用改寫後的輸入判斷。[官方文件](https://code.claude.com/docs/en/hooks)的說明相同。

## 失敗

| hook 行為 | `onFailure: "block"` | 未設定 |
|---|---|---|
| exit 1、逾時、程式不存在 | 擋下 | 本次未測 |
| exit 0，輸出不是有效 JSON | **照樣執行**，收到未還原的輸入 | 照樣執行 |
| exit 0，`updatedInput` 是字串而非物件 | 擋下 | 照樣執行 |
| `permissionDecision: "deny"` | 擋下 | 本次未測 |
| HTTP hook：500、非 JSON 內容、連線被拒 | 擋下 | 本次未測 |

`disableAllHooks: true` 時 hook 不執行，工具收到未還原的輸入。

## 各工具

| 工具 | 結果 |
|---|---|
| `Bash`、`Write.content`、`Edit.new_string`、`Read.file_path` | 改寫有效 |
| `Edit.old_string` | **hook 沒有觸發**，工具先回報 `String to replace not found in file`。對照組直接使用檔案中的原值時，hook 會觸發且編輯成功 |
| `Monitor.command` | matcher 是 `Bash` 時 hook 會觸發，但改寫無效；matcher 是 `*` 時有效 |
| MCP（本機 stdio server） | 改寫有效，server 收到還原值 |
| 子 agent 內的 `Bash` | 改寫有效；hook 帶 `agent_id`，`session_id` 與所有請求的 `x-claude-code-session-id` 相同 |

設定 `ENABLE_TOOL_SEARCH=false` 時送出 21 個工具，比 2.1.330 的 23 個少了 `PushNotification` 與 `DesignSync`；原因未查。

## 還原值會出現在哪裡

- 下一個請求與 `--continue` 恢復的對話，`tool_use.input` 仍是模型原本的輸入。
- 本機對話紀錄（`projects/**/*.jsonl`）會保存 hook 的 stdout；`Edit` 的結果也會保存還原後的 `newString`。本次以 `--debug-file` 開啟除錯記錄，其中也有還原值。
- `PostToolUse` hook 會收到還原後的輸入。

## 多個 hook 同時改寫

還原 hook 與另一個改寫 hook 同時註冊，共 9 次。還原 hook 刻意延遲 1.5 秒的 7 次中，不論列出順序都由它生效；沒有延遲的 2 次中，都由列在後面的生效。這符合「最後完成的生效」，但官方文件沒有寫明，**不能依賴**。另一個 hook 回傳 `"allow"` 時，還原後的指令會跳過確認。

## 尚未驗證

- 真實模型、自動模式的伺服器端審查、互動式確認畫面、背景 Bash。官方文件寫明，自動模式可能拒絕沒有 `permissionDecision` 的改寫。
- `NotebookEdit`、`Workflow`、`Skill` 與遠端 MCP server。
