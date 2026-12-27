# Read only local `tailscale status --json`. Require operator-selected addresses,
# never grant a new device access based on a reused display name or OS.
def device($address):
  [.Self, .Peer[] | select(.TailscaleIPs | index($address))] |
  if length != 1 then error("missing or ambiguous device: \($address)") else .[0].TailscaleIPs end |
  if length == 2 and index($address) != null and ($address | test("^100[.]")) and
      (map(select(startswith("fd7a:115c:a1e0:"))) | length == 1)
  then [$address, (.[] | select(startswith("fd7a:115c:a1e0:")))]
  else error("expected a dual-stack Tailscale device: \($address)") end;

if .BackendState != "Running" or (.Self.TailscaleIPs | index($mac)) == null
then error("run on the intended Mac with Tailscale connected") else . end |
device($mac) as $m | device($phone) as $p | device($hub) as $h | device($other) as $o |
if ([$m[], $p[], $h[], $o[]] | unique | length) != 8 then error("device addresses overlap") else . end |
["mac4", "mac6", "phone4", "phone6"] as $clients |
["hub4", "hub6"] as $server |
{
  hosts: {mac4:$m[0], mac6:$m[1], phone4:$p[0], phone6:$p[1],
          hub4:$h[0], hub6:$h[1], other4:$o[0], other6:$o[1]},
  # Tailscale rejects /0 targets. Limit the IP set to the one affected port.
  ipsets: {"ipset:except-mele": [
    "add autogroup:internet", "add 100.64.0.0/10", "add fc00::/7",
    "add 10.0.0.0/8", "add 172.16.0.0/12", "add 192.168.0.0/16",
    "remove \($h[0])", "remove \($h[1])"
  ]},
  grants: [
    {src:["*"], dst:["*"], ip:["tcp:1-9442", "tcp:9444-65535", "udp:*", "icmp:*"]},
    {src:["*"], dst:["ipset:except-mele"], ip:["tcp:9443"]},
    {src:$clients, dst:$server, ip:["tcp:9443"]}
  ],
  ssh: [{action:"check", src:["autogroup:member"], dst:["autogroup:self"],
         users:["autogroup:nonroot", "root"]}],
  tests: [
    # Tailscale requires matching address families even for deny assertions.
    ("4", "6") as $family |
    "hub\($family)" as $dst |
    (("mac", "phone") | {src:(. + $family), proto:"tcp", accept:["\($dst):9443", "\($dst):22"]}),
    {src:"other\($family)", proto:"tcp", deny:["\($dst):9443"],
     accept:["\($dst):22", "\($dst):9442", "\($dst):9444", "mac\($family):9443"]}
  ]
}
