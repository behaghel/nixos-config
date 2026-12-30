# Top-level flake glue to get our configuration working
{ inputs, ... }:

{
  imports = [
    inputs.nixos-unified.flakeModules.default
    inputs.nixos-unified.flakeModules.autoWire
  ];
  perSystem = { self', pkgs, lib, ... }: {
    # For 'nix fmt'. Filter explicitly so accidental `nix fmt foo.py`
    # cannot mangle non-Nix sources.
    formatter = pkgs.writeShellApplication {
      name = "nix-fmt-only";
      runtimeInputs = [ pkgs.findutils pkgs.nixpkgs-fmt ];
      text = ''
        set -euo pipefail

        nix_files=()
        if [ "$#" -eq 0 ]; then
          while IFS= read -r -d ''' path; do
            nix_files+=("$path")
          done < <(find . -type f -name '*.nix' \
            -not -path './.git/*' \
            -not -path './result/*' \
            -print0)
        else
          for arg in "$@"; do
            if [ -d "$arg" ]; then
              while IFS= read -r -d ''' path; do
                nix_files+=("$path")
              done < <(find "$arg" -type f -name '*.nix' -print0)
            elif [[ "$arg" == *.nix ]]; then
              nix_files+=("$arg")
            fi
          done
        fi

        if [ "''${#nix_files[@]}" -eq 0 ]; then
          echo "nix fmt: no .nix files to format"
          exit 0
        fi

        exec nixpkgs-fmt "''${nix_files[@]}"
      '';
    };

    # Enables 'nix run' to activate.
    packages = {
      default = self'.packages.activate;
      pass-keychain = import ../home/pass-keychain { inherit pkgs; };
    };

    checks.agent-session = import ../../tests/agent-session.nix { inherit pkgs lib; };
    checks.gpg-module = import ../../tests/gpg-module.nix { inherit pkgs lib inputs; };
    checks.shell-module = import ../../tests/shell-module.nix { inherit pkgs; };
    checks.tailscale-policy = pkgs.runCommand "tailscale-policy-tests"
      { nativeBuildInputs = [ pkgs.jq ]; } ''
      mkdir -p tests configurations/tailscale
      cp ${../../tests/tailscale-policy.sh} tests/tailscale-policy.sh
      cp ${../../configurations/tailscale/policy.jq} configurations/tailscale/policy.jq
      bash tests/tailscale-policy.sh
      touch $out
    '';
    checks.mele-pi-relay = import ../../tests/mele-pi-relay.nix { inherit pkgs lib inputs; };
    checks.mele-exit-node = import ../../tests/mele-exit-node.nix { inherit pkgs lib inputs; };
    checks.yknotify-context = pkgs.runCommand "yknotify-context-tests"
      {
        nativeBuildInputs = [ pkgs.python3 pkgs.git ];
        YKNOTIFY_CONTEXT_HELPER = "${../home/darwin/yknotify}/context.py";
        PYTHONDONTWRITEBYTECODE = "1";
      } ''
      python3 ${../../tests/test-yknotify-context.py}
      python3 ${../../tests/test-yknotify-diagnostics.py}
      touch "$out"
    '';
    checks.aws-session-once = pkgs.runCommand "aws-session-once-tests"
      {
        nativeBuildInputs = [ pkgs.python3 ];
        AWS_SESSION_ONCE_HELPER = ../home/darwin/aws-session-once/aws-session-once.py;
        PYTHONDONTWRITEBYTECODE = "1";
      } ''
      python3 ${../../tests/test-aws-session-once.py}
      touch "$out"
    '';
    checks.file-associations = import ../../tests/file-associations.nix { inherit pkgs lib inputs; };
    checks.marketplace = import ../../tests/marketplace.nix { inherit pkgs lib; };
    checks.hammerspoon = import ../../tests/hammerspoon.nix { inherit pkgs; };
    checks.opencode-model-config-modes = import ../../tests/opencode-model-config-modes.nix { inherit pkgs lib inputs; };
    checks.opencode-context7 = import ../../tests/opencode-context7.nix { inherit pkgs lib inputs; };
    checks.pi-module = import ../../tests/pi-module.nix { inherit pkgs lib inputs; };
    checks.pi-relative-paths = pkgs.buildNpmPackage {
      pname = "pi-relative-paths-tests";
      version = "1.0.0";
      src = ../home/pi/relative-paths;
      npmDeps = pkgs.importNpmLock { npmRoot = ../home/pi/relative-paths; };
      npmConfigHook = pkgs.importNpmLock.npmConfigHook;
      nativeBuildInputs = [ pkgs.git ];
      dontNpmBuild = true;
      installPhase = ''
        export HOME="$TMPDIR/home"
        mkdir -p "$HOME"
        node --test test.ts
        touch "$out"
      '';
    };
    checks.tmux-recovery = import ../../tests/tmux-recovery.nix { inherit pkgs lib inputs; };
    checks.workon-herdr = import ../../tests/workon-herdr.nix { inherit pkgs lib inputs; };
    checks.zsh-direnv-completion = pkgs.runCommand "zsh-direnv-completion-test"
      {
        nativeBuildInputs = [ pkgs.bash pkgs.direnv pkgs.zsh ];
      } ''
      HOOK_FILE=${../../modules/home/direnv/completions.zsh} bash ${../../tests/zsh-direnv-completion.sh}
      touch $out
    '';

    # Flake inputs we want to update periodically
    # Run: `nix run .#update`.
    nixos-unified = {
      primary-inputs = [
        "nixpkgs"
        "home-manager"
        "nix-darwin"
        "nixos-unified"
        "nix-index-database"
        # "nixvim"
        "omnix"
      ];
    };
  };
}
