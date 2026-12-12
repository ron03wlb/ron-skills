// 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
// 測試裡「佔住 slot 直到 gate 檔出現」的 sh 迴圈（#917）：裸的 `while [ ! -e gate ]` 在 gate 沒寫、或暫存目錄先被刪時永遠不結束，
// 而 t.after 只殺 heavy-slot 的 node 行程，它的 sh 子行程變成孤兒一直輪詢。這裡的迴圈有三個出口：gate 出現、目錄不在、輪詢次數到上限。

/** 回傳 POSIX sh 片段：每 0.05 秒輪詢，gate 存在、dir 不存在、或超過 limitS 秒就結束。參數原樣嵌入，可傳 '"$VAR"' 之類的 shell 寫法。 */
export function gateLoop(gate, dir, limitS = 60) {
  const max = Math.max(1, Math.ceil(limitS / 0.05));
  return `i=0; while [ ! -e ${gate} ] && [ -d ${dir} ] && [ $i -lt ${max} ]; do sleep 0.05; i=$((i+1)); done`;
}

/** 對 child 的整個程序群組送訊號（預設 SIGKILL），連 sh 子行程一起收掉；child 必須以 detached: true 啟動，已結束（ESRCH）時不報錯。 */
export function killGroup(child, signal = 'SIGKILL') {
  try { process.kill(-child.pid, signal); } catch (error) { if (error.code !== 'ESRCH') throw error; }
}
