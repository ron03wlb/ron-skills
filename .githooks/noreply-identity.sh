# pre-commit 與 pre-push 共用的提交身分規則：公開 repo 只收 GitHub noreply 信箱（retro spay2 7a7eb272#1：以機器的全域工作身分提交，
# push 之後 CI 的個資檢查才擋，姓名與信箱已進公開的 refs/pull，收不回來）。由兩個 hook source，不單獨執行。

# noreply_email <信箱>：是 GitHub noreply 信箱時回 0。
noreply_email() { [[ $1 == ?*@users.noreply.github.com || $1 == noreply@github.com ]]; }

# 印出取得 noreply 身分的做法；只寫指令，不印出任何姓名或信箱。只設這個 shell 的環境變數，不改 git 設定。
noreply_identity_help() {
  cat <<'HELP'
  1. 先 git fetch origin main（沒 fetch 過的 origin/main 可能是歷史改寫前的提交）。身分取自 git log -1 origin/main，在同一個 shell 設好（指令前綴的 git -c user.email、--author 會各蓋掉一部分，不要混用）：
     export GIT_AUTHOR_NAME="$(git log -1 --format=%an origin/main)" GIT_AUTHOR_EMAIL="$(git log -1 --format=%ae origin/main)"
     export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME" GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"
HELP
}
