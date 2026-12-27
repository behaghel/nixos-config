{ pkgs, lib, inputs }:
let
  cfg = inputs.self.nixosConfigurations.mele-hub.config;
  relay = cfg.virtualisation.oci-containers.containers.pi-relay;
  serve = cfg.systemd.services.pi-relay-serve;
  start = serve.serviceConfig.ExecStart;
in
assert cfg.virtualisation.oci-containers.backend == "podman";
assert !relay.autoStart && serve.wantedBy == [ ];
assert builtins.match "docker.io/jacobmoura7/remote-pi-relay@sha256:[0-9a-f]{64}" relay.image != null;
assert relay.ports == [ "127.0.0.1:13070:3000" ];
assert relay.environment.RUST_LOG == "warn";
assert builtins.elem "--read-only" relay.extraOptions;
assert relay.log-driver == "none";
assert builtins.elem "podman-pi-relay.service" serve.bindsTo;
assert cfg.systemd.services.podman-pi-relay.wantedBy == [ ];
assert lib.hasSuffix "/bin/tailscale serve --https=9443 http://127.0.0.1:13070" start;
assert !builtins.any (port: builtins.elem port cfg.networking.firewall.allowedTCPPorts) [ 13070 9443 ];
pkgs.runCommand "mele-pi-relay-tests" { } "touch $out"
