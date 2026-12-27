# Tailnet policy

`policy.jq` is the source for the **whole** policy, not an additional grant.
Changes require manual review and publication in the Tailscale JSON editor.
Nix activation does not change the tailnet. Keep the device inventory and
rendered policy private. No API credentials are required.

From the intended Mac, check all four devices against the admin console and
set `MAC`, `PHONE`, `HUB` (MeLE) and `OTHER` (negative test device) to their
Tailscale IPv4 addresses. Do not select devices by display name alone.

```sh
tailscale status --json | jq -e --arg mac "$MAC" --arg phone "$PHONE" \
  --arg hub "$HUB" --arg other "$OTHER" -f configurations/tailscale/policy.jq
```

The renderer looks up matching IPv6 addresses. Review all eight aliases.
The policy keeps broad connectivity except TCP 9443 on MeLE. It is not a
least-privilege redesign. It preserves the original Tailscale SSH check rule;
network tests for port 22 do not test SSH authentication. The other device is
only a test witness, not a deny list. Grants are additive.

1. Keep the relay stopped. Save a private copy of the previous live policy.
   Reconcile any changes made since the original allow-all policy first.
2. Replace the JSON editor contents with the full output. Require Tailscale
   validation and all six embedded tests to pass. Never keep a catch-all grant.
3. Check new SSH connections, exit-node browsing and existing services. Then
   follow the [pilot procedure](../nixos/mele-hub/pi-relay.md), including a
   negative connection test. Stop the relay before rolling back the policy.
4. Stop the relay before re-enrolling or replacing devices. Recheck addresses,
   render and publish again before restarting: a new MeLE IP would otherwise
   match the broad grant; reassigned client addresses could confer access.

`devenv -q shell -- bash tests/tailscale-policy.sh` checks the generator with
fictional devices, not Tailscale's policy evaluator or live connectivity.
