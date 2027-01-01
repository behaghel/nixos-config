{ self, config, lib, ... }:
let
  policy = config.homeActivation.receipt;
in
{
  options.homeActivation.receipt = lib.mkOption {
    description = "Production checkout eligible for a local Pi receipt after plain Home Manager activation.";
    default = null;
    type = lib.types.nullOr (lib.types.submodule {
      options = {
        repository = lib.mkOption { type = lib.types.strMatching "[a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+"; };
        branch = lib.mkOption { type = lib.types.nonEmptyStr; };
        host = lib.mkOption { type = lib.types.nonEmptyStr; };
        user = lib.mkOption { type = lib.types.nonEmptyStr; };
        baseline = lib.mkOption { type = lib.types.strMatching "[a-f0-9]{40}"; };
      };
    });
  };

  config.perSystem = { self', pkgs, lib, ... }: {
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
          ${lib.optionalString (policy != null && pkgs.stdenv.isDarwin && self ? rev) ''
            receipt_user=${lib.escapeShellArg policy.user}
            if [[ $# -eq 0 && -z "''${DRY_RUN:-}" && "$(id -un)" == "$receipt_user" ]]; then
              runner=(${pkgs.python3}/bin/python3 ${../../scripts/activation-receipt.py}
                ${lib.escapeShellArgs [ self.rev policy.baseline policy.repository policy.branch policy.host ]})
            fi
          ''}
          "''${runner[@]}" ${lib.getExe self'.packages.activate} "$(id -un)"@ "$@"
        '';
      };
    };
  };
}
