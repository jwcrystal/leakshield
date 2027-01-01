# Claude Code（本機 proxy）

LeakShield 透過本機 proxy 保護 Claude Code。Claude Code 把模型請求送到 `ANTHROPIC_BASE_URL`；把它指向 proxy 之後，每個 Anthropic Messages 請求在離開本機前都會被遮罩，助理文字中的 placeholder 則在 Claude Code 顯示前還原。Proxy 原樣轉送 Claude Code 自己的憑證與 `anthropic-beta` header。Claude Code 文件說 base URL 也適用於 claude.ai 訂閱登入，但這裡尚未驗證；訂閱 session 也可能在 base URL 上使用其他帶 body 的路由，proxy 會擋下。

狀態：實驗性。已用 Claude Code 2.1.358 搭配本機替身上游與合成金鑰驗證，尚未對真實 Anthropic API 驗證（[首次紀錄](evidence/2026-11-21-claude-code-proxy.md)、[背景請求](evidence/2026-12-29-claude-code-background-requests.md)）。

## 設定

1. 啟動 proxy 並保持執行：

   ```bash
   leakshield --claude-code-proxy
   ```

   預設監聽 `127.0.0.1:8787`，轉送到 `https://api.anthropic.com`。選項：`--port <n>`、`--upstream <url>`（其他 Anthropic 相容 gateway；純 `http` 只允許 loopback）、`--config <path>`（與 CLI 相同的 LeakShield 設定檔；檔案不存在時 proxy 不會啟動）、`--attachments allow`。

2. 讓 Claude Code 指向它，可以寫在啟動 Claude Code 的 shell：

   ```bash
   export ANTHROPIC_BASE_URL=http://127.0.0.1:8787
   ```

   或寫在 `~/.claude/settings.json`（或專案的 `.claude/settings.json`）的 `env`：

   ```json
   { "env": { "ANTHROPIC_BASE_URL": "http://127.0.0.1:8787" } }
   ```

3. 檢查：

   ```bash
   leakshield --doctor
   ```

   `Claude Code:` 區段會說明 `ANTHROPIC_BASE_URL` 來自哪裡（設定檔優先於 shell；專案 local 優先於專案，再優先於使用者，依 Claude Code 2.1.321 實測），以及該位址是否有 LeakShield proxy 回應。啟用 Bedrock、Vertex 或 Foundry，或設定了 `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST` 時會警告，因為這時 Claude Code 不會使用設定檔裡的 base URL。OpenCode 的各種結果維持原本的結束碼。沒有 OpenCode 的機器上，只有 Claude Code 指向執行中的 LeakShield proxy、且沒有 provider 或宿主設定繞過它時，結束碼才是 0；base URL 指向沒在執行的 proxy 時結束碼為 1。`leakshield --doctor claude-code` 只跑這一段，且只有 proxy 健康時才 exit 0。

4. 選用、實驗性：讓工具收到原值。尚未包含在任何發布版本。沒有它，工具收到的是 placeholder。需要 Claude Code 2.1.295 以上。在 `~/.claude/settings.json` 加上 hook：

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

   `leakshield` 必須在 Claude Code 執行 hook 時的 `PATH` 上，否則請寫完整路徑。Proxy 用其他埠時，hook 指令也要加上相同的 `--port <n>`。請保留 `"matcher": "*"` 與 `"onFailure": "block"`：少了後者，hook 當掉或逾時時 Claude Code 會照樣執行工具。接著在 proxy 執行中、且你信任的目錄裡，檢查它真的會執行：

   ```bash
   leakshield --doctor claude-code --live
   ```

   見[工具呼叫](#工具呼叫)與[檢查 hook](#檢查-hook)。

`ANTHROPIC_BASE_URL` 指向 proxy 但 proxy 沒在執行時，Claude Code 的請求會失敗，不會改成直連 Anthropic，doctor 的結束碼為 1。

由其他程式啟動的 Claude Code（Claude 桌面 app、Agent SDK host，或由另一個 Claude Code session 啟動）可能改用該程式提供的端點：在這種子程序裡，實測是 shell 的 `ANTHROPIC_BASE_URL` 勝過設定檔。在這些情境下請先確認請求實際送往哪裡。

## Proxy 做什麼

- `POST /v1/messages`：整個 body（system prompt、歷史、工具結果、工具 schema、thinking 文字）在同一個交易中遮罩。同一個值在整個 Claude Code session 中對應同一個 placeholder（以 Claude Code 的 `x-claude-code-session-id` header 區分 session），所以多輪歷史保持一致。
- 回應（JSON 或 SSE）：還原助理文字中的 placeholder，跨串流事件切開的 placeholder 也會還原。
- `POST /v1/messages/count_tokens`：同樣遮罩，因為它帶著整段對話。
- 延遲載入的工具：Claude Code 透過 ToolSearch 載入工具時，結果是只寫著工具名稱的 `tool_reference`。proxy 原樣轉送；工具名稱含偵測到的值時，請求會被擋。
- Thinking 歷史：Claude Code 會重送先前的 `thinking` block。文字照一般文字遮罩；`signature` 與 `redacted_thinking` 的資料原樣通過，因為 Anthropic 會驗證它們。
- 沒有 body 的 `GET`／`HEAD`（Claude Code 會送 `HEAD /api/hello`）：URL 以及非憑證 header 的名稱與值都沒有命中時才轉送。
- 所有路由：請求路徑或 query 有命中就擋下。上游的 redirect 既不跟隨也不轉交，直接回 400，proxy 和 Claude Code 都不會把請求重送到別的主機。
- 其他一律**擋下，不轉送**：其他路由上帶 body 的請求、遮罩器不認得的 Messages body、無法遮罩的 content block 類型、header 或結構欄位（模型名稱、工具名稱、工具 id）中的敏感值，以及遮罩錯誤。Claude Code 會顯示 `API Error: 400 LeakShield blocked …`，後面附上說明是哪項檢查的代碼。Claude Code 遇到任何 400 都會自行重試（2.1.358 共 12 次、依序換 3 個模型；2.1.311 為 6 次），每次都會被擋。
- `GET /__leakshield/health` 由 proxy 自己回應，doctor 用它檢查。`/__leakshield/` 底下的路徑一律不轉送。

## 工具呼叫

模型會把 placeholder 寫進工具參數。加上步驟 4 的 hook 後，Claude Code 在每個工具執行前先執行 hook；呼叫可能含 placeholder 時，hook 會詢問 proxy（[ADR-0005](adr/0005-claude-code-tool-restore-via-pretooluse.md)）：

- **還原：** `Read`、`Write`、`Edit`、`NotebookEdit`、`Bash` 與 `Monitor` 的路徑、內容與指令欄位。Shell 指令只在還原後仍是單一普通參數的位置還原。
- **保留 placeholder：** `Agent.prompt`、`Agent.description`、`Skill.args` 與 `WebFetch.prompt`。除了只供顯示的 description，其他都會變成另一個模型請求。
- **拒絕：** 出現在其他任何地方的 placeholder，包括 `WebFetch.url`、`WebSearch`、所有 MCP 工具，以及 LeakShield 沒有列出的工具。工具不會執行，模型會收到原因。不含 placeholder 的呼叫不受影響。

Hook 從不核准呼叫：Claude Code 依還原後的輸入套用你的權限規則，該詢問的仍會詢問。其他 hook 若回傳 `"allow"`，或改寫同一個呼叫，可能抵銷這一點。

Proxy 沒有給出可用的回答時（沒有執行、埠不同、埠被其他程式占用），可能含 placeholder 的呼叫會被拒絕。「可能含」的判斷很寬：參數裡有 `SGP1` 或 `SGP2` 字樣就算。

建立 placeholder 之後 proxy 重啟過，它會回答，但已經不知道原值。這時 `Write`、`Edit`、`NotebookEdit`、`Bash` 與 `Monitor` 的呼叫會被拒絕。有兩種呼叫仍會帶著舊的 placeholder 執行：上面列出的、本來就保留 placeholder 的欄位，以及 `Read`（該路徑找不到檔案）。

Proxy 每次啟動都把新的隨機金鑰寫進 `~/.leakshield/claude-code-proxy-<port>.key`（權限 `0600`）。Hook 與 proxy 用它加密並驗證彼此傳送的內容（AES-256-GCM），金鑰本身從不傳送；所以 proxy 當掉後占用該埠的程式，既不能從 hook 得到任何內容，也不能冒充 proxy 回答。金鑰擋得住其他使用者與網頁，擋不住以你的身分執行的程式。在 Windows 上，檔案沿用家目錄的權限。

檔案存的是原值時，`Edit` 的 `old_string` 不能用 placeholder：Claude Code 在執行 hook 前就先尋找該段文字。還原後的值會存進 Claude Code 的本機對話紀錄。

對應關係只存在記憶體。重啟後，Claude Code 歷史中的助理文字（已還原的原值）會以新的 placeholder 再遮罩一次。Thinking 文字與 `tool_use` input 從不還原，所以重啟前的 placeholder 會留在歷史裡：它們原樣通過，模型可能看到同一個值對應兩個 placeholder，舊的也無法再還原。不會外洩，但一個 session 期間請保持 proxy 執行。

## 檢查 hook

`leakshield --doctor claude-code` 只讀設定檔，除了 `claude --version` 之外不啟動任何程式。`claude-code-tool-hook` 會回報其中一種結果：

- 找不到 hook：警告工具還原與拒絕未啟用。Hook 是選用的，所以結束碼不變。
- Hook 被停用，或設定方式會讓工具繞過它：失敗，結束碼 1。檢查項目有 matcher、`onFailure`、`timeout`、埠號、`if`、`async`、`disableAllHooks`、`allowManagedHooksOnly`、`strictPluginOnlyCustomization` 與 Claude Code 版本。
- 設定正確：警告尚未確認會執行。設定檔證明不了這件事，因為伺服器或裝置管理下發的政策，以及外掛的 hook，都不在這些檔案裡。

`--live` 才能證明。Doctor 會用你的設定啟動你的 Claude Code（`claude -p`），但把請求導向 doctor 內的替身，並使用合成金鑰。替身要求執行一次 `echo`，內容是沒有任何 session 認得的 placeholder，再要求呼叫一個由 doctor 自己提供的測試 MCP 工具，以及 `Write`、`Edit`、`NotebookEdit`、`Monitor`（檔案都在暫存目錄）。全部被 LeakShield 拒絕才算通過；你的環境未提供的工具會略過，也不會列在結果裡。測試期間會關閉 Claude Code 的遙測匯出。過程不呼叫模型，也不儲存 session。請注意：

- 你的其他 hook 也會執行，而且 `claude -p` 不會詢問是否信任該目錄。只在你信任的目錄使用。
- 受管理的設定優先於替身的位址，可能把測試請求連同你的 `CLAUDE.md` 與受管理的金鑰送往其他伺服器。因此下列情況不會啟動 Claude Code，結果維持「尚未確認」：受管理的檔案設定了 `env`、`policyHelper` 或 `wslInheritsWindowsSettings`，或無法讀取；或存在 doctor 不讀取的政策，也就是伺服器快取 `remote-settings.json`、macOS 設定描述檔或 Windows 登錄檔（包括在 WSL 下）。
- 只對結果中列出的工具負責。其他工具只能依設定檔判斷，也無法得知回應的是該設定還是另一個設定。`Read` 也屬於這類：路徑含未知 placeholder 時對不到檔案，所以會放行。改寫同一個呼叫的其他 hook 仍可能抵銷還原。

`claude-code-mcp` 列出 `.mcp.json` 與 `.claude.json` 裡的 MCP server，並警告對它們的呼叫未經測試；即使 `--live` 通過也一樣，因為它只呼叫自己的測試 server。外掛或帳號提供的 server 不會列出。

## 不涵蓋的部分

- **尚未觀察到的背景請求。** 已驗證 compaction（手動、自動、被動）、`/rename`、`/recap` 與 subagent。預先計算的 compaction（需訂閱登入）、閒置 compaction、自動標題與提示建議尚未驗證（[#111](https://github.com/jwcrystal/leakshield/issues/111)）。
- **沒有 hook 時的工具執行。** 沒有加上選用的 hook，或 hook 被停用（`disableAllHooks`、`allowManagedHooksOnly`）時，工具收到的是 placeholder 而不是原值，也不會有任何拒絕。
- **不走 base URL 的流量。** WebFetch 的網域安全檢查會把 hostname（不含路徑）直接送到 `api.anthropic.com`；在 Claude Code 設定中設 `skipWebFetchPreflight: true` 可關閉。遙測、功能旗標、啟動設定、fast mode 可用性檢查與更新檢查也會直接連到各自的主機；[2026-12-29 的實測](evidence/2026-12-29-claude-code-background-requests.md)中，這些請求都沒有帶出測試密鑰。錯誤回報、Bedrock／Vertex／Foundry provider、Claude Code 雲端 session 也都不經過 proxy。
- **Server tools。** Claude Code 的 WebSearch 會把 `server_tool_use` 與 `web_search_tool_result` block 放進歷史。遮罩器不認得這些 block，所以 session 用過 WebSearch 之後，接下來的請求都會被擋。其他不認得的 block 類型也一樣。
- **圖片與 PDF**：預設 `block` 會拒絕整個請求（`API Error: 400 … [anthropic-content-block-type:…]`；Claude Code 用工具讀取的檔案則是 `[anthropic-tool-result-part:…]`），不會默默丟掉。檔案會留在對話中，所以後續輪次也會被拒絕：請開新對話，或以 `--attachments allow` 重新啟動 proxy 後繼續。設為 `allow` 後，**Claude Code 讀取的每張圖片和每份 PDF，內容都不經掃描就送出**。未掃描的只有內嵌的位元組：檔名、標題等文字會遮罩；連結、檔案 ID、類型欄位或數字含敏感值時，會拒絕請求。帶有可偵測憑證、電子郵件或 JWT 的簽章連結也算在內，這類檔案請改用內嵌方式傳送。單獨的 Azure SAS 簽章不會被偵測到。寫在位元組裡的名稱（PDF 屬性、EXIF）不會檢查。設為 `allow` 時，內嵌純文字的 document block 會比照一般文字遮罩；來源不是 PDF、網頁連結、檔案 ID 或內嵌純文字的文件會被拒絕（`[anthropic-document-source:…]`）。Proxy 看不到連結或檔案 ID 所指的內容。回應含有引用（citations）時，引用文字中的佔位符不會還原；若是非串流回應，正文也會保留佔位符。
- **大型 session。** 超過設定的請求 body 上限（預設 8 MiB，`settings.max_body_bytes`）會被擋。
- **長時間執行的 proxy。** 一個 proxy 程序最多追蹤 4096 個 Claude Code session，且不會釋放，因為 Claude Code 不會送出 session 結束的訊號。超過之後，新的 session 都會被擋，直到重啟 proxy。
- **本機磁碟。** Claude Code 的 transcript、日誌與檔案仍保有原值。Proxy 只保護模型邊界。
- **新偵測到的 signed thinking。** 如果較早的 thinking block 含有 LeakShield 現在才偵測到的值（例如新增規則之後），遮罩會改變被簽章的文字，Anthropic 會拒絕該請求。
- [README](../README.zh-TW.md#保護範圍與不保護的部分) 列出的偵測缺口在這裡同樣適用。
