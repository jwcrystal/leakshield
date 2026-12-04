# Placeholder 原子性：token-aware rescan 與 substitution artifact

- 日期：2026-12-05
- 狀態：步驟 1–2 已實作；第一輪 review 的 blocking findings 已修正（PR #191）；property／fuzz 與 transport 路徑檢查待做
- 基線：LeakShield 0.5.11（`fd30b9c`）
- Issue：[#189](https://github.com/jwcrystal/leakshield/issues/189)
- Reviewer：`openai/gpt-6.1-sol#high`（session `ses_dbdfd3870ffeJcXSvEYYdxrNtl`），
  verdict「rework」，本文已套用其 blocking findings
- 相關：[#188](https://github.com/jwcrystal/leakshield/pull/188)（窄修，已合併）、
  [2026-12-01-split-around-owned-token.md](2026-12-01-split-around-owned-token.md)（跨 token 切分）

## 1. 問題

模型邊界的掃描分兩段：先掃原文找出要遮的 span，遮完後再掃一次輸出，確認
「原文偵測到的值都不在輸出裡」。第二段掃描看到的是遮罩後的文字，而遮罩本身
會改變比鄰文字的語意。

實際案例（WiManager）：

```
git@github.com:Wistron/WiManager.git
```

`Wistron` 是 NDA 關鍵字，遮罩後變成：

```
git@github.com:[SGP2:NDA_KEYWORD-xxxx-yyyy-zzzz]/WiManager.git
```

`classifyTransportSpan` 只接受一般的 scp path 起始字元，`[` 不在其中，於是
`git@github.com` 被當成一個新出現的 `PII_EMAIL`；它不是原文偵測到的值，所以
「原文殘留」檢查通過，但輸出不穩定，整個請求被拒：

```
[stage=prepare.mask reason=residual_sensitive_content]
```

這是 availability bug：使用者沒有送出任何未遮罩的敏感內容，只是遮罩改變了
鄰居的語意。

## 2. #188 的窄修與它的限制

#188 在 `src/scanner/remotes.ts` 加了 `PLACEHOLDER_PATH_START` /
`PLACEHOLDER_LOOKAHEAD`，讓 scp 判斷接受 `[SGP1:…]`、`[SGP2:…]` 開頭的
path。它解掉了這個具體案例，但：

- 它是**單一規則的補丁**；下一個「遮罩後語意改變」的案例會出現在別的規則。
- 它讓 `remotes.ts` 多一份 token 形狀的定義，和
  `pseudonymization.ts`、`builtin.ts`（`ISSUED_PLACEHOLDER_VALUE`）、
  `tool-restore-policy.ts`、`wire.ts`、`session-guard.ts` 各有一份，任何一份
  漂移就是漏洞或誤拒。
- 它假設「token 一定長這樣」，而不是問「這個位置是不是一個已核發的 token」。

#189 要把它換成通用機制，並刪掉這份重複定義。

## 3. 範圍：只修 false refusal

本計畫**不改**下列既有行為；任何一項要改，都另開 policy issue，不夾帶在
這個 bug fix 裡（即使最終版號因此是 0.6.0）：

- `scanOwnedTokenSpans` 的 preserve 政策：model boundary 保留
  unknown／malformed marker，strict 模式才拒絕。未知但形狀正確的 marker
  會被整段遮掉，不是自動拒絕。
- 跨 intact token 的 finding：維持 `protectStringTx` 的 union 合併與
  `coveredByUnion`；`tests/pseudonymization.test.ts` 已明確要求。
- encoded content：attributable 的 encoded input 本來就可遮；只有
  unmaskable hazard 與 strict output hazard 才拒絕。
- truncation 與其他「覆蓋未證明」的拒絕。

## 4. 安全不變量

1. 每一個原文偵測到的值，在 token 之外都不得出現在輸出裡。這裡的「偵測值」
   是**交易級集合**，必須包含 re-mask 期間新發現的值，不是只含第一輪。
2. token 的形狀與註冊狀態依既有 strict／model 政策判定；本計畫不變更。
3. corrupt 或 overlapping 的 token occurrence 依既有政策處理；intact token
   上的 crossing finding 走既有切分，不新增拒絕。
4. 覆蓋未證明（truncation、unmaskable hazard、界限耗盡）仍拒絕。

只有第 1 點的失敗代表「真的漏了敏感內容」。輸出裡若有一個 finding 不屬於
上述任一項，它只可能是 substitution artifact 或原本漏網的值；兩者再遮一次
都是安全的，但**必須**先回到第 1 點重新驗證。

## 5. 設計

### 5.1 Token grammar 單一來源

新增一個共享模組（暫定 `src/core/placeholder-grammar.ts`），集中：

- `SGP1`／`SGP2` prefix、完整 token 形狀、長度上限；
- 「已核發 token 形狀」與「near-miss」的判定；
- SGP2 的 canonical formatter 與 segment 位移。

改為引用它的地方：

| 檔案 | 目前 |
|---|---|
| `src/decision/pseudonymization.ts` | 核發與驗證自己定義形狀 |
| `src/scanner/remotes.ts` | `PLACEHOLDER_PATH_START`（刪除） |
| `src/rules/builtin.ts` | `ISSUED_PLACEHOLDER_VALUE` |
| `src/core/tool-restore-policy.ts` | 形狀／near-miss 判定 |
| `src/core/wire.ts` | literal placeholder 與 near-miss；保留它現有的 partial-prefix streaming |
| `src/core/session-guard.ts` | `textHasNearMiss` 硬編碼 SGP2 head／formatter／segment 位移 |

規則不得再自行宣告 token 形狀。

### 5.2 Representation-local 的 token ownership

token span 只在**產生它的那個表示法**裡是 ownership 證據；換一個座標系
（decoded、nested、normalized）就必須重新映射或視為空。絕不從 token 形狀的
文字反推 ownership，否則使用者貼的 `[SGP2:…]` 字面會被誤認為已核發 token。

| 掃描表示 | 傳入的 token spans |
|---|---|
| 全文直接掃（`rawScan`） | 交易 token spans 的原座標 |
| URL decoded 視圖（`urlContextHazard`） | 既有的 `segments.retained` |
| 非 token segment 的隔離掃描 | 空 |
| normalization 後重掃（`engine.ts`） | 僅在 normalization 真的保留 token 時映射，否則空 |
| `encoding.ts` 轉送的 decoded／nested payload | 空；不沿用外層座標 |

`Rule.validate` 的 context 由 `{ text, index }` 擴充為可選的 token 查詢
（`tokens?: readonly Utf16Span[]`、`tokenAt(index)`、`isTokenRange(start, end)`），
未提供時退回現行行為，既有規則呼叫端不必改。查詢用索引，不做每次 match 的
線性掃描。

如此 email 規則問的是「`user@host:` 後面是不是一個有效 token 的起點」，
而不是解析 `[SGP2:…]` 的字面形狀。

### 5.3 輸出驗證與 bounded re-mask

保留第 4 節的嚴格檢查，只改「uncovered finding」的處理。每一輪必須是完整的
交易步驟，不是只換掉 rescan 的 match：

1. 把新 finding 遮掉，同時把它的值加入交易級的 `detectedValues` /
   `detectedOriginals`。
2. 重跑 `repeatOccurrences`，讓同一值在別處的出現也一併遮掉（含 JSON key）。
3. 重跑第 4 節第 1 點的殘留檢查與 `protectJsonWithPolicy` 的最終跨字串驗證
   （含既有的 seeded retry）。

少了第 1、2 步，就可能出現「只遮了新 match、舊 occurrence 還在、殘留檢查
因為不知道那個值而通過」的漏洞。

終止條件是**零 uncovered findings**，不是文字穩定。界限同時包含最大輪數與
最大新增 token 數；超出界限就拒絕，並完整回滾這一輪的所有 token 與 mapping。

診斷計數／log 用 `post_substitution_remask`，不宣稱已經證明該 finding 是
artifact。

### 5.4 Crossing findings

re-mask 的 finding 若跨過 intact token，沿用 5.1 之前就存在的切分與 union
規則處理，不因此拒絕。corrupt／overlapping 的 token occurrence 仍依既有
政策處理。

## 6. 測試矩陣

- **Classifier**：token-aware 的 scp 判斷，不再解析 token 形狀；一般
  `user@host:path`、port、括號散文、巢狀 URL 行為不變。
- **回歸**：敏感字串在 scp path 第一段（#188 案例）可保護；URL userinfo、
  path 關鍵字案例。
- **Representation**：位移過的 offset、Unicode 前綴、nested decoding、
  使用者自貼的外來 marker，都不得因為帶入錯誤座標而豁免真 finding。
- **Artifact**：只有置換後才會 match 的自訂規則會被 re-mask，不再產生
  `residual_sensitive_content`；重複值出現在觸發字串前後與 JSON key 時仍被遮。
- **Cascade／界限**：連續多輪才穩定的案例、界限耗盡時的拒絕與回滾。
- **嚴格面**（依既有政策，不改行為）：原文值在 token 外殘留仍拒絕；
  unmaskable hazard 仍拒絕；truncation 仍拒絕。
- **Property/fuzz**：protect 之後，任何原文偵測值不得在 token 外出現在輸出；
  re-mask 迴圈在界限內終止。
- **效能**：長字串與大量 finding 不使 rescan 變成二次複雜度。

新測試必須在改動前先紅。

## 7. 分階段與 blast radius

每個 seam 動手前先跑 GitNexus impact：

| 目標 | 呼叫端 |
|---|---|
| `Rule.validate` 簽章 | `src/scanner/engine.ts`、`src/rules/builtin.ts` |
| `scanTextInternal` | `scanText`、`scanTextWithDecoding`、`rawScan`、`urlContextHazard` |
| `scanOwnedTokenSpans` | `protectTextForModel`、`protectJsonForModel` |
| `protectStringTx`／`protectJsonWithPolicy` | 交易、重複值與重試邏輯 |
| `classifyTransportSpan` | email 規則的 `validate` |
| `textHasNearMiss` | `src/core/session-guard.ts` 的呼叫端 |

順序：

1. token-aware context 與 representation-local 座標（先讓 #188 的補丁變成
   多餘並刪除）。
2. 交易級 re-mask 與 artifact 政策。
3. property／fuzz 測試。

## 8. DoD

- #188 的 `PLACEHOLDER_PATH_START` 與重複 grammar 移除。
- substitution-only finding 不再造成 `residual_sensitive_content`；真正的原文
  殘留、unmaskable hazard、truncation 仍 fail-closed。
- 第 3 節列出的既有行為沒有改變（由既有測試守住）。
- `npx vitest run`、`npx tsc --noEmit`、adapter matrix 通過。
- CHANGELOG 條目。

## 9. 未決

- 版號：功能上是修 false refusal，但動到核心 rescan；依最終 diff 再定
  0.6.0 或 patch。
- bounded re-mask 的輪數與 token 數上限值。
- `scope=transport` 的路徑是否也帶 token spans（目前傾向不帶，維持 5.2 的
  空集合規則）。
