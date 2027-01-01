#!/usr/bin/env bash
# Demonstrate the launcher contract, not VM isolation. No model or real remote.
set -euo pipefail
umask 077
agent-session __complete options:start | grep -Fxq -- --profile
scratch=$(mktemp -d)
scratch=$(cd "$scratch" && pwd -P)
trap 'rm -rf -- "$scratch"' EXIT
export HOME="$scratch" XDG_CONFIG_HOME="$scratch" GIT_CONFIG_NOSYSTEM=1
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_CONFIG_GLOBAL PI_SESSION_ID PI_SESSION_FILE
cd "$scratch"
mkdir agent-session
printf '#!/bin/sh\necho "Adapter: $1 session=$2 source=$3"\n' > adapter
chmod 700 adapter
jq -n --arg executable "$scratch/adapter" '{harness:"pi", profiles:{review:{mode:"restricted", harness:"pi", executable:$executable}}}' > agent-session/sandbox.json

git init -q -b master demo
cd demo
echo .worktrees/ > .gitignore
git add .gitignore
git -c user.name=Demo -c user.email=demo@example.invalid commit -qm initial
git clone -q --bare . ../origin.git
git remote add origin ../origin.git
git fetch -q origin
git branch -u origin/master

step() {
  printf '\n$ agent-session %s\n' "$*" >&2
  agent-session "$@"
}
step audit start --profile review
step audit launch
step audit resume
step audit list --inspect --json | jq -e '.sessions[0].execution | select(.mode == "restricted" and .profile == "review")'

printf '\nExpect refusal: no host execution.\n'
if step audit run true; then exit 1; fi
printf '\nRemoving the temporary policy. Expect refusal, not an ordinary agent.\n'
rm "$scratch/agent-session/sandbox.json"
if step audit resume; then exit 1; fi
printf '\nDone. Both commands were refused. Removing the temporary repository.\n'
