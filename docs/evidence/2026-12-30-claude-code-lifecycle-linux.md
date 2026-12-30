# Claude Code 2.1.358 的工作階段、重試與手動壓縮（#145）

2026-12-30，Linux x64，Node.js 24.24.0。[測試工作](https://github.com/jwcrystal/leakshield/actions/runs/52686996857/job/163054427431)由臨時 PR #210 啟動，實際 checkout 並建置的是 [#209 的 `9e7b777`](https://github.com/jwcrystal/leakshield/commit/9e7b777561aef6f4f82fbaf8a8a25146105746f6)。本次只驗證這個版本的 HTTP proxy 路徑。

## 結果

[測試腳本](../../scripts/e2e/claude-code/run-lifecycle.mjs)以真實 `claude -p` 和合成金鑰呼叫本機替身。9 個情境均以 0 結束。替身收到的 9 次代理請求本文都有 placeholder，兩個合成原值的命中數都是 0。4 次直連請求各命中 1 次，確認相同的檢查會偵測到繞過代理的原值。

| 案例 | 結果 | 觀察 |
|---|---|---|
| Session | pass | 首輪與 `--continue` 重播保有相同 session ID 和 placeholder，兩次都在本機還原。新 session 能還原自己的值，舊 placeholder 保持原樣。 |
| Retry | pass | 直連和經代理時都實際觀察到 529 → 200、503 → 200。每組各重試一次，代理路徑在成功回覆中還原原值。 |
| Compaction | pass | `/compact` 觸發一筆帶有原始提示標記與相同 placeholder 的摘要請求。下一輪帶有摘要標記，沿用原 session 並在本機還原。 |

| 日誌名稱 | HTTP 狀態 | 每次請求的原值命中數 |
|---|---|---|
| direct-529 | 529、200 | 1、1 |
| direct-503 | 503、200 | 1、1 |
| proxy-529 | 529、200 | 0、0 |
| proxy-503 | 503、200 | 0、0 |
| first、continue、compact、after-compact、fresh | 各 200 | 各 0 |

## 重現與限制

依[首次紀錄](2026-12-30-claude-code-lifecycle.md)安裝相依套件並建置。一般環境使用腳本預設入口。這次 [runner 的設定](https://github.com/jwcrystal/leakshield/blob/ab489c92f2b6641db416e45ca1f899fa8fa81519/.github/workflows/claude-lifecycle-probe.yml)先建立只有 loopback 的網路命名空間，再以非 root 帳號執行腳本的 `--inner` 入口。腳本會檢查網路介面，使用獨立的 HOME、Claude 設定目錄和回傳失敗的系統金鑰工具替身。

[同一提交的一般 CI](https://github.com/jwcrystal/leakshield/actions/runs/52669458781/job/162996897981)通過型別檢查及 105 個檔案的 2,642 項測試。一般 CI 未執行上述宿主測試。

未涵蓋真實模型服務、訂閱登入、互動模式、其他作業系統或所有背景流量。這次沒有測自動壓縮，另見 [#111 的獨立紀錄](2026-12-29-claude-code-background-requests.md)。發版候選提交若有變動，需依[驗收規範](adapter-production-readiness.md)重新核對。
