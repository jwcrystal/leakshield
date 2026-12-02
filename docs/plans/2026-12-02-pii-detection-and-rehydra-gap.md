# PII 偵測覆蓋與 Rehydra／gitleaks 對照：討論整理

日期：2026-12-02
狀態：討論整理；P0 已實作並通過 review（PR #166）；P1 已實作（address-tw／address-en／bic-swift），待 review；P2–P4 尚未實作
基線：LeakShield 0.5.7

## 1. 結論

- LeakShield 對「結構化、可驗證」的 PII 與主流規則式偵測同級；最大的缺口是**無法用固定形狀描述的自由文本 PII**（人名、組織、地點，以及不靠城市／街道後綴的地址），這些需要 NER。地址仍可用 locale regex（city-anchored／英文街道）補一部分。
- `gitleaks` 是靜態 secret 掃描器，跟 LeakShield 是互補關係，不是替代品。
- Rehydra 0.17 是最接近的 runtime 對手，但它的「偵測廣度」主要是 **NER ＋ 英法語系 regex**，不是幾十種通用 recognizer。
- 不建議預設開泛用日期、地址與 Case/Customer ID pattern；以 `optIn` built-in 或 `custom_rules` 出貨。

## 2. 目前覆蓋

內建 35 條：15 條 PII（含地址與 BIC）、20 條 secret／連線字串類。

| 類別 | 狀態 |
|---|---|
| Email | 預設開 |
| 信用卡（Luhn）、IBAN（mod-97） | 預設開 |
| 公開 IPv4 | 預設開 |
| 護照 MRZ（TD3 第 2 列） | 預設開 |
| 台灣身分證 | 預設開，**格式＋檢查碼**（P0 已實作） |
| 美國 SSN、台灣統編 | opt-in |
| 台灣／國際電話 | opt-in |
| 私有 IPv4、HTTP(S) URL | opt-in |
| 台灣／英文地址 | opt-in（P1） |
| BIC/SWIFT | opt-in（P1） |
| 姓名、生日、病歷號、MAC、IPv6 | 無 |
| 其他國家 ID／稅號、Case/Customer ID | 無 |
| NER（人名／組織／地點） | 無 |

已知邊界：街道／郵遞地址、日期、IPv6 不在預設規則內；信用卡與 IBAN 需通過檢查碼；SSN 需連字號格式；護照只讀 MRZ。

## 3. 對照

### 3.1 gitleaks

- v8.30.1：222 條 secret 規則、entropy、git history、baseline、SARIF、pre-commit。
- 沒有 PII、沒有 runtime 防護、沒有可逆還原。
- 建議組合：gitleaks 顧 repo／CI／history，LeakShield 顧 agent runtime。

### 3.2 Rehydra 0.17.0

以 2026-11-20 發布的 0.17.0 原始碼與 README 為準；**repo 內 2026-10-11／10-14 的比較已過期**（當時官方 0.14.0 在 OpenCode V2 載入失敗）。

- 0.17.0 已提供 V2 入口（`id`＋`setup()`）；source 已確認，本次未重跑 runtime。
- 偵測：regex ＋ on-device NER（人名、組織、地點）。NER 模型首次使用會從 Hugging Face 下載，推論在本地。
- 非 NER recognizer 的實際範圍：
  - Address：英文「門牌＋街道後綴」，可選 UK 郵遞區號；另有法國地址。**不含中文／台灣地址。**
  - Postal code：UK 與法國。
  - National ID：法國 NIR（mod-97）。
  - Tax ID：法國 SIRET/SIREN（Luhn）。
  - Case/Customer ID：泛用 pattern（CASE-、CUST-、INV- 等）。
  - Date：泛用日期格式，**0.17 plugin 預設只關 URL／IP_ADDRESS，DATE、ADDRESS、POSTAL_CODE 仍在預設 policy 內**。
- 插件已知限制（source／README）：
  - `event.system` 只追加 placeholder 指示，**不掃描 system 內容**。
  - plugin 使用 `InMemoryKeyProvider`／`InMemoryPIIStorageProvider`，**重啟掉 mapping**。
  - OpenCode 2 移除 `experimental.text.complete` 後，**回覆文字不還原**，會顯示 placeholder。
  - plugin 沒有 final-wire；wire 層要改用 proxy。
- Proxy：Claude Code 與 Chat Completions；不支援 OpenAI Responses／Codex。瀏覽器擴充與 library 是另外的產品面。

### 3.3 其他

| 工具 | 定位 | 跟 LeakShield 的關係 |
|---|---|---|
| TruffleHog | secret 掃描＋live verification | 跟 gitleaks 同類 |
| Presidio | PII 偵測庫（NER＋recognizer） | 可當偵測引擎，沒有 agent 整合與可逆 mapping |
| Google DLP／AWS／Nightfall／Private AI | 企業 DLP | PII 廣度最高，但雲端或重部署 |

## 4. 決策建議

### P0：台灣身分證 checksum（優先）

- 修正前：`id-tw` 只驗 `[A-Z][12]\d{8}` 形狀（`src/rules/builtin.ts`），spec 當時也承認未驗檢查碼（`docs/specs/2026-09-30-agent-transparent-pseudonymization.md:51`）。
- 做法：在 `Rule.validate` 加檢查碼。字母轉兩位數，使用**非順序字母表**（`I=34`、`O=35`、`W=32`、`X=30`、`Y=31`、`Z=33`），權重 `1,9,8,7,6,5,4,3,2,1,1`，總和 mod 10。
- 已實作：`src/rules/builtin.ts` 的 `twIdValid`；`tests/tw-id-checksum.test.ts` 覆蓋 A–Z 全部 26 個字母（含 I/O/W/X/Y/Z 例外值）、檢查碼 `0`、錯誤檢查碼與 redact；`README.md`／`README.zh-TW.md` 改成「Format + check digit／格式＋檢查碼」。
- 驗證：`npx vitest run` 80 files／2141 tests passed；`npx tsc --noEmit` 無錯誤。
- 行為變更：被擋掉的是 **shape-valid but checksum-invalid**，不是 invalid shape；打錯的身分證字號會變成完全不遮。這是刻意的 coverage narrowing，要寫進文件。

### P1：地址與 BIC（opt-in built-in）

2026-12-02 grilling 定案：客群台灣＋國際並重；第一個 deliverable 是地址，BIC 同時做，逐國 ID 不做 built-in。

- **address-tw**：city-anchored；範圍見 P3；`optIn` built-in。
- **address-en**：英文街道地址（門牌＋1–6 字＋街道後綴），可選 UK postcode；涵蓋 US／UK／CA／AU 粗略範圍，不是全世界；`optIn` built-in。
- **BIC/SWIFT**：確定做 `optIn` built-in。8 碼要求 `SWIFT`／`BIC` label；11 碼有數字可裸，全字母需 label；兩者驗 ISO 3166 國碼。無 checksum。
- **逐國 ID／稅號**：不做 built-in；只補美國 EIN／駕照的 label-gated `custom_rules` 範例。
- **FP gate**：合成語料 ＋ repo corpus；硬門檻是 repo corpus 0 個未解釋命中、每一筆 FP／FN 人工檢視；precision／recall 只作報告基線（低於 0.95／0.85 需書面理由），不當自動 gate。
- 已實作：`src/rules/builtin.ts` 的 `address-tw`／`address-en`／`bic-swift`；`tests/pii-address-bic.test.ts` 48 tests；FP 修正見 `docs/evidence/2026-12-02-address-bic-fp.md`。全套 82 files／2201 tests passed。
- BIC 的 11 碼全字母形式（例如 `PLACEHOLDER`）要求標籤；有數字才可裸。這是 FP gate 抓到後收緊的。

### P2：組織 ID 與美國 label-gated 範例

- Case/Customer/Invoice ID：不進 built-in；格式因組織而異、沒有 checksum，以 `custom_rules` 範例＋文件出貨。
- 美國 EIN／駕照：沒有通用 checksum；只做 label-gated `custom_rules` 範例，不進 built-in。已加入 `config/guard.config.example.yaml`。

### P3：日期與地址範圍

- 泛用日期：不做預設 built-in。日期在 code／log／版本號密度太高；DOB 用 label-gated custom rule。
- Label-gated 地址：留在 `custom_rules`；標籤因組織／語言而異，且規則較寬。
- **address-tw 範圍**（實作排在 P1）：現有 city-anchored 範例是起點，需補：
  - 臺／台 兩種寫法、22 個縣市完整清單
  - 區／鄉／鎮／市
  - 路／街／大道＋段、巷、弄
  - 號＋之N、樓＋樓之N
  - 可選 3+3 郵遞區號
  - 至少要有「號」，避免只命中片段
- 抓不到或先不宣稱：地號／小段、偏鄉特殊寫法、英文寫法的台灣地址、沒有縣市的片段。
- P1 的 built-in 驗收要包含：預設關／明示開測試、locale 正樣本與 coding-context 負樣本、與 HIGH secret 的 overlap／round-trip、provider-boundary canary；新增 finding type 時同步更新 `FINDING_TYPES` 與 persisted hydration 測試（`src/types.ts:77-98`、`src/decision/pseudonymization.ts:215-218`）。

### P4：NER（P1 完成後）

- 不直接實作。P1 完成後再做 time-box spike：模型大小、首次下載、延遲、repo 語料 FP、中文人名／地址品質。
- 之後照 #25 與 `docs/plans/2026-10-07-detection-hardening-plan.md` 走 opt-in、本機、預設關。
- 主要卡點：`scanText()` 是同步介面；模型散佈、doctor 檢知、失敗 fallback 都要設計。

## 5. 地址策略

| 形狀 | 規則 | 形態 |
|---|---|---|
| 無標籤台灣地址 | `address-tw`（city-anchored） | opt-in built-in（P1） |
| 英文街道地址 | `address-en` | opt-in built-in（P1） |
| 有標籤地址（地址：／Address:） | label-gated | `custom_rules` |
| 自由文本、其他 locale | NER | 未來 opt-in |

重疊契約要分開看，不能只用 `collapseOverlappingMatches` 推論全部行為：

- `scanText` 的 findings 以 `${rule.type}:${start}` 去重；同 type 同起點取較高 severity、較長 end，不同 type 可以並存（`src/scanner/engine.ts:178-189`）。
- `redactText` 用 `collapseOverlappingMatches` 將重疊的替換 span 取聯集，representative 取最長（`src/scanner/engine.ts:48-76`、`:495`）。
- runtime pseudonymization 用 `mergeFindingSpans` 取聯集，category 取**較高 severity**，不是最長（`src/decision/pseudonymization.ts:777-805`）。

所以 address 規則（MEDIUM）與 HIGH secret 重疊時，不能假設只會留下 address；要加 overlap／round-trip 測試，確認遮罩範圍與 category。設計時也要讓規則乾淨重疊，避免把下一欄一起吞掉。

## 6. Proxy 擴增

- 現況：只有 Claude Code local proxy（`--claude-code-proxy`），實驗性；assistant text 會還原，**tool_use input 尚未還原**；mapping 只在記憶體。
- 核心 wire 層已辨識 `chat-completions`、`anthropic-messages`、`openai-responses`（`src/core/wire.ts`）。
- 可擴增順序：
  1. Chat Completions proxy：成本低，wire masker 已存在。
  2. Responses／Codex proxy：成本中高，但 Rehydra proxy 不支援 Responses，這是差異化機會。
  3. Gemini CLI：成本中。
  4. 瀏覽器擴充：另一個 runtime（WebCrypto／IndexedDB），不是 proxy 的小改動。
  5. 穩定 library：`leakshield/core` 目前是 experimental，需要穩定 API 與 storage/key 注入。
- Proxy 沒有工具執行邊界；若在 response 直接還原 tool arguments，會弱化現有 `HostToolPolicy` 的安全模型。要嘛接受較弱保證，要嘛等 host hook。
- Cursor／Windsurf 不走 base URL，proxy 無法覆蓋，不要列為 proxy 目標。

## 7. Review 結果

`openai/gpt-6.1-sol#high` 第一輪對 P0–P4 的 review：**0 blocking**。四個 nits：

1. 加 scanner-level checksum 測試，不只換 fixture；含特殊字母與檢查碼 0。
2. P0 要描述成「刻意縮小涵蓋」：shape-valid／checksum-invalid 不再遮罩，不是 invalid shape。
3. 英文與中文 README 都要改。
4. 地址／NER 措辭修正：台灣地址範例是 city-anchored，不是 label-gated；NER 是 broader coverage 的選項，不是所有 free-text address 的前提；repo corpus 零命中不能證明 real-world 品質。

第二輪 review（同一模型）對更新後的文件找到 **1 個 blocking**：§5 原本把 `collapseOverlappingMatches` 當成所有重疊的通用契約。已改成三條路徑分開描述（scanner findings、redact、runtime pseudonymization），並要求 overlap／round-trip 測試。另有 5 個 nits，已納入 §1、§9、§10、§11 與 P1／P3 驗收條件。Follow-up review 確認修正正確：**0 blocking、0 nits**。

第三輪 review 只針對 26 字母測試的 commit：**0 blocking、0 nits**。

## 8. 已定案與待量測

已定案（2026-12-02 grilling）：

- 客群：台灣＋國際並重。
- P1 第一個 deliverable：`address-tw` ＋ `address-en`；BIC 同時做 `optIn` built-in。
- 逐國 ID／稅號：不做 built-in；只做美國 EIN／駕照的 label-gated 範例。
- NER：P1 完成後再做 spike。
- Proxy：先不做。

待量測：

- `address-tw`／`address-en` 的 FP／FN：合成語料與 repo corpus 已跑（48 tests、repo 0 命中）；真實流量尚未量測。
- BIC 的 11 碼全字母形式已收緊為「需標籤」；仍需真實流量驗證。
- NER 模型的中文／英文品質、延遲、大小、散佈方式。

## 9. 下一步

1. P0：已實作 `id-tw` checksum（`src/rules/builtin.ts`、`tests/tw-id-checksum.test.ts`、兩份 README），並通過 `openai/gpt-6.1-sol#high` review；與本文件同一個 PR（#166）。
2. P1：已實作 `address-tw`／`address-en`／`bic-swift`；BIC 11 碼全字母需標籤；美國 EIN／駕照已加入 custom 範例。待 review。FP gate 見 §4。
3. P2／P3：日期與 label-gated 地址維持 custom；不預設開。
4. P4：P1 完成後再做 NER spike，不進正式程式碼。
5. Proxy：先不做；library 維持 `leakshield/core` 的 experimental 狀態。

## 10. 標籤式 PII 範例

`config/guard.config.example.yaml` 目前有 9 條註解範例，但性質不同：

| 範例 | 形狀 |
|---|---|
| Medical record number | label-gated |
| Date of birth | label-gated |
| Person name | label-gated |
| Address after a label | label-gated |
| Passport number | label-gated |
| US EIN | label-gated |
| US driver license | label-gated |
| Taiwan address | city-anchored（不是 label-gated） |
| MAC address | bare shape（不是 label-gated） |

建議：

- 保持 `custom_rules: []`，9 條繼續註解；不要預設啟用。
- 文件寫清楚「7 條 label-gated、1 條 city-anchored、1 條 bare shape」，避免「只認標籤」的誤解。
- 若要防止範例腐化，可加 fixture 測試：走真正的 `loadConfig`／custom-rule pipeline，保留每條 `flags`，斷言 match span 與 negative controls（例如 `name:` 不應被姓名規則命中）；不是只測 regex。
- `config/guard.config.example.yaml` 的說明已改成 7／1／1 的分類（label-gated／city-anchored／bare shape）。
- 不建議把它們搬進使用者的 `custom_rules` 當預設；label 與 FP 因組織而異。

## 11. SGP2 命名

問題：產品從 Sensitive Guard 改名 LeakShield，token 仍是 `SGP2` 命名、DB 仍是 `SGP.db`，是否改成 LKP？

建議：**不改 token 前綴**。

理由：

- `SGP2` 是 wire format／reserved namespace，不是品牌字串；LLM 與工具只把它當 opaque token。
- 已有 legacy `SGP1` 相容；`SGP2` 自 2026-10-07 起使用，persisted mapping、測試、e2e capture、log 都有。
- 持久化用 per-entry AES-256-GCM，AAD 精確綁 `sessionId + NUL + token`（`src/decision/mapping-store.ts:233-254`）。若改寫既有列的 token 卻沒有重新加密，AAD 驗證會失敗；但只新增前綴、保留舊列，不會自動讓舊 mapping 失效。
- 目前已追蹤檔案有 **222 個 literal `SGP2` 出現、46 個檔案**（`git grep`）；連同 `SGP1`／`SGP.db`／舊名稱會更多。改名是 breaking change，沒有安全或功能收益。
- 若真的要 rebrand：新增第三種 token version（例如 `LKP3`）只給新 mint，`SGP1`／`SGP2` 永久保留 restore；舊列不必改寫，DB 檔名也不必跟著改。這樣可行，但等於多一個版本與長期相容面，只換到外觀，不建議。
- DB 檔名 `SGP.db` 也一樣：不是使用者可見的品牌面；若改，需要 migration／fallback，低優先。

2026-12-02 grilling 決定：只做第一項；文件／UI 已是 LeakShield，no alias 已是現狀。

- 在 `src/decision/pseudonymization.ts` 的 token namespace 註解補一句「SGP 是歷史名稱，格式凍結」。
- 文件／UI 顯示產品名 LeakShield，但 token 範例保留 `SGP2`，避免使用者以為要手動改。
- 不要提供 alias 或自動轉換；那只會增加 restore 的攻擊面。

## 12. 2026-12-02 Grilling 決策

| 決策 | 結論 |
|---|---|
| 客群 | 台灣＋國際並重 |
| P1 第一個 deliverable | `address-tw` ＋ `address-en`，opt-in built-in |
| BIC | opt-in built-in；8 碼 label-gated、11 碼有數字可裸（全字母需 label）、驗 ISO 3166 |
| 逐國 ID／稅號 | 不進 built-in；只補美國 EIN／駕照 label-gated 範例 |
| 地址 FP gate | 合成語料＋repo corpus；repo 0 未解釋命中、人工檢視；0.95／0.85 只作報告基線 |
| NER | P1 完成後再做 time-box spike |
| Proxy | 先不做；library 是 `leakshield/core`，不是獨立 SDK |
| §11 | 只補 token namespace 的歷史名稱註解 |

## 參考

- `src/rules/builtin.ts`
- `src/rules/iso3166.ts`
- `tests/pii-address-bic.test.ts`
- `docs/evidence/2026-12-02-address-bic-fp.md`
- `src/types.ts`（`Rule.validate`）
- `src/scanner/engine.ts`（`collapseOverlappingMatches`、`scanText`）
- `config/guard.config.example.yaml`
- `docs/specs/2026-09-30-agent-transparent-pseudonymization.md`
- `docs/plans/2026-10-07-detection-hardening-plan.md`
- `docs/ROADMAP.md`（Local NER #25、Managed Proxy ADR-0008）
- `docs/evidence/2026-10-11-rehydra-current-source-audit.md`
- `docs/evidence/2026-10-14-three-way-comparison.md`
- npm `@rehydra/opencode@0.17.0`
- gitleaks `v8.30.1` `config/gitleaks.toml`
