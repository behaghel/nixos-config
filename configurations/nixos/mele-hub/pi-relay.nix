{ pkgs, ... }:
{
  # Manual pilot: neither activation nor boot should publish a relay.
  virtualisation.oci-containers = {
    backend = "podman";
    containers.pi-relay = {
      autoStart = false;
      # Upstream Docker Hub v0.3.1 multi-platform index.
      image = "docker.io/jacobmoura7/remote-pi-relay@sha256:7255159041fe32b02a30ba2e09a671fa00783f24c217750cbdf74c5f8b77a7b6";
      ports = [ "127.0.0.1:13070:3000" ];
      volumes = [ "pi-relay-mesh:/data" ];
      log-driver = "none";
      environment.RUST_LOG = "warn";
      extraOptions = [
        "--read-only"
        "--cap-drop=ALL"
        "--security-opt=no-new-privileges"
      ];
    };
  };

  systemd.services.podman-pi-relay.partOf = [ "pi-relay-serve.service" ];
  systemd.services.pi-relay-serve = {
    description = "Remote Pi pilot (tailnet HTTPS only)";
    bindsTo = [ "podman-pi-relay.service" "tailscaled.service" ];
    after = [ "podman-pi-relay.service" "tailscaled.service" ];
    # Foreground Serve removes this listener on exit without resetting others.
    serviceConfig.ExecStart = "${pkgs.tailscale}/bin/tailscale serve --https=9443 http://127.0.0.1:13070";
  };
}
