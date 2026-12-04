# Encoding detection 設計 review 與分階段實作計畫

- 日期：2026-12-03
- 狀態：review 完成；步驟 1-4、#177、步驟 5、5.6 已合併；5.3 doctor 回報已實作（PR 待開）
- 基線：LeakShield 0.5.9（`3927000`）
- Reviewer：`zai-coding-plan/glm-5.4`（session `ses_dc5a8ca44ffeUI53YQ7yf2DCz0`）
- 一致性 review：`zai-coding-plan/glm-5.4`（session `ses_dc5948725ffeACqEg7NxVODvCF`），已套用其修正
- 相關：#48（encoded findings 改為遮罩）、#46（同形字折疊）、#172（allow-mode 附件）

## 1. 結論

1. 真正該先修的是案例 A/B 的 availability bug：`decodedFindingsAttributable` 的
   normalization 檢查以**整個 segment** 為單位，字串任何位置有一個零寬字元或
   同形字就回 `false`，即使它離編碼候選很遠。這與三項設計提案無關，可獨立修。
2. 三項提案中：
   - 提案 2（解碼時建 offset map、掃描與定位共用結果）方向正確，但要一起把
     `runs`／`attributable` 放進掃描結果，否則重複定位不會消失。
   - 提案 1（boolean → depth）必須排在提案 2 之後，且遷移要保留舊 key。
   - 提案 3a（encoded-FP allowlist）與 3b（`SENSITIVE_HINT` gate）**不做**：
     兩者都是可繞過的漏報或 bypass 設計。
3. 成本問題改用三個 lossless 手段處理：以解碼後文字去重、解碼後移除非可列印
   字元再掃、解碼量預算超額時 fail closed。

## 2. 現況

- `settings.encoding_detection` 預設 `false`（`src/config/loader.ts:62`）。
  OpenCode plugin、pi extension、Claude Code proxy 三個轉接層強制 `true`
  （`src/adapters/opencode/plugin.ts:21`、`src/adapters/pi/extension.ts:55`、
  `src/adapters/claude-code/cli.ts:28`），CLI 可用
  `--enable-encoding-detection` 臨時開啟（`src/transports/cli.ts:255`）。
- `scanTextWithDecoding`（`src/scanner/encoding.ts:223`）對原文、去零寬、
  折同形字三種來源各自找 Base64／URL／Hex 候選，解碼後呼叫
  `scanTextInternal` 全掃；**不做遞迴**。
- 解碼後的 finding 由 `anchorDecodedFindings`（`encoding.ts:442`）改寫成原文
  span。定位只跑在原文上（`locateEncoded`／`locateEncodedRuns`，
  `encoding.ts:541`），stripped／folded 來源的候選沒有可映射的位置。
- `decodedFindingsAttributable`（`encoding.ts:396`）先做整段 normalization
  檢查（`encoding.ts:403`），接著做 evasion 檢查（`encoding.ts:404-405`），
  再檢查每個 decoded match 是否被 located run 或 direct match 覆蓋
  （`encoding.ts:410-420`）。
- 模型邊界在遮罩後還有一道嚴格 rescan
  （`src/decision/pseudonymization.ts:1121` 的 `scanForModelBoundary`），
  `encodedMaskable` 預設 `false`；CLI／Web 另有 `redactAndVerify` 重掃
  （`redaction-verifier.ts:89`），而 `encoding_detected` 的 finding 一律算
  殘留（`redaction-verifier.ts:67`）。
- 偵測／解碼／全掃會重跑，成本至少 3 倍。兩條路徑各自的進入點：
  - `protectText`：`scanTextWithDecoding`（`encoding.ts:247-313`）→
    `decodedFindingsAttributable` 內 `locateEncoded`（`encoding.ts:404`，
    經 `pseudonymization.ts:498`）→ `pseudonymization.ts:1006` 的
    `locateEncodedRuns`。
  - `scanText`（CLI／Web／`redactAndVerify`）：`scanTextWithDecoding` →
    `anchorDecodedFindings` 內 `decodedFindingsAttributable`
    （`encoding.ts:462`）→ 同函式內 `locateEncodedRuns`
    （`encoding.ts:492`）；`engine.ts:371-375` 是唯一的進入點。
  - 文字含 `+` 時 `locateEncoded` 會再跑一次 `locateUrl`
    （`encoding.ts:577-585`），所以 3 倍是下限，不是上限。
- `urlContextHazard`（`pseudonymization.ts:553-648`）處理跨已簽發 token 的
  percent seam，與一般 segment 解碼不同，**不可因為刪除 ±50 視窗而順手刪掉**。

## 3. 實測事故 A/B

### 案例 A：讀測試檔後整個 session 被擋

- 觸發：agent 讀 `tests/encoding-redaction.test.ts`（7,744 字），下一個模型
  請求被 `prepare.mask reason=encoded_content` 拒絕。
- 本機以 `dist` 重現（未把內容送給模型）：
  - decoded results：2，decoded findings：2
  - `locateEncodedRuns`：3 個 run
  - 略過 `encoding.ts:403` 後，run coverage 為 `true`（28、21 字的 match
    與 run 完全對得上）
  - `decodedFindingsAttributable`：`false`
  - 整段字串的零寬字元數：1（位置與編碼候選無關）
- 結論：不是遮不掉，是檢查粒度錯了。

### 案例 B：模型自己的 reasoning 被擋

- 82 KB reasoning 裡出現 4 個 Cyrillic `U+0430`（討論同形字時寫出字元
  本身），同一段字串另有一段 percent 編碼命中。
- 把同形字折疊後 attribution 就變 `true`（1 條命中、被 run 完整覆蓋）。
- 結論：只要同一字串同時有「任何同形字」與「任何可解碼的秘密」，整段就
  被拒，即使兩者無關。

### 根因與安全邊界

`encoding.ts:403` 是唯一讓兩個案例失敗的檢查。`encoding.ts:410-420` 的
coverage 已足以證明「每個 decoded match 都等於或包含於某個 located run 或
direct match」。403 唯一多抓的情形是：藏在 stripped／folded 來源的候選 H，
其 finding 與某個可見 run V（或 direct match）解出相同的值，或包含於其中；
遮掉 V 之後 H 仍在。這種情況由兩條路徑各自的 backstop 接住：

- `protectText`：模型邊界的嚴格 rescan
  （`pseudonymization.ts:1121`）會再看到 H 並拒絕。
- `anchorDecodedFindings`（CLI／Web／`decide`）：只要有任何 decoded
  finding 來自 stripped／folded 來源就直接不錨定 offsets（步驟 1 的來源
  guard），hidden run 不會被部分遮罩。`redactAndVerify`
  （`redaction-verifier.ts:67`、`:89`）仍是第二道。

因此 403 對安全是冗餘的，代價卻是 availability：任何 agent 讀到含編碼
fixture 與零寬素材的檔案，或自己在推理裡打出同形字，整個 session 之後的
每個請求都會被擋。

## 4. Review verdict

| 項目 | verdict | 理由 |
|---|---|---|
| 1. `encoding_detection: boolean` → `depth: 0\|1\|2`＋預算 | adjust | 必須等共用解碼常式與 offset map 先落地；先只改名 `0\|1`、行為不變；三個 host 維持 1 |
| 2. `decodeSegments(text) -> {decoded, map}`、刪 ±50 視窗 | adjust | 方向對；要讓 `ScanWithDecodingResult` 直接帶 `runs`／`attributable`，否則仍是 3x；`urlContextHazard` 要改用同一份結果重寫，不能刪 |
| 3a. encoded-FP allowlist（data URI／鎖檔／PEM） | no | 前綴與 magic bytes 都可被繞過；PEM body 解碼是第二道防線 |
| 3b. `SENSITIVE_HINT` gate | no | 直接漏報 bearer、AWS key、JWT、Slack token、所有 PII 與 `ENV_SECRET` 精確值 |

### 4.1 為什麼不做 3a

- 以候選文字比對：`data:*;base64,` 或 `sha512-` 後面可以接任何 payload。
- 以解碼後 magic bytes 比對：magic bytes 後面接秘密同樣可繞過。
- 三個條目其實不需要 allowlist：圖片、鎖檔雜湊、PEM body 解碼後多為
  二進位，掃不到規則；成本在提案 2 把 3x 降成 1x 後就不顯著。
- PEM 另有風險：`pem-private-key` 可用 `rule_overrides` 關掉，body 解碼
  是第二道防線，allowlist 等於拆掉它。第二道防線主要在 header 本身被規則
  關掉或被打散時發揮作用；body 解碼成二進位本身通常掃不到文字規則，不是
  一般情況的主力。
- 要降成本應採 lossless 做法：移除非可列印字元後掃剩下的部分，而不是跳過。

### 4.2 為什麼不做 3b

`SENSITIVE_HINT` 只有 `api|key|secret|token|password|sk-|ghp_|gho_`。解碼後
不含這些字的真秘密包括：隨機 bearer、AWS access key（`AKIA` 開頭）、JWT
header/payload、Slack token、email/電話/身分證/IBAN，以及 `.env` 的
`addExactValueFindings` 精確值。gitleaks 與 TruffleHog 都是解碼後跑全部
規則，沒有 keyword gate；對齊 gitleaks 的理由反而反對這項。

替代的 lossless gate：

1. 掃描與定位共用同一份解碼結果（殺掉 3x）。
2. 以**解碼後文字**去重，而不是候選文字（`firstSighting`，`encoding.ts:240`）。
3. 解碼量預算，超額 fail closed（獨立理由 `decode_budget`；doctor 顯示
   常數與 fail closed 行為）。
4. 解碼後移除非可列印字元再掃。

### 4.3 Review blocking 對照

前一輪 review 共列 7 條 blocking（5 條漏報、2 條大規模誤拒），文件中的落點：

| # | Review blocking | 文件落點 |
|---|---|---|
| 1 | 舊 `encoding_detection` 被 zod 靜默剝除 | §7、D3 |
| 2 | `SENSITIVE_HINT` gate 漏報 | verdict 3b、§4.2、D2 |
| 3 | allowlist 可被前綴／magic bytes 繞過 | verdict 3a、§4.1、D2 |
| 4 | 解碼預算不能默默跳過 | §1.3、§4.2、步驟 3.3 |
| 5 | 提案 2 不可順手刪掉 `urlContextHazard` | §2、verdict 2、D4、步驟 4.3、§9.9 |
| 6 | 案例 A/B 要獨立修，不能只靠提案 2 | §1.1、步驟 1 |
| 7 | 提案 1 不可先於提案 2，host 不可改成 2 | verdict 1、D5、步驟 5.6 |

## 5. 決策

- **D1**：先修 A/B。短期以來源標記（raw／stripped／folded）取代整段
  normalization 檢查；只解掉「不在候選內、也不在 URL ±50 視窗內」的零寬／
  同形字。stripped／folded 來源的 decoded finding 仍拒絕，等 offset map
  落地後再改成可遮罩。
- **D2**：不做 allowlist 與 hint gate；成本用 lossless 手段處理。
- **D3**：`encoding_detection` 保留為 deprecated 輸入，新增
  `encoding_depth`（schema 內 optional，解析後才補 0；不加 `.default()`）。
  `true` 且未設 depth → 1；兩者衝突 → 載入失敗（fail closed）。depth 2
  在步驟 5.6 開放 schema 前載入失敗。三個 host 以 `max(depth, 1)` 強制至少 1。
- **D4**：`decodeSegments` 與 offset map 是提案 2 的核心；`runs` 與
  `attributable` 進 `ScanWithDecodingResult`，呼叫端不再各自 locate。
  `urlContextHazard` 保留，改用同一份 `decodeSegments` 重寫。
- **D5**：depth 2 只在 D4 完成、map 可組合後開放；三個 host 不要趁遷移
  改成 2。

## 6. 分階段實作

### 步驟 1：修 A/B 根因（獨立、小）

1. `scanTextWithDecoding` 為每個 pushed 的 decoded result 標記來源
   （`raw`／`stripped`／`folded`）。`sources` 是 Set，去重後索引會位移，
   來源要用「字串是否等於 `text`／`stripped`／`folded`」判斷，不能依索引。
   型別落點是 `encoding.ts:211` 的 `decoded: ScanResult[]`，消費端在
   `encoding.ts:448-450` 與 `pseudonymization.ts:473-484`。
   候選去重不能只看候選文字：用 stripped 的 code-unit index map 把
   stripped／folded 的候選 span 映回原文，若原文該 span 不等於候選（中間有
   零寬，或折疊改變了同形字），就是 hidden occurrence，必須重新解碼並標成
   非 raw；否則 hidden run 會被當成可見 run 的 duplicate，只遮到可見那一份。
   不要用出現次數計數：URL 的 ±50 候選視窗會重疊，計數會漏；也不要把整個
   來源字串放進快取 key。
2. 刪除 `encoding.ts:403` 的整段 normalization 檢查。
3. `segmentDecodingHazard`（`pseudonymization.ts:464`）在「有 decoded
   finding 來自非 raw 來源」時維持拒絕。`anchorDecodedFindings` 也要加同一
   個 guard：非 raw 來源的 finding 不錨定 offsets；`decide`／redaction 路徑
   沒有 universal rescan，不能只靠 `redactAndVerify`。以下註解在步驟 1 後
   會變成錯的，要一起更新：`encoding.ts:378-386`、
   `pseudonymization.ts:476-481`、`pseudonymization.ts:665-669`、
   `pseudonymization.ts:988-992`。
4. 回歸測試：
   - 案例 A：整段字串含遠離候選的零寬字元（實測離最近的 percent run
     超過 50 個單位），仍可遮罩並送出。
   - 案例 B：同形字在 percent run 的 ±50 視窗外時可遮罩；在視窗內仍拒絕，
     要等步驟 4.2 與 4.5 一起落地才會精確。文件不再宣稱步驟 1 能保證案例 B。
   - 守門測試：hidden run H 與可見 run V 解出相同（或包含）的值時，
     `protectText` 與 anchor 路徑都維持 fail closed。`protectText` 由
     `segmentDecodingHazard`／`pseudonymization.ts:1121` 的 rescan 接住；
     anchor 路徑由新增的來源 guard 接住，`decide` 不會產出 redacted
     content。
   - 既有「zero-width 在 run 內就 fail closed」行為不變（來源會是 stripped）。

驗收：`npx vitest run`、`npx tsc --noEmit` 綠；案例 A 的 `protectText` 不再
回 `encoded_content`，`scanText` 路徑產生帶 offsets 的 anchored finding；
hidden H/V 在 anchor 路徑仍不錨定。`redactAndVerify` 對純編碼內容維持
`verified: false`（`redactText` 不重寫編碼內容，這是既有契約）。
review 估「約 20 行」只是樂觀估計，實際觸點（含型別與四處註解）會更多。

實作結果（2026-12-03，PR #174）：`tests/encoding-hidden-source.test.ts`
新增 11 個測試（含 URL 重疊視窗與 45k 候選的效能回歸）；全套
`npx vitest run` 2,246 passed、`npx tsc --noEmit` 綠。以真實的
`tests/encoding-redaction.test.ts`（7,744 字）重跑，`protectText` 從
`encoded_content` 變成成功遮罩；hidden run 與可見 run 解出同值時，
`decide` 不產生 redactedContent／safePreview，`protectText` 仍維持
fail closed。

> 注意：`tests/encoding-redaction.test.ts` 本身同時含編碼 fixture 與零寬
> 素材，在未修好的 0.5.9 上讀它會讓 guarded session 被擋。修改此檔時不要
> 把檔案內容貼進模型請求；必要時用隔離的 CLI（複製 `opencode.json`、移除
> LeakShield plugin entry、`OPENCODE_CONFIG` 指過去）處理。

### 步驟 2：掃描與定位共用結果（行為不變）

1. `ScanWithDecodingResult` 新增 `runs` 與 `attributable`。步驟 4 之前，
   `runs` 只能收 raw 來源的 run（今天的 `locateEncodedRuns` 只跑原文，
   `encoding.ts:523-529`），否則 stripped／folded 的候選會拿到錯的 span。
2. 三個消費端改用掃描結果：`pseudonymization.ts:498`、
   `pseudonymization.ts:1006`、`anchorDecodedFindings`
   （`encoding.ts:462` 與 `encoding.ts:492`，`scanText` 路徑的唯一入口是
   `engine.ts:371-375`）。不再各自呼叫 `locateEncoded`／`locateEncodedRuns`。
3. 行為零變化；`tests/benchmark/encoding-detection.test.ts` 把關成本。

實作結果（2026-12-03，PR #175）：`segmentDecodingHazard` 回傳該 segment 的
`runs`，`scanForModelBoundary` 收集並加回 full-text offset，`protectStringTx`
直接使用，不再重跑 `locateEncodedRuns`。`anchorDecodedFindings` 改用
`scan.runs`／`scan.attributable`。locator 一律執行，不能因為 decoded
findings 為空就跳過：只有 `+`、沒有 percent candidate 的 URL run 仍會把
`+` 當空白而找到 NDA 命中，這是舊 `protectStringTx` 既有的涵蓋範圍。
全套 2,247 tests 綠、`tsc` 乾淨；同一台機器上的測試時間由約 7.5s 降到約
4.2s。

### 步驟 3：lossless 成本優化

1. 以解碼後文字去重，取代以候選文字去重；hidden occurrence 仍要留下
   來源標記。
2. 解碼後移除非可列印字元再掃（不是跳過）。延後到步驟 4：這個轉換必須
   和 locator 的 per-unit map 共用同一份結果，否則 match_text 對不上會變成
   大量 fail closed；等 `decodeSegments` 一起做。
3. 解碼量預算：常數先採 `2 x max_chars`，超額 fail closed 並回
   `decode_budget`。doctor 顯示常數與行為延後到步驟 5（設定整理時一起
   做）；目前 `prepare.mask` marker 已會帶 `reason=decode_budget`。
4. 不新增設定選項，直到有實測需求。

實作結果（2026-12-03，PR #176）：`consider()` 以 `${kind}\\0${decoded}` 去重
掃描，但保留 hidden 來源標記；`decodedUnits` 超過 `2 x max_chars` 時停止
解碼。定位器與掃描共用同一個 `DecodeState`（預算＋payload 快取），超額後
不再解碼或掃描，也不會回傳部分 runs。`scanTextWithDecoding` 回
`budget_exceeded`，並在自己的結果裡加一個無 span 的 `ENCODED` HIGH finding
（`safe=false`），`anchorDecodedFindings` 的 fail-closed 路徑也保留它，直接
使用 exported scanner 的 consumer 不會 fail-open。inline 路徑回
`decode_budget`。定位器入口（含 plusAsSpace 兩輪）在預算耗盡時直接回空
runs，不再建 map 或解碼；候選偵測本身仍可能先建陣列，這不是整條管線的
記憶體硬上限（reviewer 非阻塞提醒）。新增
`tests/encoding-decode-budget.test.ts`；全套 2,249 tests 綠、`tsc` 乾淨。

### 步驟 4：offset map（拆成 4a／4b）

#### 4a：hidden run 可遮罩（已完成）

stripped／folded 來源的 run 用現有 index map 映射回 raw span，與 raw runs
合併後參與 attribution；`decodedFindingsAttributable` 不再要求「全部來自
raw」。hidden occurrence 只能由 hidden source 定位出的 run 覆蓋：hidden
decoded 數量多於 hidden runs 時仍 fail closed，不借用另一個可見 run 的
match_text；同一 span 的多個 run 合併 findings，保留最高 severity。

實作結果（2026-12-03，PR 待開）：`scanTextWithDecoding` 在有非 raw decoded
finding 時，對 stripped／folded 再跑一次 locator，用 `mapToRaw` 把 span 映
回原文；同 span 的 runs 合併 findings／decodedMatches 並取最高 severity，
不再只留第一個。`DecodedScanResult` 記錄 candidate 的來源、位置與編碼種類；
hidden finding 只有在「隱藏點落在編碼區」時才要求同來源、覆蓋該點、
decodedMatches 相符的 hidden run。URL 的 ±50 前後文差異若不在 percent run
內，視為可見 run 的視窗變體，不額外要求 hidden run；落在 percent run 內則
不能借用可見 run。locator 映射不到的 hidden suffix 仍拒絕，等 4b 的 offset
map。測試翻轉：#46 的同形字／零寬編碼秘密、#48 的 hidden run、zero-width
在 run 內、`decide` 的 hidden duplicate，改成「遮罩且可還原」；#48 的
hidden suffix + 完整副本仍維持 fail closed。percent run 範圍每個來源只建一次
索引，避免每個 candidate 重掃整段來源；新增 168k 字元／8,000 個 hidden URL
occurrence 的回歸測試。全套 2,251 tests 綠、`tsc` 乾淨。

#### 4b：decodeSegments 與 ±50 視窗（已實作）


1. `decodeSegments(text)` 回 `{ decoded, map }`；map 同時支援
   「編碼字串 → 解碼字串」與「raw → stripped」（零寬移除要建 index map；
   折同形字在 stripped 上是 1:1，但仍以建表實作，不假設 identity，並加
   一個 pin 住長度保持的測試）。
2. 刪除掃描端 ±50 context 視窗；`locateUrlRuns` 的 per-unit map 改成
   `decodeSegments` 的輸出。`+` 的兩種詮釋（空格／字面）與 token 片段
   保留原樣都要成為 `decodeSegments` 的明確參數，不要留在呼叫端。
3. `urlContextHazard` 改用同一份 `decodeSegments` 重寫：token 片段保留
   原樣、只解碼非 token 片段，移除硬編碼的 `URL_CONTEXT_UNITS = 50`。
4. 刪除 coverage 的子字串比對（`encoding.ts:412-418`）；沒有視窗就沒有
   裁切。
5. hidden run 的映射已在 4a 完成；4b 保留 source tag（供 hidden 判定與
   映射），不需要再移除。
6. 巢狀解碼：`tryDecode*` 層級共用常式，內層只呼叫 `scanTextInternal`，
   絕不回到 `scanText`；`segmentDecodingHazard` 的 `was_truncated` 檢查
   （`pseudonymization.ts:473-475`）要涵蓋巢狀結果。
7. 拿掉視窗後，URL evasion 的判定（`encoding.ts:668`）會從視窗內變成整段
   文字；這是唯一新增的拒絕來源，屬於正確的 fail closed。

回歸測試與驗收：

- hidden run 與 zero-width-in-run 的測試已在 4a 翻轉：含零寬的 run 被
  placeholder 整段取代，不再拒絕。
- `decide` 的 masked 輸出不再含 hidden copy；`redactAndVerify` 仍因
  `redactText` 不重寫 encoded 內容而回 `verified:false`（既有契約）。
- 既有跨 token percent seam 測試全綠。
- 成本基準從 3x 降到 1x。
- `npx vitest run`、`npx tsc --noEmit` 綠。

實作結果（2026-12-03，PR 待開）：`decodeSegments(text, { plusAsSpace, retain })`
回 `{ decoded, map, retained, changed }`；`map` 是每個 decoded UTF-16 unit 的
來源 span 與 hot 標記。malformed percent run 只讓自己保持 literal，不再讓
整個視窗放棄解碼。掃描端每個來源只做一次 whole-source URL 解碼，
`DecodedScanResult` 帶 `findingSpans`（每個 finding 的來源 span），hidden
attribution 改成 per-finding span，同一個 decoded 值不會再借用另一個
occurrence 的 run；coverage 的子字串比對改成精確 set membership。
`locateUrlRuns` 與 `urlContextHazard` 共用同一份 `decodeSegments`；
`URL_CONTEXT_UNITS = 50` 與 `URL_PERCENT_RUN` 刪除，token 片段以 `retain`
保留原樣。4a 留下的「映射不到的 hidden suffix」因此可以遮罩（測試由拒絕翻成
遮罩＋還原）。

副作用與刻意變更：
- malformed percent（`%zz` 不構成 run；`%FF` 這種無效位元組留在自己的 run）
  不再讓整個候選跳過解碼，同段文字裡有效的 run 仍會解碼。這是移除視窗後
  唯一合理的 policy，也讓 malformed escape 不能用來壓掉鄰近的 crossing。
- 三個來源各做一次 whole-source URL 解碼，不再計入 decode budget：那是
  結構上 O(n) 的工作，計入會讓「大段多語文字＋一個 percent run」誤觸
  `decode_budget`。budget 保留給可重複的 Base64／Hex 候選解碼，測試改用
  `max_chars: 10` 的候選量測。
- hidden attribution 的 run 查詢以 span 建索引（精確命中 O(1)，重疊情形才
  回退線性搜尋）；percent run 判定改用 per-source mask。

效能（同機、143,129 字元、4,000 個 percent run）：`scanTextWithDecoding`
平均 50.1ms → 24.4ms；168,000 字元／8,000 個 hidden occurrence 首次掃描
2.7s → 1.8s（後者主要成本是規則掃描本身）。全套 2,263 tests 綠、`tsc` 乾淨；
以真實的 `tests/encoding-redaction.test.ts`（7,813 字元）重跑，`protectText`
成功遮罩。

### 步驟 5：提案 1（設定與 depth）

1. `types.ts:52`、`loader.ts:62` 改為 depth；保留 deprecated
   `encoding_detection`（見 D3）。設定消費端 `engine.ts:371` 與
   `adapters/opencode/doctor.ts:877` 的 `isolateRule` 要一起改，tsc 會抓。
2. `withEncodingDetection` 的副本收成一個 helper，內容為
   `Math.max(depth, 1)`。具名函式只有兩份（`opencode/plugin.ts:16`、
   `claude-code/cli.ts:27`）；`pi/extension.ts:53-56` 與
   `transports/cli.ts:250-258` 是 inline 寫法，一併收進去。
3. `doctor` 回報每個 host 的有效 depth，並標示 deprecated key。
4. `--enable-encoding-detection` 保留為 depth 1 的別名；使用者已設 depth 2
   時帶旗標要取 `max(depth, 1)`，不能被降級。
5. 文件與 i18n：`config/guard.config.example.yaml`、`docs/configuration*.md`、
   `docs/cli.md`、`docs/cli.zh-TW.md`、`src/i18n/en.ts:83`、
   `src/i18n/zh-TW.ts:82`、`src/help.ts:27`、`CHANGELOG.md`。
6. depth 2 最後才開；開放前 schema 要拒絕 `2`（load 失敗），不要默默接受
   後降級。開放後在 `tests/encoding-redaction.test.ts` 與
   `tests/pseudonymization.test.ts` 補巢狀案例。

實作結果（2026-12-04，PR 待開）：`settings.encoding_detection` 改成 deprecated
輸入，解析後由 `settings.encoding_depth`（`0`／`1`）取代，transform 會把舊 key
從 resolved config 移除；`true`＋`0`、`false`＋`>=1` 都在載入時失敗，
`encoding_depth: 2` 也失敗並明說 nested decoding 尚未落地。engine 讀
`encoding_depth > 0`；`withEncodingDetection` 收成 `loader.ts` 一個 helper，
四個 host／flag 共用（至少 1、不降級）。config 範例、兩份 configuration 文件、
CHANGELOG 已更新；`tests/config.test.ts` 新增遷移、衝突、depth 2、host 強制與
範圍測試，其餘測試設定由 `encoding_detection` 改成 `encoding_depth`。全套
2,279 tests 綠、`tsc` 乾淨。尚未做：doctor 回報有效 depth／標示 deprecated key
（5.3）；巢狀解碼與開放 depth 2 見 5.6。

#### 5.3：doctor 回報有效 depth（已實作）

實作結果（2026-12-04，PR 待開）：`config/loader.ts` 新增
`encodingDepthSummary(config, configPath)` 與 `usesDeprecatedEncodingDetection`；
前者回傳 host 套用「至少 1」後的有效 depth，後者重讀 YAML 只看
`settings.encoding_detection` 是否仍存在（解析後 resolved config 已移除舊 key）。
OpenCode（`encoding-depth`）、pi（`pi-encoding-depth`）、Claude Code
（`claude-code-encoding-depth`）三個 doctor section 都回報
`Encoding depth N (one layer|nested (two layers))`；舊 key 存在時轉 warn 並附
`Rename settings.encoding_detection to settings.encoding_depth (true -> 1,
false -> 0).`。pi 與 Claude Code 的 doctor deps 新增選用 `encodingDepth()`，
讀不到或載入失敗時不產生該 check（不影響原有 verdict）。
`tests/config.test.ts` 補 summary／舊 key 偵測；三個 doctor 測試各補 ok 與
warn 案例。Claude Code proxy 只讀自己的 `--config`（或預設探索），不讀
`LEAKSHIELD_CONFIG`，doctor 看不到執行中 proxy 的旗標，因此 Claude 的 check
明確標示是「proxy 預設 config」並註明 `--config` 覆寫不在此檢查內；測試釘住
不讀 `LEAKSHIELD_CONFIG`。全套 2,299 tests 綠、`tsc` 乾淨。

#### 5.6：巢狀解碼與開放 depth 2（已實作）

實作結果（2026-12-04，PR 待開）：第一層解碼後（無論該層是否已有 finding），
`decodeNestedLayer` 對同一份已解碼文字再跑一次 Base64／URL／Hex 偵測與
`scanTextInternal`（內層絕不回到 `scanText`），最多兩層；plus-only 的 form
編碼（只有 `+`、沒有 percent run）也會在內層解碼；percent run 與 `+` 同時
出現時，`+` 的「空白」與「字面」兩種讀法都會掃。內層文字也會再看
stripped／folded 兩種正規化視圖（零寬／同形字藏在內層 run 裡時仍可命中，
span 用 index map 映回解碼文字，映不回就 null 讓 attribution fail closed）。第一層 findings 與巢狀
findings 會合併，因為整段 URL 解碼只遮自己 finding 的 span，不能假設外層
候選整個被遮掉。巢狀 finding 以
「內層編碼素材在上一層文字中的 span」回傳，呼叫端再經外層 `decodeSegments`
map 映回原文；Base64／Hex 外層直接遮整個候選，URL 外層則遮實際產生巢狀值的
那一段。locator 用同一個常式產生 run，scan 與 mask 因此對得上。巢狀解碼共用
`DecodeState` 預算與 payload 快取；內層掃描的 `was_truncated` 會傳到
`DecodedScanResult`，`segmentDecodingHazard` 的截斷檢查因此涵蓋巢狀。hidden
（零寬／同形字）來源的巢狀 finding 仍會回報，但 hidden locator 不做第二層，
attribution 因此 fail closed，不會只遮可見副本。depth 2 的文字分佈較平，Base64
候選的 entropy 下限在 depth 2 降到 0.15（第一層維持 0.3），避免
Base64-of-Base64 被自己的字元分佈濾掉；`AAAA…` 這類單一字元仍被排除。
schema 開放 `encoding_depth: 2`，host 的 `withEncodingDetection` 不降級。
新增 `tests/encoding-nested-depth.test.ts`（Base64×2、percent→Base64、
hex→Base64、三層不遞迴、hidden fail closed、預算、長識別字反例）；
`tests/encoding-hidden-source.test.ts` 補 depth 2 的 mask／restore 與 hidden
fail closed；`tests/config.test.ts` 的 depth 2 由拒絕改為接受。Codex 兩個 P1 的回歸
（第一層已有 finding 時仍要巢狀、plus-only 巢狀、內層零寬／同形字、巢狀
literal plus）也已補上。全套 2,294 tests 綠、`tsc` 乾淨。仍未做：5.3 doctor 回報有效 depth／deprecated key。

### 步驟 6：明確不做

- encoded-FP allowlist。
- `SENSITIVE_HINT` 作為第一輪 gate。

## 7. 設定遷移

最危險的點：`GuardConfigSchema` 是 `plainObject(z.object(...))`
（`loader.ts:52-67`），zod 會靜默剝除未知 key。若直接把
`encoding_detection` 從 schema 拿掉，既有 `guard.config.yaml` 的
`encoding_detection: true` 會被剝除，depth 落回 0，CLI／Web 的解碼偵測
**無聲關閉**。

遷移規則：

```
encoding_detection: boolean | undefined   # deprecated
encoding_depth: 0 | 1 | 2 | undefined     # 不加 .default()

# superRefine 內依「輸入是否含該 key」解析
depth key 未設 且 encoding_detection === true   -> depth = 1
depth key 未設                                  -> depth = 0
depth key 已設                                  -> 使用該值
(true 且 depth 明確為 0) 或 (false 且 depth >= 1) -> load 失敗
depth === 2                                   -> 巢狀解碼（步驟 5.6）
# 解析後以 transform 補上必填的 encoding_depth
```

不能寫成 `encoding_depth: z.number().default(0)`：parse 之後「未設」與
「明確設 0」都是 0，`superRefine` 無法分辨，會讓所有既有
`encoding_detection: true` 的設定檔落入衝突或無聲關閉。

## 8. 測試矩陣

| 檔案 | 要補／要改 |
|---|---|
| `tests/encoding-redaction.test.ts` | 案例 A、B、hidden H + 可見 V 的守門測試；步驟 4 會翻轉其中兩條 |
| `tests/encoding-hidden-source.test.ts` | 步驟 1 新增：來源標記、案例 A/B、hidden H/V、zero-width in run |
| `tests/encoding-detection.test.ts` | depth 遷移後的基本開關 |
| `tests/pseudonymization.test.ts` | 巢狀解碼、跨 token seam、模型邊界 rescan |
| `tests/redaction-verifier.test.ts` | `encoding_detected` 殘留與 verified 判定 |
| `tests/redaction.test.ts` | 遮罩與重掃 |
| `tests/encoding-debug.test.ts` | 解碼路徑的除錯輸出 |
| `tests/config.test.ts` | 舊 key、衝突、預設值、depth 2 拒絕 |
| `tests/doctor.test.ts` | 有效 depth 與 deprecated 標示 |
| `tests/core-host-policy.test.ts` | 三個 host 強制至少 1（現有斷言是否已涵蓋需先確認） |
| `tests/i18n.test.ts` | 新 usage／warning key |
| `tests/benchmark/encoding-detection.test.ts` | 3x → 1x 的成本基準 |

## 9. 風險與未解問題

1. 步驟 1 只解掉「不在候選內、也不在 URL ±50 視窗內」的零寬／同形字。
   stripped／folded 來源的 hidden 候選仍會拒絕，直到步驟 4；案例 B 能否
   在步驟 1 解掉取決於同形字與 percent run 的相對位置。這是刻意的安全
   取捨。
2. 步驟 4 讓 hidden run 可遮罩後，要確認兩條 backstop 都乾淨：
   `pseudonymization.ts:1121` 的 rescan，以及 `redactAndVerify` 對含零寬
   字元 span 的 verified 判定（placeholder 取代整個 run，
   `redaction-verifier.ts:67`、`:89`）。
3. 「折同形字在 stripped 上是 1:1」目前是實測成立，但實作 map 時不要
   假設 identity；步驟 4.1 的 pin 測試要保留。
4. depth 2 時 `segmentDecodingHazard` 的 `was_truncated` 檢查要涵蓋巢狀
   結果（`pseudonymization.ts:473-475`），否則內層截斷可能被當成乾淨。
5. 拿掉視窗後，`locateUrlRuns` 的 evasion 判定（`encoding.ts:668`）會從
   視窗內變成整段文字；這是唯一新增的拒絕來源，屬於正確的 fail closed。
6. Base64 缺 padding 與 base64url：追蹤 #177。`encoding.ts:49` 目前拒絕
   長度 4k+2、4k+3 的無 padding 字串（只有 4k+1 不可能）；字母表也缺
   `-`／`_`。這一項排在步驟 3 之後、depth 2 之前，單獨 PR：depth 沒有內層
   base64url 沒有意義，而且這是候選規則變更，適合單獨回滾。實作不只要改
   regex，還要加 round-trip 或可列印比例檢查，測試要有 kebab-case
   identifier、UUID、git hash 的反例。
   實作結果（2026-12-03，PR 待開）：`detectBase64Matches` 對標準與 url-safe
   各掃一次（`[A-Za-z0-9+/]`、`[A-Za-z0-9_-]`）。用單一聯集字母表會讓文字裡
   的 `-`／`_` 把相鄰的 Base64 run 黏成一個 binary candidate，兩邊都失去；
   分開掃再以 span＋文字去重。unpadded 長度只排除 4k+1（4k+2／4k+3 可解）。
   `tryDecodeBase64` 把 `-`／`_` 正規化後補 padding；新形態（unpadded 或
   url-safe）要求解碼結果是文字（無 U+FFFD、無控制字元），canonical padded
   Base64 保留原本行為（既有測試依賴 binary 前綴後接文字仍可掃到）。新增
   `tests/encoding-base64url.test.ts`：`-`／`_` 各一、4k+2／4k+3 遮罩與還原、
   4k+1 拒絕、kebab identifier／UUID／git hash 反例。全套 2,272 tests 綠、
   `tsc` 乾淨。
7. 解碼預算的常數需要實測；過小會讓大型但正常的檔案被拒。
8. `urlContextHazard` 重寫是步驟 4 風險最高的一段，現有註解描述了許多
   邊界（token 片段保留、malformed percent），重寫時要逐條保留。`+` 的
   兩種詮釋在 `locateEncoded`（`encoding.ts:577-585`），`urlContextHazard`
   只做 `+` 轉空格（`pseudonymization.ts:593`、`:604`），兩者不要混為
   一談。

## 10. Nits（另案或不阻塞）

- `detectBase64Matches` 長度規則（`encoding.ts:49`）。
- base64url 字母表。
- `locateUrlRuns` 的 confidence 用整段 `decodedText` 測 hint
  （`encoding.ts:659`）。
- docstring 與程式不一致：`encoding.ts:30-37` 寫 >=32、程式是 16；
  `encoding.ts:120` 寫 200 chars、實際是 ±50。
- `(f as any).encoding_detected` 繞過正式型別。
- `mergeScanResults` 的 `config` 與 `hasEncodedFindings` 未使用。
- `detectUrlEncoding` 回傳 string 沒有 index，與另外兩個 detector 不一致。
- `withEncodingDetection` 有兩份具名副本（`opencode/plugin.ts:16`、
  `claude-code/cli.ts:27`）與兩份 inline（`pi/extension.ts:53-56`、
  `transports/cli.ts:250-258`）。
