// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// 測試裡「佔住 slot 直到 gate 檔出現」的 sh 迴圈（#917）：裸的 `while [ ! -e gate ]` 在 gate 沒寫、或暫存目錄先被刪時永遠不結束，
// 而 t.after 只殺 heavy-slot 的 node 行程，它的 sh 子行程變成孤兒一直輪詢。這裡的迴圈有四個出口：gate 出現、目錄不在、父程序不在、輪詢次數到上限。
// 父程序那條（#917 重開）：起迴圈的行程（heavy-slot、pilot-land 的工作行程）被單獨殺掉時，sh 變成父程序為 1 的孤兒，不必等到次數上限；
// 次數上限在高負載下會被拉長（每圈另起一個 sleep），所以不能只靠它。$PPID 是 sh 啟動時的父程序，`kill -0` 是內建指令，不另起行程。

/** 回傳 POSIX sh 片段：每 0.05 秒輪詢，gate 存在、dir 不存在、父程序（$PPID）不在、或超過 limitS 秒就結束。參數原樣嵌入，可傳 '"$VAR"' 之類的 shell 寫法。 */
export function gateLoop(gate, dir, limitS = 60) {
  const max = Math.max(1, Math.ceil(limitS / 0.05));
  return `i=0; while [ ! -e ${gate} ] && [ -d ${dir} ] && kill -0 $PPID 2>/dev/null && [ $i -lt ${max} ]; do sleep 0.05; i=$((i+1)); done`;
}

/** 對 child 的整個程序群組送訊號（預設 SIGKILL），連 sh 子行程一起收掉；child 必須以 detached: true 啟動，已結束時不報錯。
 * 已結束有兩種：ESRCH（群組已不在），以及 macOS 的 EPERM：群組只剩還沒回收的殭屍 leader 時 kill(-pgid) 回 EPERM（Linux 回成功），
 * 群組裡還有活著的成員時照常送到、不回 EPERM（#917 重開：12/13 本機完整 bin/check 在 t.after 丟 `kill EPERM`）。測試的群組都是自己起的、同一個使用者，不會有真正的權限不足。 */
export function killGroup(child, signal = 'SIGKILL') {
  try { process.kill(-child.pid, signal); } catch (error) { if (error.code !== 'ESRCH' && error.code !== 'EPERM') throw error; }
}
