#!/bin/bash
# 由 setup-workflow 範本同步，勿在此改：改正本後以 copy-templates.mjs 複製（副本清單 docs/agents/workflow-templates.json）。
# 在「碰不到使用者桌面」的保護下執行一條指令：測試或審查腳本真的執行 shell 指令時，`open f` 會在使用者螢幕上開視窗。
# 任何語言的測試都能包：`bash scripts/no-desktop.sh -- uv run pytest`、`bash scripts/no-desktop.sh -- node --test a.test.mjs`、整套回歸也是。
#
# 用法：bash no-desktop.sh [--allow-nested] [--deny <程式名稱>]… [--allow-exec <目錄>]… -- <指令> [參數…]
#   --allow-nested       指令裡有會自己啟動 sandbox-exec 的測試時帶：沙箱不能巢狀，只有 sandbox-exec 這支改在保護外啟動，由它自己的設定負責；其餘照舊受保護。
#                        要帶在最外層：外層沒帶時，裡面再帶也沒有作用。
#   --deny <名稱>         另外擋下這個名稱的執行檔（例如 git）。
#   --allow-exec <目錄>   這個目錄（絕對路徑，不能是 symlink）底下的執行檔都放行，優先於上面的規則：測試放假程式的目錄，或 /Applications 裡要用的工具。
#                        Orca.app 裡的程式（CLI 要用到主程式）與 Xcode 的命令列工具已經放行。
# macOS：經 sandbox-exec，絕對路徑、`command -p`、`env -i`、複製改名都擋得到。每次先用只印用法的 `/usr/bin/open -h` 確認真的擋得住，
#   沙箱起不來或擋不住就不執行指令。已經在同樣擋得住的保護裡時不再包一層（帶 --deny、--allow-exec 時例外）。
# 其他系統沒有 sandbox-exec：PATH 最前面放同名的假程式，擋得到名稱、擋不到絕對路徑。
# stdout 與 exit code 都是那條指令的。exit 70 且 stderr 有 `NO_DESKTOP_FAILED <原因>`：保護起不來，指令沒有執行；exit 2 是用法錯誤。
# 不擋網路、檔案與其他程式：這是防止誤開視窗，不是隔離惡意程式。
set -u
PROGRAMS='open|osascript|osacompile|say|afplay|launchctl|screencapture|shortcuts|automator|qlmanage|pbcopy|pbpaste|code|xdg-open'
usage() { echo '用法：bash no-desktop.sh [--allow-nested] [--deny <程式名稱>]… [--allow-exec <目錄>]… -- <指令> [參數…]' >&2; exit 2; }
failed() { echo "NO_DESKTOP_FAILED $1：指令沒有執行。" >&2; exit 70; }

nested= extra= allowed= allowed_path=
while [ $# -gt 0 ]; do
  case $1 in
    --allow-nested) nested=1; shift ;;
    --deny) case ${2-} in ''|*[!A-Za-z0-9_.-]*) usage ;; esac; extra="$extra|${2//./\\.}"; shift 2 ;;
    --allow-exec) case ${2-} in /*) ;; *) usage ;; esac; case $2 in *[\"\\]*) usage ;; esac; allowed="$allowed (subpath \"$2\")"; allowed_path="$allowed_path$2:"; shift 2 ;;
    --) shift; break ;;
    *) usage ;;
  esac
done
[ $# -gt 0 ] || usage

# 啟動指令的方式：PATH 上找不到是 127，其餘起不來（被擋、絕對路徑不存在）是 126（bash 3.2 的 exec 被擋時是 1，sandbox-exec 自己啟動時都是 71）
launch='shopt -s execfail; exec -- "$@"; [ $? -eq 127 ] && exit 127; exit 126'

# macOS 看系統目錄，不靠 uname 或 OSTYPE：測試常把 PATH 換成只有假程式的目錄，環境變數也可能被改掉
if [ -d /System/Library/CoreServices ]; then
  # 兩支都只印用法，擋不住也不會開視窗；被沙箱擋下時 bash 回 126
  probe='/usr/bin/open -h; [ $? -eq 126 ] || exit 1; /usr/bin/osascript -h; [ $? -eq 126 ]'
  if [ -z "$extra$allowed" ] && /bin/bash -c "$probe" >/dev/null 2>&1; then exec /bin/bash -c "$launch" bash "$@"; fi
  # 後面的規則優先。ps 是 setuid，在沙箱裡一律起不來，它不碰桌面，改在沙箱外執行。
  # 桌面程式連讀都不給，複製出來改名一樣開不了。
  profile="(version 1)
(allow default)
(deny process-exec (regex #\"^/(System/)?Applications/\"))
(allow process-exec (subpath \"/Applications/Orca.app/Contents\") (regex #\"^/Applications/Xcode[^/]*\\.app/Contents/Developer/(usr|Toolchains|Library)/\"))
(deny process-exec (regex #\"/($PROGRAMS$extra)\$\"))
(deny file-read-data (regex #\"^/(usr/)?s?bin/($PROGRAMS)\$\"))
(deny appleevent-send)
(deny mach-lookup (global-name-regex #\"^com\\.apple\\.(lsd|coreservices|launchservices|windowserver|pasteboard)\"))
(allow process-exec (literal \"/bin/ps\") (with no-sandbox))${allowed:+
(allow process-exec$allowed)}"
  [ -z "$nested" ] || profile="$profile
(allow process-exec (literal \"/usr/bin/sandbox-exec\") (with no-sandbox))"
  reason=$(/usr/bin/sandbox-exec -p "$profile" /usr/bin/true 2>&1) || failed "sandbox-exec 起不來（${reason:-沒有訊息}；已經在別的沙箱裡時改到外面執行）"
  /usr/bin/sandbox-exec -p "$profile" /bin/bash -c "$probe" >/dev/null 2>&1 || failed '沙箱擋不住 /usr/bin/open 或 /usr/bin/osascript'
  exec /usr/bin/sandbox-exec -p "$profile" /bin/bash -c "$launch" bash "$@"
fi

# 假程式放在使用者自己的固定目錄，重複使用、不必清：這樣才能直接 exec，訊號、Ctrl-C 與 exit code 都和沒包一樣。
tools=/usr/bin:/bin
fakes=/tmp/no-desktop-$UID
PATH=$PATH:$tools mkdir -m 700 "$fakes" 2>/dev/null
[ -d "$fakes" ] && [ ! -L "$fakes" ] && [ -O "$fakes" ] || failed "$fakes 不是自己的目錄"
# 參數：目錄、名稱。先寫暫名再改名，同時跑的幾份不會看到寫到一半的檔。
fake() {
  [ ! -x "$1/$2" ] || return 0
  printf '#!/bin/sh\necho "no-desktop：%s 被擋下" >&2\nexit 126\n' "$2" > "$1/.$2.$$" && PATH=$PATH:$tools chmod 755 "$1/.$2.$$" && PATH=$PATH:$tools mv -f "$1/.$2.$$" "$1/$2" || failed '寫不了假程式'
}
IFS='|' read -r -a names <<<"$PROGRAMS"
for name in "${names[@]}"; do fake "$fakes" "$name"; done
front=$fakes
IFS='|' read -r -a names <<<"${extra#|}"
for name in ${names[@]+"${names[@]}"}; do
  # --deny 的每個名稱各一個目錄，不影響沒帶它的呼叫
  name=${name//\\/}
  PATH=$PATH:$tools mkdir -p "$fakes/deny-$name" || failed '寫不了假程式'
  fake "$fakes/deny-$name" "$name"
  front=$fakes/deny-$name:$front
done
PATH=$allowed_path$front:$PATH
export PATH
exec /bin/bash -c "$launch" bash "$@"
