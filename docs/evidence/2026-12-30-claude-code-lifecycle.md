# Claude Code lifecycle (#145) — 2026-12-30

基底 `1d856be`，macOS arm64，Node 24.22.3，已安裝 Claude Code 2.1.332。**尚未取得宿主通過證據。** 環境禁止監聽 127.0.0.1（EPERM），也沒有 Linux 網路命名空間。腳本以狀態碼 2 結束，未啟動 Claude Code。下列結果不構成 production sign-off。

| 基底 | 宿主 / 傳輸 | 案例 | 結果 | 缺少的證據 |
|---|---|---|---|---|
| 1d856be | Claude Code / HTTP proxy | Session | unverified | 同一工作目錄的 --continue 歷史重播及新 session 的跨 session 負對照 |
| 1d856be | Claude Code / HTTP proxy | Retry | unverified | 529 和 503 各自的直連、代理請求次數及每次遮罩 |
| 1d856be | Claude Code / HTTP proxy | Compaction | unverified | 此候選版本的摘要請求與下一輪；[先前 #111 實測](2026-12-29-claude-code-background-requests.md)使用不同基底 |

## 重跑

在乾淨的 Linux 環境安裝 Node 24、Claude Code、util-linux 的 unshare 與 iproute2，允許建立使用者及網路命名空間。使用無受管政策的測試機。腳本不提供解除網路隔離的選項。

```sh
set -eo pipefail
npm ci
npm run build
git rev-parse HEAD
node scripts/e2e/claude-code/run-lifecycle.mjs --self-test
node scripts/e2e/claude-code/run-lifecycle.mjs | tee lifecycle.log
```

[腳本](../../scripts/e2e/claude-code/run-lifecycle.mjs)使用獨立 HOME、Claude 設定目錄、失敗的系統金鑰工具替身與合成值。直連本機替身時，原值檢查必須失敗。經代理時，檢查完整請求本文，僅輸出次數、狀態碼、是否出現 placeholder 等資訊。每個重試案例只對第一次主請求注入錯誤。沒有觀察到第二次嘗試時，不能判定重試有受到保護。

離線自測通過，涵蓋空記錄、本文夾帶原值、缺少重試和正常重試。跨 adapter 自動矩陣通過 3/3。兩者都沒有啟動真實宿主。請以實際候選 SHA、宿主版本、結束碼及輸出另存新紀錄。
