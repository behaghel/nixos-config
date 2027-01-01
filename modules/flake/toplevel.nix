# Top-level flake glue to get our configuration working
{ inputs, ... }:

{
  imports = [
    inputs.nixos-unified.flakeModules.default
    inputs.nixos-unified.flakeModules.autoWire
  ];
  homeActivation.receipt = {
    repository = "behaghel/nixos-config";
    branch = "master";
    host = "F2400216";
    user = "hubertbehaghel";
    # Last confirmed activation before receipts were introduced (PR #161).
    baseline = "685c4d5cedd439871bef3b6cf7621d59603dc274";
  };

  perSystem = { self', pkgs, ... }: {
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
