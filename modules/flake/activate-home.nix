{ self, ... }:
{
  perSystem = { self', pkgs, lib, ... }: {
    checks.activation-receipt = pkgs.runCommand "activation-receipt-tests"
      {
        nativeBuildInputs = [ pkgs.git pkgs.python3 ];
        RECEIPT_HELPER = ../../scripts/activation-receipt.py;
      } ''
      python3 ${../../tests/test-activation-receipt.py}
      touch "$out"
    '';

    # Enables 'nix run' to activate home-manager config.
    apps.default = {
      inherit (self'.packages.activate) meta;
      program = pkgs.writeShellApplication {
        name = "activate-home";
        text = ''
          #!/usr/bin/env bash
          # Be loud and fail fast during activation
          set -Eeuo pipefail
          set -x

          # Capture logs for troubleshooting while still printing to console
          LOG_DIR="''${XDG_CACHE_HOME:-$HOME/.cache}/nix-activate"
          LOG_FILE="$LOG_DIR/activate-home.log"
          mkdir -p "$LOG_DIR"
          # tee both stdout and stderr
          exec > >(tee -a "$LOG_FILE") 2>&1

          trap 'echo "Activation failed. See $LOG_FILE for details." >&2' ERR

          # Only plain `nix run` can report a deployment. Bind the receipt to
          # the clean flake revision, not just HEAD after the build finishes.
          runner=()
          ${lib.optionalString (pkgs.stdenv.isDarwin && self ? rev) ''
            if [[ $# -eq 0 && -z "''${DRY_RUN:-}" && "$(id -un)" == hubertbehaghel ]]; then
              runner=(${pkgs.python3}/bin/python3 ${../../scripts/activation-receipt.py} ${self.rev})
            fi
          ''}
          "''${runner[@]}" ${lib.getExe self'.packages.activate} "$(id -un)"@ "$@"
        '';
      };
    };
  };
}
