# Remote Pi mobile pilot

Manual only. Normal activation installs two stopped units. No Caddy site,
public firewall port, Funnel or persistent Serve rule is needed. The official
[relay](https://github.com/jacobaraujo7/remote_pi/tree/main/relay) runs under
Podman. Its membership database survives in `pi-relay-mesh`; container logs
are disabled. Treat the host as trusted with message contents. Service status,
connection metadata and certificate issuance can still disclose host names.

## Operator preflight

- Use fictional data and a test account without real credentials or access to
  work projects. A phone prompt can cause tools to run with the Mac user's
  privileges. Separate broker directories are not a sandbox. Pairing is shared
  across the account. History sync can include previous prompts and tool output.
- Confirm both clients and MeLE are on the intended tailnet. Require HTTPS
  certificates, MagicDNS and tailnet policy restricting MeLE TCP 9443 to the
  intended devices. Check for broader grants too. Do not proceed if unsure.
- After manually applying the MeLE configuration, inspect `tailscale serve status`,
  `tailscale funnel status` and `ss -ltn` there. Verify 9443 and 13070 are unused
  and no existing proxy publishes the backend. Do not reset unrelated routes.

## Fictional acceptance test

1. On MeLE, as operator, run `sudo systemctl start pi-relay-serve`.
   Check `tailscale serve status` reports tailnet only and `ss -ltn` shows the
   backend only on `127.0.0.1:13070`. Check `http://127.0.0.1:13070/health` locally.
   On both authorized devices open `https://<MeLE MagicDNS FQDN>:9443/health`.
   Verify access fails from a disallowed device and off tailnet. Stop on failure.
2. With the updated Mac launcher, use `pi-peers --mobile` at a disposable managed
   worktree root. Start ordinary `pi-peers` in another fictional worktree.
   Check `/remote-pi status` in both: relay off. The mobile one must show the
   exact MeLE HTTPS endpoint; the other must show `https://local-only.invalid`.
3. Set the same private HTTPS URL (without `/health`) in the [phone app](https://cockpit.jacobmoura.work/remote-pi)
   before pairing. If it cannot use that URL, stop. In the mobile session only,
   run `/remote-pi relay start`, verify status, then `/remote-pi pair` and scan
   locally. Do not share the QR code. Check the phone can reach only that agent.
4. Exchange a fictional prompt, check history, and verify a second explicitly
   connected worktree is distinguishable. Verify the local-only agent stays
   unreachable. Do not assume desktop approval dialogs are available on mobile.
5. Run `/remote-pi relay stop` in one mobile session. Verify the phone loses
   access to it while the other remains usable. Check `/remote-pi devices`,
   `/remote-pi revoke <shortid>` and failed reconnection. Stop every relay
   session; do not assume revocation instantly closes existing connections.

## Stop and rollback

Run `sudo systemctl stop pi-relay-serve podman-pi-relay` on MeLE. Verify the
Serve route and both listeners are gone. The named volume is retained; deleting
it is not device revocation. Revert the module import and manually reapply to
remove the units. Do not use real work data without policy approval and a
separate assessment of the account, device, app and relay trust boundaries.
