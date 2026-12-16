---
status: accepted
date: 2026-12-14
---

# 第二層解析的還原邊界

## Context

shell 參數的還原規則（[ADR-0001](0001-tool-restore-policy-per-field.md)、[ADR-0004](0004-embedded-placeholders-curl-http-only.md)）原本只處理「第一層指令」：`sh -c`、`python -c`、`awk`、`sed`、`jq` 與 wrapper 名單會讓 `parseSupportedShellArguments()` 回 `null`，`wget -e` 另有自己的檢查。

漏洞：**完整單詞**的 placeholder 落在「指令自己再把參數交給另一個 shell」的形式時仍會還原。`ssh host <placeholder>` 曾被放行，因為 `ssh` 不在任何拒絕集合；還原後 `ssh` 把非選項參數併成一行交給遠端 login shell 再解析，原值若含 `;`、`|`、`$()` 就是注入。同一類還有 `mosh`、`watch`、`script`，以及在 argv 中夾帶另一個執行器的 `docker exec … sh -c <placeholder>`、`kubectl exec … sh -c <placeholder>`、`find … -exec sh -c <placeholder>`。

這是**無界集合**：`vim`、`less`、`make`、`tmux`、git pager、npm scripts 都能起 shell。第一版設計選擇「直譯器詞＋inline 旗標」，三輪審查分別找到 `--command`、`-0e`、`--comm`／`--run` 這些拼法，證明**選項拼法本身不可窮舉**（perl `-M`、ruby `-0` 也都能執行程式碼）。

## Decision

### 1. 判準：另一個執行器會讀這些字就拒絕，不解析選項

1. **指令本身就是執行器**：`sh`、`bash`、`python`、`node`、`ruby`、`perl`、`php`、`lua`、`script`、`powershell`、`pwsh`、`cmd`、`deno`、`ssh`、`mosh`、`watch`、`env`（`SECOND_PARSE_COMMANDS`）。帶 placeholder 時一律拒絕，不看它用哪個選項。
2. **argv 內夾帶執行器**：placeholder 之前（含 placeholder 自己那個詞）出現上述名稱，或該詞**還原後**才是上述名稱，一律拒絕。該詞之後的字會被那個執行器重新解析；不嘗試判斷它是否真的在執行位置，因為那需要每個 runner 的 grammar，又回到無界問題。
3. **其餘明文不在範圍**（見 Consequences）。這是「已知執行器的保守拒絕」，**不是「任意命令都安全」的證明**；gate 守的仍是還原位置的語法結構，不是 egress（[ADR-0007](0007-experience-first-privacy-balance.md)）。

### 2. 不改輸入

拒絕時整次呼叫不執行、輸入原樣保留（沿用 ADR-0001）。不重寫、不改引號、不遮成 `***` 後繼續。

### 3. 名單每一項都要對抗測試

新增名稱或判定條件時，同一個 PR 必須包含：拒絕案例（含拒絕後輸入不變）、還原後才命中的名稱、與至少一個「必須維持允許」的案例，避免過度拒絕悄悄擴大。

## Considered Options

- **逐個列舉所有會起 shell 的程式**：否決。集合無界（編輯器、pager、make、tmux、npm scripts），永遠補不完。
- **只允許已知安全的指令（allowlist）**：否決。`git`、`grep`、`printf` 之外幾乎都不能用，等於廢掉還原功能，而它擋的也不是 egress。
- **只寫文件、不改判定**：否決。`ssh` 這一類與 `sh -c` 同等嚴重，寫成已知風險卻不修沒有理由。
- **為每個執行器建模選項拼法**（`-c`、`--command`、`--comm`、`-0e`、`--run`）：否決。三輪審查各找到新的合法拼法，每一種都能執行程式碼；維護成本無上限。
- **為每個 runner 寫完整 grammar**（`docker exec` 的選項與 `--`、`kubectl` 的 `-it`/`--`）：否決。維護成本高於收益。

## Consequences

- **新增拒絕**：`ssh host <placeholder>`、`mosh host <placeholder>`、`watch <placeholder>`、`script <placeholder>`、`python app.py <placeholder>`、`node x.js <placeholder>`、`ruby -0e <placeholder>`、`perl -0e <placeholder>`、`php --run <placeholder>`、`docker exec ctr sh -c <placeholder>`、`kubectl exec -it pod -- sh -c <placeholder>`、`docker exec ctr env -S <placeholder>`、以及巢狀的 `ssh`／`watch`／`script`。
- **維持允許**：`docker exec ctr cat <placeholder>`、`find . -name <placeholder>`、`grep <placeholder> f`、`git log --grep awk <placeholder>`。巢狀 `awk`／`sed`／`jq` 仍不判定（見殘餘）。
- **原本允許、現在拒絕（刻意翻轉）**：`script <placeholder>`（原本視為輸出檔名）、`python app.py <placeholder>`、`node x.js <placeholder>`、容器名為 `node` 的 `docker exec node <placeholder>`、`docker exec ctr env FOO=1 <placeholder>`、`grep bash <placeholder> f`。
- **代價**：`sh -c` 家族即使在安全的單引號字串內仍一律拒絕，訊息目前也只說 "quoting"；可診斷性另案處理（reason code／文案），不在本 ADR 範圍。會誤擋參數中剛好出現執行器名稱的普通指令，這是本判準選定的取捨。
- **不在範圍（已知殘餘）**：`vim`、`less`、`make`、`tmux`、git pager、npm/yarn/pnpm scripts、`systemd-run`、別名與 symlink（`bun`、`pypy3`、`luajit`、`tclsh`、版本化的 `ruby2.7` 等不在名單的執行器）、巢狀的 `awk`／`sed`／`jq` 程式參數、`env` 以外的巢狀 wrapper、以及任何未列名但會起 shell 的指令。選用它們時 placeholder 的還原不受本 ADR 保護。
- 跨宿主：pi 共用 core gate，失效時由工具層阻塞（`src/adapters/pi/guard.ts`）；Claude Code 目前沒有 tool-argument restore gate，本 ADR 不改變其能力。
- Windows 沿用既有保守行為，不另外處理。
- 訊息文案與 reason code 不在本 ADR；CHANGELOG 於 release commit 時補。
