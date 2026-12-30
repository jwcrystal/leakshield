---
status: accepted
date: 2026-11-22
---

# Claude Code 工具還原：PreToolUse hook 只當通道，還原在 proxy 裡做；會離開本機的欄位一律拒絕

> 2026-12-30 修訂（實作第 3 個 PR 時）：自我檢查由 `--doctor claude-code --live` 執行，不預設啟動。
>
> 2026-12-29 修訂（實作第 2 個 PR 時）：hook 與 proxy 之間由 bearer token 改為金鑰加密，兩端互相驗證。
>
> 2026-12-29 修訂（依 [2.1.358 重測](../evidence/2026-12-29-claude-code-pretooluse-2.1.358.md)）：hook 只回傳 `updatedInput`，不再回傳 `permissionDecision: "allow"`；MCP 與未列出的工具由「直接還原」改為「預設拒絕」。

Claude Code 的工具呼叫在執行前，由 `PreToolUse` command hook 把 placeholder 還原成原值（#91）。hook 本身不做判斷，只把 `session_id`、`tool_name`、`tool_input` 交給本機 proxy；proxy 用同一份 session 對照表與 Claude Code 專屬的 `HostToolPolicy` 套用 ADR-0001～0004 的欄位規則，回傳改寫後的輸入或拒絕。依據是 [2026-11-22 的實測](../evidence/2026-11-22-claude-code-tool-shapes-pretooluse.md)（Claude Code 2.1.330）：

- hook 收到的 `session_id` 與 proxy 用來區分 session 的 `x-claude-code-session-id` 相同，所以 hook 能指到正確的對照表；對照表只存在 proxy 記憶體裡（[docs/claude-code.md](../claude-code.md)），還原只能在 proxy 做。
- `updatedInput` 是實際執行的輸入，但下一個請求歷史裡的 `tool_use.input` 仍是模型原本的輸入，所以還原的原值不會經由工具參數回到模型。
- 工具的實際輸出會進 `tool_result`。工具若印出原值，要靠 proxy 在下一個請求重新遮罩。**hook 因此必須搭配 proxy，不能單獨使用。**

## ADR-0001～0004 逐條複查

| ADR | 對 Claude Code | 理由 |
|---|---|---|
| 0001 依欄位判斷、未知工具不當 shell、無法安全還原就拒絕整次呼叫 | **沿用欄位規則，但未知工具改為拒絕**，另加「會離開本機的欄位」（見下方） | `Bash` 對得上 `SHELL_TOOLS`；`Monitor.command` 依欄位名判為 shell；`description` 判為 metadata。snake_case 欄位（`file_path`、`old_string`）由名稱分段處理，不需另訂。降級放行的唯讀工具只剩 `Read`（2.1.330 與 2.1.358 的工具清單都沒有 `Grep`、`Glob`） |
| 0002 程式碼欄位只在單行普通字串內還原 | **目前沒有適用的工具** | `Workflow.script` 依欄位名會判為 code，但 `Workflow` 整個工具拒絕 placeholder（見「MCP 與其他未列出的工具」）。`NotebookEdit.new_source` 是寫進檔案的內容、工具本身不執行，和 `Write.content` 一樣直接還原 |
| 0003 Code Mode 在內層呼叫還原 | **不適用** | Claude Code 沒有 `execute` 這類工具，Claude Code 的 policy 讓 `isCodeModeCall` 永遠回傳 false。near-miss 拒絕在 core 裡對所有工具生效，照常適用 |
| 0004 只有 `curl`、`http` 允許參數內嵌 | **沿用** | `Bash.command` 是同一套 shell 語意 |

## 會離開本機的欄位：拒絕

ADR-0001 寫明欄位規則「不是 egress 防護」。在 OpenCode 上這是可接受的取捨；Claude Code 則有幾個工具會把輸入**送到本機以外的服務**，多數不經過 proxy，在這些欄位還原原值就等於把原值送出去：

| 工具與欄位 | 送去哪裡 |
|---|---|
| `WebFetch.url` | 任意主機；網域預檢另外把 hostname 直接送到 `api.anthropic.com` |
| `PushNotification.message` | 推播服務 |
| `DesignSync` 全部欄位 | 上傳 |
| `Monitor.ws` 全部欄位 | 任意 WebSocket 主機 |
| `WebSearch` 全部欄位 | Anthropic 端的搜尋服務 |

這些欄位帶已映射的 placeholder 時，**拒絕整次呼叫、不改輸入**。

## 輸入會變成另一個模型請求的欄位：不還原；送到其他 session 的欄位：拒絕

`Agent.prompt`（子 agent）、`Skill.args`、`WebFetch.prompt`（摘要模型）的值會成為下一個模型請求的內容。這些請求走同一個 base URL，proxy 會重新遮罩，但還原原值沒有好處，反而多一條要靠 proxy 補救的路。所以**不還原**：placeholder 原樣交給工具，子 agent 之後真正用到它時，會在它自己的工具呼叫再經過 hook。

`SendMessage.message`、`CronCreate.prompt`、`ScheduleWakeup.prompt` 會送到**其他 session**，或在之後的新 session 執行。placeholder 只在建立它的 session 內有效，送過去只會變成無效文字，模型和使用者都不會收到錯誤（ADR-0003 所說的無聲錯誤）。所以這幾個欄位帶已映射的 placeholder 時，**拒絕**。

## MCP 與其他未列出的工具：預設拒絕

MCP 工具（`mcp__<server>__<tool>`）與本 ADR 沒有列為可還原的工具，只要任何參數或鍵名含 placeholder，就**拒絕整次呼叫、不改輸入**。不含 placeholder 的呼叫照常執行。這與 pi 的 [ADR-0006](0006-pi-unknown-tool-placeholder-refusal.md) 一致，對 Claude Code 覆寫 ADR-0001 的未知工具規則；OpenCode 不變。

- **理由：** LeakShield 不知道 MCP server 會把參數送到哪裡。hook 輸入雖有 `mcp_server` 欄位，但只說明 server 的名稱與定義來源，不說明它是否把資料送出本機。
- **可還原的工具：** `Bash`、`Monitor`（只限 `command`）、`Read`、`Write`、`Edit`、`NotebookEdit`，仍依各欄位規則處理。`Agent`、`Skill` 與 `WebFetch.prompt` 依上節保留 placeholder。規則寫在 `src/adapters/claude-code/tool-policy.ts`，逐一列出每個工具可帶 placeholder 的第一層欄位；這些工具的其他欄位（包括 `Monitor.description`）或非字串的值含 placeholder 時也拒絕，日後新增的欄位因此不會自動還原。`Agent.description` 只是顯示用的標題，與 `prompt` 一樣保留 placeholder。
- **`Workflow` 也拒絕：** 腳本可以把字串傳給子 agent，或留到之後在背景恢復執行。ADR-0002 只保證字面值的語法安全，不保證執行後送去哪裡；這條路徑尚未實測。
- **目前沒有例外。** 若日後要讓使用者允許個別工具，須另立 ADR，並至少滿足：只接受使用者或管理者層級的設定，不接受專案內的設定；不能只比對工具名稱，還要核對 server 的定義與來源（`mcp_server`），缺少或無法辨識就拒絕。否則專案可以用同名 server 冒充使用者已允許的那一個。
- **診斷：** `leakshield --doctor` 列出已設定的 MCP server，並在確認 hook 已啟用時（見「fail closed」）說明含 placeholder 的呼叫會被拒絕。

## hook 與 proxy 之間的通道

- proxy 多一個路由 `POST /__leakshield/tool-restore`，只在 loopback 上，body 是 hook 收到的 `session_id`、`tool_name`、`tool_input`。
- proxy 每次啟動時產生隨機金鑰，寫進 `~/.leakshield/claude-code-proxy-<port>.key`（權限 `0600`，每個連接埠一個檔案，正常結束時刪除）。金鑰**從不傳送**：hook 以 AES-256-GCM 加密請求，proxy 用同一把金鑰加密回應，並把回應綁定到那一個請求。請求無法以目前的金鑰解開就回 401，不帶任何對照資訊；hook 解不開回應就 `deny`。
- 原本的設計是 hook 帶 `Authorization: Bearer <token>`，實作時改掉：proxy 異常結束會留下 token 檔，之後占用同一個埠的程式（可能屬於其他使用者）會直接收到 token 與工具參數，還能偽造改寫結果。Bearer token 只向 proxy 證明 hook 的身分，沒有反過來證明。
- 回應是 `{updatedInput}` 或 `{refusal}`。hook 把前者轉成只含 `updatedInput` 的輸出，**不帶 `permissionDecision`**；兩者相同時（保留 placeholder）不輸出任何內容；`refusal` 轉成 `permissionDecision: "deny"` ＋ 與 OpenCode 相同的拒絕訊息。實測 `deny` 的訊息不帶 hook 路徑，比 exit 2 乾淨。
- 不回傳 `"allow"`，因為實測它會跳過使用者的權限確認。省略後，LeakShield 本身不授予任何權限，Claude Code 依還原後的輸入套用權限規則；只要沒有其他 hook 回傳 `"allow"`，該確認的仍會確認。也不回傳 `"ask"`，以免使用者已允許的指令每次都要再確認。
- hook 的 matcher 用 `*`。只寫 `Bash` 時，`Monitor` 的改寫實測無效。
- `tool_input` 裡沒有 SGP2 前綴、也沒有 near-miss 時，hook 不呼叫 proxy（實作採較寬的條件：序列化後的輸入不分大小寫含 `SGP1` 或 `SGP2` 就送出），直接結束、不輸出任何內容，工具照常執行。

## fail closed

- hook 設定**必須**帶 `onFailure: "block"` 與 `timeout`。實測不設時，hook 當掉或逾時，工具會帶著 placeholder 照樣執行；設了之後兩者都會擋下。`onFailure` 需要 Claude Code 2.1.295 以上。
- `onFailure: "block"` **擋不住 exit 0 但輸出不是有效 JSON 的情況**（實測工具照樣執行，收到未還原的輸入）。hook 遇到任何內部錯誤都必須以 exit 2 結束，並且只在完整組好 JSON 後才輸出。同理，hook 指令不接受其他參數：`--help` 之類的一般輸出加上 exit 0，會讓工具照樣執行。
- proxy 沒有在跑、金鑰檔讀不到、回應解不開或格式不對：輸入帶 placeholder 就 `deny`。
- `leakshield --doctor` 檢查 hook 是否已註冊、是否帶 `onFailure: "block"`，以及 `disableAllHooks`、`allowManagedHooksOnly` 是否會讓它失效。任一項不符，就回報「工具還原與拒絕未啟用」，不能只列為一般的部分保護。
- **本 ADR 的拒絕規則只在 hook 實際執行時成立。** hook 沒註冊或被停用時，工具會帶著 placeholder 照樣執行；原值不會因此還原，但也不會有拒絕訊息。設定檢查不能證明 hook 真的會執行，所以實作須包含實際觸發一次的自我檢查，通過前不得宣稱這項保護已啟用。
- 自我檢查須明確加上 `--live` 才執行：它會以使用者的設定啟動 Claude Code，其他 hook 也會跟著執行，而且 `claude -p` 不詢問目錄信任。`Bash`、一個 MCP 工具與 `Read` 以外每個會還原的工具都被拒絕才算通過，而且只對這些工具負責；測試期間關閉遙測匯出。受管理的設定可能改變請求去向，或有讀不到的政策時，不啟動 Claude Code，回報「尚未確認」。一般的 `--doctor` 只讀設定；設定正確時回報「尚未確認會執行」，結束碼不變。完全沒有註冊 hook 時也只警告，因為 hook 是選用的。

## Considered Options

- **在 proxy 裡直接還原 `tool_use` input**：被否決（#91 已排除）。這會繞過欄位規則，把原值直接放進 shell 指令或程式碼，而且還原後的值會回到 Claude Code 的歷史。
- **對照表寫到磁碟，hook 自己還原**：被否決。原值會以檔案形式長期留在磁碟上，而且 hook 與 proxy 會各有一份規則實作。
- **Unix domain socket（`0600`）取代 loopback HTTP**：權限模型較清楚，但 Windows 不支援；proxy 已經有 loopback HTTP 伺服器。改用金鑰加密後，兩端已能互相驗證，不需要另一種傳輸。
- **回傳 `permissionDecision: "allow"`**：原本的決定，2026-12-29 改掉。它會讓所有帶 placeholder 的呼叫跳過使用者確認，等於 LeakShield 替使用者放寬權限。
- **MCP 與未列出的工具沿用 ADR-0001 直接還原**：原本的決定，2026-12-29 改掉。理由見上方「MCP 與其他未列出的工具」。
- **改用 HTTP hook 直接呼叫 proxy**：不採用。它少一個行程，遇到非 JSON 回應也會擋下；但官方文件只說明設定檔或外掛中的 **command** hook，可在部分自動模式對話中改寫 `Bash`、`Edit`、`Write` 等呼叫而不因此被拒絕。
- **改用 Claude Code mods 的 `tool.call`**：能力更強（in-process、涵蓋子 agent 與 MCP），但尚未實測，文件也沒寫明是否為正式功能。另開 #99 驗證。

## Consequences

- **金鑰擋得住其他使用者與瀏覽器網頁打 localhost，擋不住以同一使用者身分執行的程式。** 模型透過 `Bash` 執行的指令也是同一使用者，理論上可以讀金鑰檔再呼叫這個路由。這不比現況更糟：依 ADR-0004，模型本來就能讓原值經 `curl` 送到任何地方；而路由回傳的原值若印到 `tool_result`，proxy 會重新遮罩。但這條路由不能被當成存取控制。
- 每次工具呼叫多啟動一個 Node 行程。沒有 placeholder 時 hook 直接結束，成本只有行程啟動時間。
- 其他會改寫輸入的 `PreToolUse` hook（例如 rtk 會把 `curl` 改成 `rtk curl`）與這個 hook 同時執行時，實測像是最後完成的生效，但文件沒有寫明，不能依賴。被蓋掉時，工具會收到 placeholder 而不是原值。其他 hook 若回傳 `"allow"`，還原後的呼叫仍會跳過確認。
- 工具清單依 2.1.330 的 23 個工具整理，2.1.358 重測時送出其中 21 個。Claude Code 新增工具時，含 placeholder 的呼叫會先被拒絕，確認欄位語意後才加入可還原的名單。
- 需要受保護值的 MCP 工具（例如把密鑰當參數）目前無法經 placeholder 使用，需改由 server 自己的環境變數或設定提供。
- **`Edit.old_string` 無法還原。** Claude Code 在 hook 之前就檢查字串是否存在，所以檔案裡沒有該 placeholder 字串時（檔案存的是原值，通常如此），`Edit` 會先失敗，也不會出現 LeakShield 的拒絕訊息。模型需改用不含 placeholder 的片段，或用 `Write` 重寫檔案。
- 還原值會寫進 Claude Code 的本機對話紀錄（hook 的 stdout、`Edit` 的結果），開啟除錯記錄時也會寫入；其他 `PostToolUse` hook 也看得到。
- 權限規則的拒絕訊息可能含還原值並進入 `tool_result`，由 proxy 在下一個請求重新遮罩。
- 在自動模式下，Claude Code 可能拒絕沒有 `permissionDecision` 的改寫（官方文件）。這時工具不執行；實際頻率尚未驗證。
