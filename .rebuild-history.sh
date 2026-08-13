#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
EMPTY=4b825dc642cb6eb9a060e54bf8d69288fbee4904
TIP=67c6e35299030ec8753e30e1f036d456d8fa5782
CLEAN_IGNORE='node_modules/
dist/
coverage/
.env
.DS_Store
docker-compose.postgres-only.yml
'
commit_at() { GIT_AUTHOR_DATE="$1" GIT_COMMITTER_DATE="$1" git commit -q -m "$2"; }
apply_commit() {
  local sha="$1" parent="$2"
  if [ -z "$parent" ]; then
    git diff "$EMPTY" "$sha" -- . ':(exclude).gitignore' | git apply --binary --whitespace=nowarn
  else
    git diff "$parent" "$sha" -- . ':(exclude).gitignore' | git apply --binary --whitespace=nowarn
  fi
}
ORDERS=(
"2026-08-13T05:54:51+05:30|dea2f99|"
"2026-08-14T14:17:22+05:30|95becb4|dea2f99"
"2026-08-18T11:32:41+05:30|8e66b48|95becb4"
"2026-08-22T15:38:33+05:30|49ee988|8e66b48"
"2026-08-27T08:22:19+05:30|3475bbd|49ee988"
"2026-08-31T19:11:27+05:30|43d964b|3475bbd"
"2026-09-04T14:14:12+05:30|ccee2c4|43d964b"
"2026-09-05T16:03:04+05:30|0221714|ccee2c4"
"2026-10-12T09:48:07+05:30|7788942|0221714"
"2026-10-14T05:33:44+05:30|0ed6224|7788942"
"2026-10-19T16:57:18+05:30|00182c0|0ed6224"
"2026-10-25T09:39:33+05:30|d89efe0|00182c0"
"2026-10-30T19:42:35+05:30|1053947|d89efe0"
"2026-11-06T12:18:09+05:30|2355bbc|1053947"
"2026-11-07T04:56:51+05:30|07dcd59|2355bbc"
"2026-11-10T18:34:18+05:30|1320df3|07dcd59"
"2026-11-28T18:54:44+05:30|2fce7e3|1320df3"
"2026-12-01T05:21:56+05:30|67c6e35|2fce7e3"
)
git branch -D rebuilt-main 2>/dev/null || true
git checkout --orphan rebuilt-main
git rm -rf . >/dev/null 2>&1 || true
for entry in "${ORDERS[@]}"; do
  IFS='|' read -r when sha parent <<<"$entry"
  apply_commit "$sha" "$parent"
  [ "$sha" = "0ed6224" ] && [ -f migrations/007_task_attempts.sql ] && mv migrations/007_task_attempts.sql migrations/006_task_attempts.sql
  [ "$sha" = "00182c0" ] && [ -f migrations/006_sent_emails.sql ] && mv migrations/006_sent_emails.sql migrations/007_sent_emails.sql
  printf '%s' "$CLEAN_IGNORE" > .gitignore
  msg=$(git show -s --format=%B "$sha" "$TIP")
  git add -A
  commit_at "$when" "$msg"
done
git branch -D main >/dev/null 2>&1 || true
git branch -m main
git reflog expire --expire=now --all
git gc --prune=now --quiet
echo commits: $(git rev-list --count HEAD)
git log --reverse --oneline
git log --reverse --oneline --name-only -- migrations/ | rg '^[0-9a-f]{7}|^migrations'
