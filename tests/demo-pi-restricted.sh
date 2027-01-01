#!/usr/bin/env bash
# Run from the trusted checkout. The adapter receives only a fictional project.
set -euo pipefail
umask 077
mobile=no
resume=no
profile=restricted
case ${1:-} in
  --project) profile=project ;;
  --mobile-resume) mobile=yes; resume=yes ;;
  --mobile) mobile=yes ;;
  --resume) resume=yes ;;
  --contribution|'') ;;
  *) echo 'Usage: demo-pi-restricted.sh [--contribution|--mobile|--resume|--mobile-resume|--project]' >&2; exit 64 ;;
esac
(( $# <= 1 )) || exit 64
if [[ $mobile == yes ]]; then
  if [[ ${PILOT_PHONE_ONLY:-} != confirmed || ! -t 0 || ! -t 1 ]]; then
    echo 'Confirm phone-only access to Mac TCP 9443 and use a private terminal.' >&2
    exit 64
  fi
  fork=$(cd "${PILOT_MOBILE_FORK:-$HOME/ws/pi-mobile}" && pwd -P)
  tailscale=$(type -P tailscale)
  [[ $tailscale == /* ]]
fi
pilot=$(cd "$(dirname "$0")/../modules/home/pi/disposable" && pwd -P)
agent-session __complete options:start | grep -Fxq -- --sandbox
scratch=$(mktemp -d)
scratch=$(cd "$scratch" && pwd -P)
trap 'rm -rf -- "$scratch"' EXIT
export XDG_CONFIG_HOME="$scratch" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR PI_SESSION_ID PI_SESSION_FILE
cd "$scratch"
mkdir agent-session
{
  printf '#!/bin/bash\nexport PATH=%q:"$PATH"\n' "$(dirname "$(type -P qemu-img)")"
  if [[ ${1:-} == --contribution ]]; then
    printf 'exec /bin/bash %q contribution %q %q "$@"\n' \
      "$pilot/boot.sh" "$(type -P python3)" "$scratch/demo"
  elif [[ ${1:-} == --mobile-resume ]]; then
    printf 'exec /bin/bash %q mobile-resume %q %q %q "$@"\n' "$pilot/boot.sh" "$scratch/state" "$fork" "$tailscale"
  elif [[ ${1:-} == --resume ]]; then
    printf 'exec /bin/bash %q persistent %q "$@"\n' "$pilot/boot.sh" "$scratch/state"
  elif [[ ${1:-} == --mobile ]]; then
    printf 'exec /bin/bash %q mobile %q %q "$@"\n' "$pilot/boot.sh" "$fork" "$tailscale"
  else
    printf 'exec %q "$@"\n' "$pilot/$profile.sh"
  fi
} > adapter
chmod 700 adapter
jq -n --arg executable "$scratch/adapter" --arg profile "$profile" '{harness:"pi", ($profile):{pi:$executable}}' > agent-session/sandbox.json

git init -q -b master demo
cd demo
echo .worktrees/ > .gitignore
if [[ $mobile == yes ]]; then
  cat > expenses.csv <<'CSV'
date,currency,amount,category,description
2026-03-29,EUR,18.75,food,"Lunch, two people"
2026-03-30,USD,12.00,transport,Taxi
2026-04-02,EUR,-4.25,food,March lunch refund
2026-04-03,EUR,0.10,food,Apple
2026-04-03,EUR,0.20,food,Pear
2026-04-05,USD,9.99,books,Map
CSV
  git add .gitignore expenses.csv
else
  folder=src
  if [[ $profile == project ]]; then
    folder=lib
    printf 'local.txt\n' > .agent-session-exclude
    printf 'Fictional host-only settings\n' > local.txt
    git add .agent-session-exclude local.txt
  fi
  mkdir "$folder"
  printf 'module.exports = (price, refund) => price + refund;\n' > "$folder/total.cjs"
  printf '#!/bin/sh\nnode -e "console.log(require(\x27./%s/total.cjs\x27)(800, 200))"\n' "$folder" > total
  chmod 755 total
  git add .gitignore "$folder" total
fi
git -c user.name=Demo -c user.email=demo@example.invalid commit -qm initial
git clone -q --bare . ../origin.git
git remote add origin ../origin.git
git fetch -q origin
git branch -u origin/master
base=$(git rev-parse HEAD)
if [[ $profile == project ]]; then
  printf '\nProject: /workspace writes directly to %s. This temporary demo removes the worktree after /quit.\n' "$PWD/.worktrees/audit"
  printf 'Public HTTP/S enabled: guest commands can send files to the Internet. Fictional data only.\n'
  printf 'Try !npm ping or !./total then fix lib/total.cjs in the guest. The host will show Git status without executing your edits.\n'
elif [[ $mobile == yes ]]; then
  printf '\nFictional expenses only. Private until /phone share. Use /phone off to revoke.\n\n'
else
  printf '\nTry !./total (1000), then fix the refund calculation in the VM.\n'
fi
if [[ ${1:-} == --contribution ]]; then
  printf 'Use /quit to review the change, revise it or sign a temporary checkpoint.\n\n'
elif [[ $resume == yes ]]; then
  printf 'Use /quit to suspend. Keep this demo shell open: closing it removes the temporary project and saved state.\n\n'
elif [[ $profile == restricted ]]; then
  printf 'Use /quit to review and export a private patch, or /export-patch after /changes to keep working.\nNothing is applied. Saved patches survive exit.\n\n'
fi
agent-session audit start --sandbox "$profile"
if [[ $resume == yes ]]; then
  while compgen -G "$scratch/state/*.json" >/dev/null; do
    if compgen -G "$scratch/state/*.json.phone" >/dev/null; then
      printf 'Suspended. Press Enter to resume with the phone if still authorized, private to revoke, or stop to remove the demo: '
    else
      printf 'Suspended. Press Enter to resume in a fresh VM, or type stop to remove the demo: '
    fi
    read -r reply || break
    case $reply in
      '') ;;
      private) rm -f -- "$scratch/state/"*.json.phone ;;
      stop) break ;;
      *) continue ;;
    esac
    agent-session audit resume
  done
fi
# Never execute checkout files on the host, even to verify the result.
test "$(git rev-parse HEAD)" = "$base"
test "$(git -C .worktrees/audit rev-parse HEAD)" = "$base"
if [[ $profile == project ]]; then
  git -C .worktrees/audit diff --cached --exit-code --quiet HEAD --
  git -C .worktrees/audit diff --exit-code --quiet HEAD -- local.txt .agent-session-exclude
  git -C .worktrees/audit status --porcelain --untracked-files=all
  git diff --exit-code --quiet HEAD --
  printf 'Primary unchanged. Removing demo.\n'
  exit 0
fi
git -C .worktrees/audit diff --exit-code --quiet HEAD --
test -z "$(git -C .worktrees/audit status --porcelain --untracked-files=all)"
printf 'Host checkout unchanged. Removing demo.\n'
