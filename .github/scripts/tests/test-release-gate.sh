#!/usr/bin/env bash
# Tests release-gate.sh against throwaway git repositories and a stub gh that runs the
# script's real --jq filter. Usage: test-release-gate.sh. Prints one PASS/FAIL line per
# case; exits 1 on a failure.
set -u
here=$(cd "$(dirname "$0")" && pwd)
gate="$here/../release-gate.sh"
failures=0
dir=$(mktemp -d)
trap 'rm -rf "${dir:?}"' EXIT
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@test.local GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@test.local

# expect <description> <exit status> <text the output must contain> <gate arguments...>
expect() {
  local name=$1 want=$2 text=$3 status=0 output
  shift 3
  output=$("$gate" "$@" 2>&1) || status=$?
  if [ "$status" = "$want" ] && [[ "$output" == *"$text"* ]]; then
    echo "PASS $name"
  else
    echo "FAIL $name (exit $status, wanted $want and '$text'): $output"
    failures=$((failures + 1))
  fi
}

git init -q --bare "$dir/origin.git"
git init -q -b master "$dir/work"
cd "$dir/work" || exit 1
git remote add origin "$dir/origin.git"
git commit -q --allow-empty -m one
released=$(git rev-parse HEAD)
git tag 1.0.0
git tag -a 1.0.1 -m annotated
git commit -q --allow-empty -m two
git push -q origin master 1.0.0 1.0.1

git checkout -q "$released"
expect "lightweight tag at this commit" 0 "points at $released" tag 1.0.0
expect "annotated tag at this commit" 0 "points at $released" tag 1.0.1
expect "older commit on master" 0 "is on master" master
expect "tag missing on origin" 1 "no longer exists" tag 9.9.9
git push -q --force origin master:refs/tags/1.0.0 master:refs/tags/1.0.1
expect "tag moved since the run started" 1 "now points at" tag 1.0.0
expect "annotated tag replaced since the run started" 1 "now points at" tag 1.0.1

git checkout -q -b side "$released"
git commit -q --allow-empty -m unreviewed
expect "commit that is not on master" 1 "is not on master" master
git remote set-url origin "$dir/missing.git"
expect "tag when origin can't be read" 1 "Could not read tag" tag 1.0.0
expect "master when origin can't be read" 1 "Could not fetch master" master

mkdir "$dir/bin"
cat > "$dir/bin/gh" <<'STUB'
#!/usr/bin/env bash
# gh api <path> --jq <filter>
[ "$2" = "repos/owner/repo/environments/live" ] && [ -s "$STUB_RESPONSE" ] || { echo "gh: Not Found (HTTP 404)" >&2; exit 1; }
exec jq -r "$4" "$STUB_RESPONSE"
STUB
chmod +x "$dir/bin/gh"
export PATH="$dir/bin:$PATH" STUB_RESPONSE="$dir/environment.json" GITHUB_REPOSITORY=owner/repo

# approval <description> <exit status> <text> <can_admins_bypass> <protection_rules>
approval() {
  printf '{"can_admins_bypass": %s, "protection_rules": %s}' "$4" "$5" > "$STUB_RESPONSE"
  expect "$1" "$2" "$3" approval live
}
branch='{"type": "branch_policy"}'
reviewer='{"type": "required_reviewers", "prevent_self_review": true, "reviewers": [{"type": "User"}]}'
approval "reviewer required" 0 "needs someone else's approval" false "[$branch, $reviewer]"
approval "no protection at all" 1 "must require a reviewer" true "[]"
approval "no reviewer rule" 1 "must require a reviewer" false "[$branch]"
approval "admins can bypass" 1 "must require a reviewer" true "[$reviewer]"
approval "bypass setting missing" 1 "must require a reviewer" null "[$reviewer]"
approval "self-review allowed" 1 "must require a reviewer" false "[${reviewer/true/false}]"
approval "empty reviewer list" 1 "must require a reviewer" false "[${reviewer/\{\"type\": \"User\"\}/}]"
expect "environment doesn't exist" 1 "Could not read the other environment" approval other
: > "$STUB_RESPONSE"
expect "environment can't be read" 1 "Could not read the live environment" approval live
expect "unknown check" 1 "usage:" branch
expect "tag name missing" 1 "usage:" tag

[ "$failures" = 0 ] || { echo "$failures case(s) failed"; exit 1; }
