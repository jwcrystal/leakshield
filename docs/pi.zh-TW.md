# pi adapter

LeakShield 用一個行程內 extension 保護 [pi coding agent](https://github.com/earendil-works/pi)。extension 在任何 provider client 建立之前包住 `globalThis.fetch`，三種支援的 wire API 上每個模型請求都會經過共用 core 遮罩，placeholder 只在安全的地方還原：助理顯示文字與本機工具參數。

已用 pi **1.6.0** 實機驗證。doctor 接受 `>= 1.6.0 < 2.0.0`，但只有 1.6.0 有實機證據。

## 運作方式

pi 每次請求才建立 provider client，並在當下解析 `fetch`（`options.fetch ?? globalThis.fetch`），compaction 與 branch summary 也一樣。因此包住全域 fetch，就涵蓋了 [OpenCode plugin](opencode.zh-TW.md) 用 wire hook 涵蓋的同一批流量，不需要 proxy，也不需要啟動器。

| 層 | 責任 |
|---|---|
| `src/adapters/pi/guard.ts` | 包住 `globalThis.fetch`：遮罩 provider 請求、在回覆中還原助理文字、讓無關的 fetch 流量直接通過、拒絕未知路由與看不到的傳輸 |
| `src/adapters/pi/extension.ts` | 綁定 pi session 與模型；模型無法保護時擋下輸入與工具；在 `tool_call` 還原工具參數 |
| `src/adapters/pi/tool-policy.ts` | pi 的 `HostToolPolicy`：read/write/edit/bash/powershell 欄位；未知與 MCP 工具一律拒絕；codemode 腳本在內層呼叫還原 |

pi 自己的 provider 流量不管 LeakShield 排在第幾個都會被守到：SDK 是每次請求才解析 `fetch`。順序影響的是其他 extension：比它早載入、且握有原始 fetch（或用它建立的 client）的 extension，送出的請求不會被遮罩。因此排第一是建議，不是 pi 本身的前提；不是第一個時 doctor 會回報。

## 安裝

LeakShield 同時是 pi 套件：manifest 指向編譯後的 extension，套件預設入口仍供 OpenCode plugin 使用。已發布的套件可這樣安裝：

```bash
pi install npm:leakshield
```

pi 支援從 0.4.0 起。要改用本機建置，請先建置 checkout，再註冊整個套件目錄：

```bash
npm ci
npm run build
pi install "$PWD"
```

pi 會寫入 `settings.packages`，依 `package.json` 找到 extension；不用再把同一份 extension 加進 `settings.extensions`。用 `pi remove <同一來源>` 移除註冊。`pi install` 不會把 `leakshield` 指令加入 shell PATH；原始碼安裝可用 `node dist/cli.js --doctor pi`，pi 管理的 npm 安裝可用 `node ~/.pi/agent/npm/node_modules/leakshield/dist/cli.js --doctor pi`（自訂 `PI_CODING_AGENT_DIR` 時請調整路徑）。

doctor 可辨識使用者設定中的 npm 與本機目錄註冊，並檢查已安裝 manifest 的入口宣告與檔案。套件、CLI、專案之間的載入順序無法確認，因此回報 `PARTIAL`。空的 extension 篩選陣列會回報停用；其他資源篩選、git 來源與僅專案註冊則維持未驗證。這是設定檢查，不代表 pi 已成功載入；安裝後仍應用合成 canary 試跑。套件安裝或載入失敗時，pi 可能只警告並繼續執行。

### 直接指定 extension 路徑

把 extension 加進 pi `settings.json`（`~/.pi/agent/settings.json`）。建議排在第一個，讓更早載入的 extension 拿不到原始 fetch：

```json
{
  "extensions": ["/absolute/path/to/node_modules/leakshield/dist/adapters/pi/extension.js"]
}
```

或用旗標啟動，`-e` 一定比 `settings.extensions` 先載入：

```bash
pi -e /absolute/path/to/node_modules/leakshield/dist/adapters/pi/extension.js
```

這是唯一在結構上保證排第一的安裝方式，但 `--doctor pi` 看不到 CLI 旗標：只用 `-e` 時會回報 NOT VERIFIED。要讓檢查有意義，就把路徑註冊進 settings。

從 checkout 使用：

```bash
npm ci
npm run build
pi -e "$PWD/dist/adapters/pi/extension.js"
```

然後檢查設定：

```bash
leakshield --doctor pi
```

`LEAKSHIELD_CONFIG` 指定 guard 設定檔，跟 Claude Code proxy 的 `--config` 一樣。沒設定時照一般搜尋順序（工作目錄的 `.leakshield/guard.config.yaml`，再找已不建議的 `config/guard.config.yaml`，最後是 `~/.leakshield/guard.config.yaml`）。指定的路徑不存在時，extension 在 pi 載入時就會丟出錯誤，pi 會以 `Failed to load extension` 結束，不會改用內建預設值執行。

extension 需要 Node.js 22.19 以上（pi 1.6 的最低版本）與已建置的 LeakShield 套件。Bun 打包的單檔執行檔不提供這個檔案；請用 npm 套件或 checkout。

## Provider 支援

guard 只會處理三種 pi wire API：

| pi `api` | 端點 | 驗證 |
|---|---|---|
| `openai-completions` | `POST …/chat/completions` | 單元測試 + 真實 pi 行程（stub，另有一次真實 provider） |
| `anthropic-messages` | `POST …/messages` | 單元測試 + 真實 pi 行程（stub） |
| `openai-responses` | `POST …/responses` | 單元測試 + 真實 pi 行程（stub） |

只要 API 是這三種之一，pi `models.json` 自訂的 provider 或 pi 內建的 provider 都能用。自訂 provider 範例：

```json
{
  "providers": {
    "commandcode": {
      "baseUrl": "https://api.commandcode.ai/provider/v1",
      "api": "openai-completions",
      "apiKey": "$COMMANDCODE_API_KEY",
      "models": [{ "id": "deepseek/deepseek-v4.1-flash", "contextWindow": 1000000, "maxTokens": 8192 }]
    }
  }
}
```

其他 API（`openai-codex-responses`、`bedrock-converse-stream`、`google-generative-ai`、Azure responses……）的 provider 流量不經過 fetch。extension 看不到，因此選到這類模型時會拒絕執行。只支援 OAuth 的帳號不在範圍內。

### 憑證

pi 保留自己的憑證與設定。extension 跑在 pi 行程內，所以不像 Claude Code proxy 能把上游憑證與 agent 行程分開：能讀環境變數或 `models.json` 的工具也讀得到。這點與同樣在行程內執行的 OpenCode plugin 一致；LeakShield 的範圍是模型邊界，不是對 host 隱藏密鑰。

## 保護範圍

- 所選模型 origin 上的每個 provider 請求：system prompt、對話歷史、工具結果與摘要請求。自動 compaction 已用真實 pi 1.6.0 跑過；branch summarization 走同一個 `completeSummarization`，由同一條傳輸涵蓋。
- 手動 compaction（`/compact`、RPC `compact`）與 `/tree` 分支摘要，在模型無法保護時會直接取消：它們不會經過 `input` 或 `before_agent_start`，光靠 fetch guard 擋不住不經 fetch 的傳輸。
- 模型形狀的 `POST` 不論送往哪個 origin 都會遮罩，不只看目前模型的 origin，所以漏掉或跳過的換模型事件不會 fail open。provider origin 上的其他路由另外分類：未知的 `POST` 一律拒絕。
- 非模型路徑、且不是 provider host 的 `POST`（例如某個 extension 呼叫 Google 的 `:generateContent`）會直接通過。路由分類只涵蓋三種支援的 API，那個端點也不是目前選定的模型；它和一般非 provider 流量一樣在這個 adapter 的範圍外。
- 送往 provider origin、但 guard 無法分類的 `POST` 會被拒絕。遮罩失敗、沒有 session、API 不支援、core 建不起來時也一樣。唯讀的 `GET`/`HEAD`（模型目錄、查詢回覆）直接通過：它們不帶對話內容，拒絕會弄壞 OpenRouter、Copilot 這類 provider 的目錄功能。
- 回覆中的助理文字會還原供顯示。pi 收到什麼就存什麼，下一個請求會再遮罩一次。
- 工具參數在執行時還原：
  - `read`（`path`、`offset`、`limit`）、`grep`、`find`、`ls`：會還原；對不到的 placeholder 可以維持字面，因為它只會比對不到。
  - `write`（`path`、`content`）、`edit`（`path`、`edits[].oldText/newText`）：會還原；還原不完整就拒絕該次呼叫。
  - `bash` 與 `powershell`：只在原值對 shell 安全的完整參數詞中還原；命令位置、選項注入、引號與 shell 特殊字元都會拒絕。
  - shell 還原範圍與 OpenCode plugin 相同：placeholder 可以是完整未加引號的參數、整詞加引號的參數、`curl`/`http` 內嵌的值，或單一結尾 `>`/`>>` 配固定檔名之前。管線、命令串接、展開、`<`/`2>` 重導向與被 token 化的重導向目標都會拒絕。沒有 placeholder 的命令不受影響。
  - 未知、MCP 與自訂工具：帶著 placeholder 就拒絕。它們的參數可能被轉送到這個 session mapping 之外的遠端服務。
  - `codemode`：腳本原始碼維持 placeholder 原樣。QuickJS 沙箱沒有網路、檔案系統與 timer，而 pi 對腳本發出的每個呼叫都會再觸發一次 `tool_call`，所以上面的規則在那一層套用；腳本呼叫未知工具時也在那裡被拒絕（ADR-0007）。腳本收到的是工具錯誤，會繼續執行。

## 與 OpenCode plugin 的一致性

兩個 adapter 實作同一份保護契約，只有 host hook 與它的涵蓋範圍不同。

共同的契約：

- 三種支援的 wire API 上，模型請求在行程內先遮罩才送出；遮罩失敗或請求形狀無法辨識時拒絕，不轉送；
- 回覆中的助理文字還原供顯示；工具參數只在實際執行邊界還原；
- adapter 看不到的傳輸在選模型時就拒絕；
- 憑證留在 host 行程；兩邊都沒有把它跟 host 隔離；
- mapping 持久化是選用，使用同一個加密 store 與同一套金鑰取得順序。

屬於 host 實作、不算契約差異的：

- 攔截面：OpenCode 用 host 的 wire hook，pi 換掉 `globalThis.fetch`。fetch 包裝額外看得到工具或 extension 呼叫模型 URL，所以 pi 可能更嚴；pi 自己的 provider 流量不會少看。
- 唯讀 `GET`/`HEAD`（模型目錄）在 pi 直接放行；OpenCode 的 hook 不會收到這種請求。
- pi 拒絕 Codex 的 WebSocket 傳輸；OpenCode 有 WebSocket frame adapter。
- pi 的載入順序會影響其他 extension；OpenCode 的 host hook 不依賴 plugin 順序。
- 未知、MCP、自訂工具帶 placeholder 時，pi 拒絕該次呼叫，OpenCode 依欄位還原（它的工具在同一個 host process 內執行；ADR-0001、ADR-0006）。

## 附件

media、image、file part 是遮罩器無法掃描的二進位內容。預設政策 `block` 會拒絕帶有這類 part 的 provider 請求。設 `LEAKSHIELD_PI_ATTACHMENTS=allow` 可送出附件，其位元組**未經掃描**——這是明確的決定，代表你為附件內容作保。未掃描的只有內嵌的位元組：檔名、標題等文字會遮罩；連結、檔案 ID、類型欄位或數字含敏感值時，會拒絕請求。帶有可偵測憑證、電子郵件或 JWT 的簽章連結也算在內，這類檔案請改用內嵌方式傳送。單獨的 Azure SAS 簽章不會被偵測到。寫在位元組裡的名稱（PDF 屬性、EXIF）不會檢查。設定值不合法時 extension 會在 pi 載入階段拋錯。extension 在安裝 guard 時讀取這個變數，改了之後要重啟 pi；只重新載入 extension 會沿用原本的政策。

| 變數 | 預設 | 意義 |
|---|---|---|
| `LEAKSHIELD_PI_ATTACHMENTS` | `block` | `block` 拒絕附件 part；`allow` 原樣送出位元組、不掃描 |

## Session 與持久化

session 檔留在 pi 原本的位置，`--continue`、`--resume`、`--session` 與 `/tree` 照常可用。

mapping 預設只在行程存活期間有效：resume 後的舊 placeholder 維持字面，需要它的 `write`/`edit`/shell 呼叫會被拒絕，唯讀工具退化成比對不到。

加密 mapping store 和 OpenCode plugin 一樣是選用，因為 pi 沒有 plugin options 通道：

| 變數 | 預設 | 意義 |
|---|---|---|
| `LEAKSHIELD_PI_PERSIST` | 關 | `1`/`true`/`yes`/`on` 啟用 store |
| `LEAKSHIELD_PI_PERSIST_TTL_DAYS` | `7` | session 保留天數；`0` 不過期 |
| `LEAKSHIELD_PI_PERSIST_PATH` | `~/.local/share/leakshield/SGP.db` | store 路徑 |
| `LEAKSHIELD_PI_PERSIST_KEYFILE` | 關 | 沒有作業系統金鑰圈時允許退回金鑰檔 |
| `LEAKSHIELD_PI_PERSIST_KEYFILE_PATH` | `~/.local/share/leakshield/sgp.key` | 金鑰檔路徑 |

金鑰取得順序與 plugin 相同：作業系統金鑰圈、選用的金鑰檔、最後才退到只留記憶體並警告。`leakshield --forget --all` 會清除 store。設定值不合法時 extension 在載入階段就拋錯：pi 會以 `Failed to load extension`、exit 1 結束，不會送出任何請求，也不會默默地在沒有 store 的情況下執行。

啟用 store 後，後續行程能在 guard 看得到的地方還原舊 session 的 placeholder：重播舊歷史的新請求，以及工具呼叫。前一個行程已經渲染過的 transcript 不會重新渲染。

## Doctor

`leakshield --doctor` 的 `pi:` 區段會回報：

- pi 執行檔與支援的版本
- extension 檔案存在
- guard 設定可載入
- pi `settings.json` / `models.json` 可讀
- LeakShield 是否註冊在 `settings.extensions`，以及是否排第一
- 所選 provider/model 是否使用三種 fetch API 之一

`leakshield --doctor pi` 只檢查這個區段。LeakShield 是 `settings.extensions` 第一項且沒有失敗檢查時 exit 0、回報 `PROTECTED`；排後面時 exit 0、回報 `PARTIAL`（pi 自己的請求仍受保護，先載入的 extension 可以繞過）。只用 `-e` 時 doctor 看不到，回報 `NOT VERIFIED`、exit 1。`--doctor claude-code` 與 `--doctor opencode` 對其他 host 做同樣的事。

## 限制

宣告的覆蓋範圍（含限定它的 residuals）由 `leakshield --doctor pi` 印出，總表在[host capability matrix](host-capabilities.md)；下列各點是操作上的後果。

- 沒載入 extension 的 `pi` 不受保護。沒載入 guard 的行程無法 fail closed。
- `pi --no-extensions`、`-ne` 或專案覆寫設定都會停用它。doctor 回報的是設定狀態，不是執行中的行程。
- pi 自己的請求不管載入順序都會被守到。比 LeakShield 先載入的 extension 可能握有原始 fetch（或用它建立的 client），送出的請求不會被遮罩；比它晚載入的會看到 guard。把 LeakShield 排第一就排除前一種情況。
- 三種 wire API 以外的 provider 一律拒絕，不嘗試保護。
- 換模型會在 `model_select` 套用，`before_agent_start` 再讀一次，`input`（run 開始前的最後一個 hook）再讀一次。`before_agent_start` 不能取消 run，所以如果某條路徑三個事件都沒觸發，就只能靠請求當下的 fetch guard；不支援的 API 一旦知道模型就拒絕，而這樣漏掉、又屬於非 fetch 傳輸的請求無法取消。
- 圖片與附件在預設 `block` 政策下會被拒絕；設 `LEAKSHIELD_PI_ATTACHMENTS=allow` 會原樣、未掃描送出其位元組。
- 這是模型邊界控制，不是 OS 出口防火牆。任何本機行程（包含使用者 shell）仍可直接送出資料；OpenCode plugin 的範圍相同，OS 層出口屬於部署問題，不是 host adapter 的缺口。
- 互動式 TUI 顯示不在這次實機驗證範圍；print mode 與 wire 腳本已涵蓋傳輸。

## 驗證

- `node scripts/e2e/run-pi-wire.mjs <pi> openai-completions|anthropic-messages|openai-responses`：真實 pi + 錄製 stub，每種格式一個請求，stub 只看到 placeholder，顯示有還原。
- `node scripts/e2e/run-pi-package.mjs <pi 絕對路徑> [--pi-version <版本>]`：建置後將 npm 打包產物安裝到隔離目錄，用真實 pi（預設 1.6.0，可用 `--pi-version` 指定）驗證套件安裝、入口發現、doctor 與移除，涵蓋三種 API。不發布套件、不用真實 provider 金鑰；依賴從 npm 安裝。見[套件安裝驗證](evidence/2026-11-24-pi-package-install.md)。
- `node scripts/e2e/run-pi-extension.mjs <pi>`：真實 pi，腳本化 read → write → edit → bash → `--continue`，原值只到得了本機工具。
- `node scripts/e2e/run-pi-codemode.mjs <pi>`：真實 pi 啟用 `codemode`，腳本帶著 placeholder：內層 `read` 拿到還原的路徑、內層自訂工具被拒絕且沒有執行，provider 收不到原值。
- `node scripts/e2e/run-pi-compaction-refusal.mjs <pi>`：真實 pi，先在受保護模型上建立對話，再切到 `bedrock-converse-stream`；手動 compaction 會被取消，provider 收不到任何請求。
- `node scripts/e2e/run-pi-config-refusal.mjs <pi>`：`LEAKSHIELD_PI_PERSIST` 設成不合法值時，pi 以 `Failed to load extension`、exit 1 結束，且沒有送出請求。
- macOS 上的真實 provider：以 print mode 對 Command Code 的 `openai-completions` 端點送出合成 canary。被問到識別字的長度與前四個字元時，模型回的是 placeholder 的；回覆會被還原，帶著 placeholder 的 `bash` 呼叫會被拒絕。這次沒有截錄請求 body，所以這是回覆面的遮蔽證據，不代表請求裡沒有其他副本。見[真實 provider 驗證](evidence/2026-11-24-pi-real-provider.md)。
- 紀錄與傳輸稽核：[2026-11-23-pi-extension.md](evidence/2026-11-23-pi-extension.md) 與 [2026-11-23-pi-fetch-gap-audit.md](evidence/2026-11-23-pi-fetch-gap-audit.md)。
