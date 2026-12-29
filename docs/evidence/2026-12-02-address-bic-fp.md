# Address and BIC rules: synthetic corpus and repo scan

日期：2026-12-02
範圍：`address-tw`、`address-en`、`bic-swift`（皆為 opt-in builtin）
測試：`tests/pii-address-bic.test.ts`（48 tests）；全套 82 files／2201 tests

## 方法

- 合成語料：每個規則都有正樣本與 negative controls；地址正樣本涵蓋臺灣縣市／段／樓、US／UK／CA／AU 常見街道後綴；BIC 涵蓋 8 碼標籤、11 碼數字與全字母形式。
- repo corpus：用同一組規則掃 `src/`、`docs/`、`config/`、`README.md`、`README.zh-TW.md`，只統計 `PII_ADDRESS` 與 `PII_BIC`。
- FP gate：repo corpus 必須 0 個未解釋命中；合成語料的每一筆 FP／FN 人工檢視。precision／recall 不設自動門檻。

## 結果

| 語料 | 結果 |
|---|---|
| 合成正樣本 | 全部命中，含 redaction placeholder |
| 合成 negative controls | 全部未命中 |
| 與 HIGH secret 重疊 | `address-en` 包住 API key 時，redaction 不留下原值 |
| repo corpus | **0 個 address／BIC 命中** |

## 人工檢視抓到並修掉的 FP

1. **`PLACEHOLDER` 被當成 11 碼 BIC。**
   國碼位置是 `EH`（西撒哈拉），是合法 ISO 3166 國碼；11 碼又沒有 checksum。
   修法：11 碼全字母且沒有 `SWIFT`／`BIC` 標籤時不命中；有數字或標籤才收。
2. **`307 unit tests green`／`946 unit tests green` 被當成英文地址。**
   `green` 在街道後綴清單裡，`number + words + green` 的形狀碰巧成立。
   修法：移除容易被一般英文吃掉的後綴（`Green`、`Park`、`Hill`、`Rise`、`Walk`、`Way`、`Row`、`Close`、`Square`、`Grove`、`Gardens`、`Mews`）。
3. **`55 Broadway` 不是正樣本。**
   `Broadway` 是街道名，不是後綴；不應為了它放寬規則。

## 第二輪 review 修正（2026-12-02）

- 台灣地址 `123號之1` 的尾段原本留在明文；pattern 已收進 `之N`，測試改為斷言完整 match span。
- repo corpus gate 的檔案列舉只回傳 `.ts`，導致 docs／config 的過濾永遠為空；已改成每個 root 指定副檔名，並斷言 src > 50、docs > 50、config > 0。
- BIC label 的 regex 少了開頭 `\b`，`NOTBIC: PLACEHOLDER` 會誤命中；已加邊界與 negative controls。
- 英文地址支援 ordinal street name（例如門牌後的 `5th`／`22nd` 這種序數 token；完整位址只放在測試 fixture）。
- 補 runtime acceptance：pseudonymization round-trip、HIGH secret category precedence、persisted hydration、Chat Completions provider body。

## 已知限制

- 合成語料不是真實流量；repo corpus 沒有真實地址，零命中只代表「沒有 regression」，不代表 real-world precision。
- `address-tw` 需要縣市＋有門牌的路街；不含英文寫法的臺灣地址、地號／小段、沒有縣市的片段。
- `address-en` 是英語系粗略涵蓋；不含德語「街名在前、門牌在後」、日式區塊番地、中文地址。
- `bic-swift` 的 8 碼一定要標籤；11 碼全字母也要標籤。這是 FP 換 recall 的取捨，應在 docs 寫明。

## 重現

```bash
npx vitest run tests/pii-address-bic.test.ts
```

repo corpus 的 scan 已包含在同一個測試；若未來文件加入範例地址，測試會先失敗，要求人工分類為 fixture 或調整規則。
