# Issue tracker: GitHub

Issues and specs for this repo live as GitHub issues. Use the `gh` CLI for reads; this repo's tracker writes go through `scripts/gh-tracker.mjs` (below).

本 repo 的留言、label 與 assignee、關單、重開、開單、sub-issue、依賴一律在 repo 根目錄以 `node scripts/gh-tracker.mjs` 寫入（allow 規則比對的是這個相對路徑）：`.claude/settings.json` 的 tracker 寫入只放行它（其他放行規則見 [pilot-exceptions.md](pilot-exceptions.md) 的 Permissions），直接跑 gh 的留言、關單在 auto mode 會被當成 External System Writes 擋下（#96）。它是 setup-workflow 正本的副本（#244），寫入目標讀 [issue-run.md](issue-run.md#tracker) 的 Tracker 段（github.com 上的 `ron03wlb/ron-skills`），命令列改不了；只收數字 Issue 號碼和白名單旗標（用法見腳本開頭），其他 repo 的寫入照舊用 `gh … --repo <owner>/<repo>`，交給人核准；wrapper 沒涵蓋的寫入（如 `gh issue transfer`）在 auto mode 仍會被擋或詢問。讀取不受影響，照下列 `gh` 指令。

## Conventions

- **Create an issue**: `node scripts/gh-tracker.mjs create --title "..." --body-file <file>`.
- **Several writes at once** (a spec split into children with parents and blockers, a regrouping that comments, closes and relabels): one JSON file of steps for `node scripts/gh-tracker.mjs batch <file.json>`, not a one-off script and not a shell loop of single calls (#401). Each step is `create` (with an optional `code` and `parent`, `blockedBy`), `comment`, `close`, or `edit`; a reference is `"#<n>"` or the `code` of an earlier `create` in the same file. The whole file is checked before the first write (a field outside the allowlist exits 2 and calls no `gh`), the steps run in order, each prints one line (`CREATED <code> <n>`, `SUB_ISSUE add …`, `BLOCKED_BY add …`, `COMMENTED`, `CLOSED`, `EDITED`), and the last line is `BATCH_DONE <steps>`. Progress and the created numbers go to `<file.json>.state.json` beside it: after a failure, fix the cause and rerun the same command, which does only the remaining steps. The field list per step is in the script's header; a relative `bodyFile` resolves against the batch file's directory, not the current one. Write the file and its body files under `.scratch/` (bodies are posted publicly).
- **Read an issue**: `node scripts/issue-pool.mjs view <number>` (the shape of `gh issue view <number> --json number,title,body,labels,comments,state`; after a `# fresh-<number>` note it drops the comments that note supersedes, #914).
- **REST only** (a cloud session, where `gh issue` and `gh pr` fail because they need GraphQL): `node scripts/gh-tracker.mjs view <number>` and `node scripts/gh-tracker.mjs list [--label <label>]... [--state open|closed|all]` read over REST; the writes here switch to REST by themselves when `CLAUDE_CODE_REMOTE=true` (or `GH_TRACKER_REST=1`). 例外：雲端流程自己的程式 `scripts/cloud/session.mjs` 直接呼叫 `gh api` 寫留言，雲端工作也用 `gh api` 開 PR，因為雲端 session 沒有本機的 auto mode 規則，而且固定格式的留言要由那支程式組（ADR 0006）；其他寫入在雲端一樣走 `gh-tracker.mjs`。
- **List issues**: `gh issue list --state open --limit 1000 --json number,title,body,labels,comments --jq '[.[] | {number, title, body, labels: [.labels[].name], comments: [.comments[].body]}]'` with appropriate `--label` and `--state` filters.
- **Make an issue a sub-issue of a parent**: create the child, then `node scripts/gh-tracker.mjs sub-issue add <parent> <child>` (`remove` to unlink; it looks up the child's database id itself). On success it prints one line, `SUB_ISSUE add <parent> <child>`, not the API response. Without sub-issues, put `Part of #<parent>` at the top of the child body.
- **Comment on an issue**: `node scripts/gh-tracker.mjs comment <number> --body-file <file>` (or `--body "..."`)
- **Apply / remove labels**: `node scripts/gh-tracker.mjs edit <number> --add-label "..."` / `--remove-label "..."`
- **Close**: `node scripts/gh-tracker.mjs close <number> --comment "..."`
- **Reopen**: `node scripts/gh-tracker.mjs reopen <number> [--comment "..."]`
- **看板**（GitHub Project「ron-skills 進度」）：`node scripts/project-sync.mjs [--apply]` 把池子的分桶鏡像成七欄並寫整體進度，卡片不手動拖；規則與三個檢視見 [project-board.md](project-board.md)。

Reads infer the repo from `git remote -v`; `gh` does this automatically when run inside a clone. Writes need no inference: `scripts/gh-tracker.mjs` takes the host and repo from the adapter's Tracker section and always passes `--repo github.com/ron03wlb/ron-skills` (and `gh api --hostname github.com`), so neither the remote, the gh config's default host, nor `GH_HOST`/`GH_REPO` can redirect them. The same holds for the board: `scripts/project-sync.mjs` reads the same Tracker section, calls only `gh api graphql --hostname github.com`, writes only the Project linked to that repo, and refuses `--repo`, `--owner` and `--project` with `--apply` (#538).

## 哪台機器的單

本 repo 的單由兩台機器處理，各自只做自己開的單，避免同一張做兩次、合入時互相衝突。處理前（分流、`/retro-collect`、`/issue-run`、pilot 的 Pool）先判斷這張單是不是這台的：

1. 單引用的 session（標題 `retro <前 8 碼>`、內文 `session <前 8 碼>` 或完整 UUID）在本機紀錄找得到：`find ~/.claude/projects -name '<id>*.jsonl'` 有結果，就是這台的單。
2. 找不到 session，但單是從只在這台跑的 consumer repo 來的（標題帶該 repo 的 retro、內文寫「來源／從 <repo>#N 拆出」、在該 repo 實測或由它的 coordinator／commit 發現），也是這台的單；只是順帶提到那個 repo 不算。哪些 consumer 只在哪台跑，見 [CLAUDE.md](../../CLAUDE.md) 的 Other Repos。
3. 引用的 session 不在本機、也不是從只在這台跑的 repo 來的，是另一台的單，不碰。
4. 判斷不出來就不做，在回報或單上寫明。

另外，單上已有 `認領：<機器>／<session>` 留言、`<機器>` 不是這台的機器代號（`node scripts/issue-pool.mjs machine` 印出，形如 `m-` 加 8 碼十六進位；舊留言寫的是主機名稱，等於這台的也算這台）時，表示另一台已在做，也跳過。單內開頭的 `Orca: term_…` 不能用來判斷：Orca 不保存已關閉分頁的 handle，查不到不代表是另一台開的。

## Pull requests as a triage surface

**PRs as a request surface: no.** _(Set to `yes` if this repo treats external PRs as feature requests; `/triage` reads this flag.)_

When set to `yes`, PRs run through the same labels and states as issues, using the `gh pr` equivalents:

- **Read a PR**: `gh pr view <number> --json number,title,body,comments,reviews` and `gh pr diff <number>` for the diff. Not `--comments` without `--json`: off a tty it prints no body, and `scripts/claude-hook-bash-pitfalls.mjs` blocks it (#428).
- **List external PRs for triage**: `gh api --paginate 'repos/{owner}/{repo}/pulls?state=open' --jq '.[] | select(.author_association | IN("OWNER","MEMBER","COLLABORATOR") | not) | {number, title, author: .user.login, author_association, labels: [.labels[].name]}'`.
- **Comment / label / close**: `gh pr comment`, `gh pr edit --add-label`/`--remove-label`, `gh pr close`.

GitHub shares one number space across issues and PRs, so a bare `#42` may be either: resolve with `gh pr view 42` and fall back to `gh issue view 42`.

## When a skill says "publish to the issue tracker"

Create a GitHub issue.

## When a skill says "fetch the relevant ticket"

Read it as in **Read an issue** above.

## Wayfinding operations

Used by `/wayfinder`. The **map** is a single issue with **child** issues as tickets.

- **Map**: a single issue labelled `wayfinder:map`, holding the Notes / Decisions-so-far / Fog body. `node scripts/gh-tracker.mjs create --label wayfinder:map …`.
- **Child ticket**: an issue linked to the map as a GitHub sub-issue (see **Make an issue a sub-issue of a parent**). Where sub-issues aren't enabled, add the child to a task list in the map body and put `Part of #<map>` at the top of the child body. Labels: `wayfinder:<type>` (`research`/`prototype`/`grilling`/`task`). Once claimed, the ticket is assigned to the driving dev.
- **Blocking**: GitHub's **native issue dependencies**, the canonical, UI-visible representation. Add edges with `node scripts/gh-tracker.mjs blocked-by add <child> <blocker>...` (`remove` to drop them; several blockers in one call, no shell loop, #201); it calls `repos/ron03wlb/ron-skills/issues/<child>/dependencies/blocked_by` with each blocker's **database id**, which the API needs instead of the `#number`, and prints one line per blocker that succeeded, `BLOCKED_BY add <child> <blocker>`; when one fails it still does the rest and exits with the first failure's code. GitHub reports `issue_dependencies_summary.blocked_by` (open blockers only, the live gate). Where dependencies aren't available, fall back to a `Blocked by: #<n>, #<n>` line at the top of the child body. A ticket is unblocked when every blocker is closed.
- **Frontier query**: `gh issue list --state open --search 'parent-issue:<owner>/<repo>#<map> -is:blocked'` lists the map's open children without an open blocker (where sub-issues aren't enabled, scope to the map's task list and drop any with an open issue in the `Blocked by` line); then drop any with an assignee; first in map order wins.

## 母單

母單是範圍已定、子單已拆好的 issue：它只把子單分組，不派工、不驗收，開關跟著子單走。和 **Map**（`wayfinder:map`）不同：Map 還在探索，子票會陸續長出來；母單在建立時就拆完了。

- **辨識**：有 sub-issue（`sub_issues_summary.total > 0`）的 issue 就是母單，掛 `parent` label、不掛任何 triage label（[triage-labels.md](triage-labels.md#parent-label)）。
- **上游行為**：`/to-spec` 給 spec issue 掛 `ready-for-agent`；`/to-tickets` 把子單掛成該 spec 的 sub-issue、各掛 `ready-for-agent`，不動母單。所以 spec 一拆成子單，母單和子單都帶 `ready-for-agent`。本 repo 不改這兩個 skill，改由 pilot 的 Pool 規則排除母單、Reconcile 整理母單的 label 與重開（[pilot.md](pilot.md) 的 **Pool**、**Probe**），Close 在子單全部結束後關掉母單（**Close**）。
- **檢視**：
  - 可開工：`gh issue list --search 'is:open label:ready-for-agent -is:blocked' --limit 1000`
  - 母單：`gh issue list --search 'is:open label:parent'`
  - 某一組：`gh issue list --state all --search 'parent-issue:ron03wlb/ron-skills#<n>'`
  - 某一組的子單狀態、label、開著的 blocked-by：`node scripts/issue-pool.mjs children <n>`（一次 GraphQL，每張子單一行，用法見腳本開頭）。本 repo 不帶 `--ask-prefix`：pilot 的提問留言沒有共同開頭，所以不標 `ask`，要知道哪張在等回答仍得讀留言；統一提問格式時再另開單宣告前綴（#251 決定 A）。
- **關係總覽**：一次列出每張開著的 issue 的 parent、子單進度與相依：

  ```bash
  gh api graphql -f query='{repository(owner:"ron03wlb",name:"ron-skills"){issues(first:100,states:OPEN){nodes{number title parent{number} subIssuesSummary{total completed} blockedBy(first:10){nodes{number state}} blocking(first:10){nodes{number}}}}}}'
  ```
- **Claim**: `node scripts/gh-tracker.mjs edit <n> --add-assignee @me`, the session's first write.
- **Resolve**: `node scripts/gh-tracker.mjs comment <n> --body "<answer>"`, then `node scripts/gh-tracker.mjs close <n>`, then append a context pointer (gist + link) to the map's Decisions-so-far.
