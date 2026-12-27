#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
fixture=$(jq -n '[1,2,3,4] | map({TailscaleIPs:["100.64.0.\(.)", "fd7a:115c:a1e0::\(.)"]}) |
  {BackendState:"Running", Self:.[0], Peer:{phone:.[1], hub:.[2], other:.[3]}}')
render() {
  jq -e --arg mac 100.64.0.1 --arg phone 100.64.0.2 --arg hub 100.64.0.3 \
    --arg other 100.64.0.4 -f configurations/tailscale/policy.jq
}
render <<<"$fixture" | jq -e '
  .ipsets["ipset:except-mele"] == ["add 0.0.0.0/0","add ::/0","remove 100.64.0.3","remove fd7a:115c:a1e0::3"] and
  (.grants | length == 3) and
  .grants[0] == {src:["*"], dst:["ipset:except-mele"], ip:["*"]} and
  .grants[1] == {src:["*"], dst:["hub4","hub6"], ip:["tcp:0-9442","tcp:9444-65535","udp:*","icmp:*"]} and
  .grants[2] == {src:["mac4","mac6","phone4","phone6"], dst:["hub4","hub6"], ip:["tcp:9443"]} and
  .hosts.phone6 == "fd7a:115c:a1e0::2" and .hosts.hub4 == "100.64.0.3" and
  .ssh[0].action == "check" and .ssh[0].dst == ["autogroup:self"] and
  (.tests | length == 6) and (.tests | map(select(.deny != null)) | length == 2)' >/dev/null
for change in 'del(.Peer.phone)' '.Peer.extra=.Peer.hub' '.Peer.other.TailscaleIPs[1]=.Self.TailscaleIPs[1]' '.Peer.hub.TailscaleIPs |= .[:1]'; do
  if jq "$change" <<<"$fixture" | render >/dev/null 2>&1; then
    echo "unexpectedly accepted: $change" >&2
    exit 1
  fi
done
