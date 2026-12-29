# 防護邊界清單驗收：背景請求、初始化失敗、取消重試、compaction、branch／subagent、proxy 旁路

- 日期：2026-12-11
- 基線：0.5.17（`a1ba5f2`）
- 狀態：現行（清單驗收；只新增回歸測試，沒有原始碼變更）
- 重跑：`npx vitest run`（102 個檔案、2371 個測試）、`npx tsc --noEmit`

## 範圍與方法

這份紀錄把待辦清單的六個情境逐項寫成可重跑的回歸測試。除了 `proxy-bypass-verification` 會讀 capability 宣告外，其餘都是元件層測試：mock host hook、in-process stub provider、不連外網。目的不是重做既有 E2E，而是把清單的「測試／驗收」釘在會擋回歸的位置。

分成兩層，避免三個 adapter 各有一套驗收標準：

- **L1 共同契約**：`tests/adapter-protection-boundary-matrix.test.ts` 用同一組 synthetic secrets 與同一個 recording upstream（`tests/support/protection-fixtures.ts`），把「並行請求、取消後重試、初始化失敗 0 轉送、未知 route 0 轉送」跑過 Claude Code proxy、OpenCode wire hooks、pi fetch 邊界。
- **L2 host 專屬**：其餘六個檔案只測各 host 才有的語意（OpenCode 的 title／generate／compaction kind、branch delete event、plugin 註冊路徑、capability 宣告等），不重複定義安全標準。

結論：六項現況都符合驗收，沒有需要修的原始碼缺陷。新增的檔案是覆蓋缺口，不是行為變更。

## L1：跨 adapter 共同契約

`tests/adapter-protection-boundary-matrix.test.ts`（12 個測試，3 個 adapter × 4 個案例）：

| 案例 | 驗收 | 結果 |
|---|---|---|
| 並行請求與 mapping 穩定 | 同一 session 的兩個並行請求都遮罩；各自回覆只還原自己的值；下一回合重用相同 placeholder | PASS |
| 取消後重試 | 被取消的那次只有 1 個已遮罩的 upstream 請求；重試在被取消的請求仍未結束時就重新遮罩、可還原，且沿用同一 placeholder | PASS |
| 初始化失敗 | core 建不起來時，三個 adapter 的 upstream 請求數皆為 0 | PASS |
| 未知 route | 各 adapter 的未覆蓋路徑 upstream 請求數皆為 0 | PASS |

## L2：host 專屬語意

| 項目 | 新測試 | 驗收斷言 | 結果 |
|---|---|---|---|
| P0 背景請求隔離 | `tests/background-request-isolation.test.ts` | 同一 session 的前景與 title／generate 共用一份 mapping，但 snapshot 不互相覆寫；交錯送出、逆序回覆時只還原自己 session 的 placeholder；被拒的背景請求不改寫前景或重試的 mapping；所有已送出的 body 不含原始值 | PASS |
| P0 Policy 初始化失敗 | `tests/policy-initialization-failure.test.ts` | 政策檔無效、明確指定的政策檔缺失、core 建不起來時：12 個 hook 全部 fail closed、`provider.transform` 未註冊、轉送計數 = 0 | PASS |
| P0 取消與重試競速 | `tests/cancellation-retry-race.test.ts`、L1 matrix | remask 後保留 `AbortSignal`（取消會傳導）；被取消的那次只送出一個已遮罩的 upstream 請求；重試在被取消的請求仍未結束時重新遮罩、重用同一 placeholder、回覆可還原；pi fetch 邊界把 `AbortError` 原樣往上拋，不當成遮罩失敗 | PASS |
| P1 Compaction 映射連續 | `tests/compaction-continuity.test.ts` | compaction 重用既有 placeholder、新值在同一 session 穩定；被拒的 compaction 中，前面可遮罩的 leaf 也不會被部分改寫；其他 session 取得自己的 placeholder，且不能還原原 session 的值 | PASS |
| P1 Branch／subagent 隔離 | `tests/branch-subagent-isolation.test.ts` | 子 session 不繼承父 session 的 mapping；父 token 在子 session 的 outbound 與回覆中都維持字面；刪除子 session 不清父 session；只有同一 session id 經加密 store 水合才允許繼承，且父 session 水合後子 session 仍不能還原父 token | PASS |
| P1 Proxy 旁路 | `tests/proxy-bypass-verification.test.ts` | Claude Code proxy 拒絕未知 route（upstream 0 次）且不跟隨 307（僅 1 次、body 已遮罩）；pi 拒絕非 fetch transport 與未知 route（upstream 0 次）；OpenCode wire 模式拒絕 `/alpha/generate`；hook-only 不註冊 outbound hooks，且宣告 nonFetch `unknown`、verdict 為 PARTIAL；三個 host 的 `assertCapabilities` 全數通過 | PASS |

## 與既有覆蓋的關係

清單項目本來就散落在既有測試裡，新檔案只補缺口並提供單一驗收入口：

- `tests/adapter-protection-matrix.test.ts`：三個 adapter 的 summary 請求、重試與 session 切換（現在與 L1 共用 `tests/support/protection-fixtures.ts` 的 secrets 與 recording upstream）。
- `tests/opencode-transparent-recovery.test.ts`：kind 與 model 的 scoped 還原、未知 route、串流取消。
- `tests/opencode-transparent-aisdk.test.ts`：abort 與網路錯誤不被改寫成守衛拒絕。
- `tests/claude-code-proxy.test.ts`、`tests/pi-guard.test.ts`：route／transport 拒絕與 redirect。
- `tests/capabilities.test.ts`、`tests/host-capabilities.test.ts`：未覆蓋路徑必須有 note／residual／tracking issue。
- `tests/transparent-persistence.test.ts`：同一 session 跨行程水合。

## 審查修正（2026-12-11）

合併後的 blocking review 指出三處測試不足以支撐原本的宣稱，這一輪補上：

- 取消與重試改成真正重疊：upstream 把被取消的請求壓住，重試先完成並還原，才釋放被取消的那次。
- branch／subagent 的持久化負向案例改由「子 session 回覆引用父 token」驗證，確認父 session 水合後子 session 仍不還原。
- compaction 的拒絕案例讓前面的 `system` leaf 含可遮罩值，後面的結構 id 才失敗，據此支撐「不做部分改寫」。

## 已知限制

- 這是元件層證據。host 的實際排程、真實 provider 與真實取消時序仍要靠 E2E 與實機紀錄，例如 `scripts/e2e/run-boundary.mjs` 與 `docs/evidence/2026-11-27-production-readiness.md`。
- 背景請求的辨識依賴 host 傳入的 hook 名稱；若 host 把背景摘要走 `context`，守衛會按 primary 處理（既有設計，不是本清單能從 adapter 內分辨的訊號）。
- Proxy 旁路驗的是受控路徑與宣告本身。未受控的路徑（Bedrock／Vertex／Foundry、Claude Code 雲端 session、pi 非 fetch transport）仍是 `outside` 或 `refused`，以 capability 表為準。
- 取消語意不是三個 adapter 完全相同：pi 與 OpenCode 把 `AbortError` 原樣往上拋，Claude Code proxy 的 `send` 會把 upstream 中止收斂成 502，不會轉送或重試。L1 因此只共同斷言「不轉送原始內容、重試重新遮罩」，abort 型別留在 pi／OpenCode 的 L2 測試。
