{ inputs, lib, ... }:
let
  # Only the remaining Linux deployment and its embedded profile require this.
  specialArgs.flake = { inherit inputs; };
in
{
  flake.nixosConfigurations.mele-hub = inputs.nixpkgs.lib.nixosSystem {
    inherit specialArgs;
    modules = [
      ../../configurations/nixos/mele-hub
      inputs.home-manager.nixosModules.home-manager
      {
        nix.settings.max-jobs = lib.mkDefault "auto";
        home-manager = {
          useGlobalPkgs = true;
          useUserPackages = true;
          extraSpecialArgs = specialArgs;
        };
      }
    ];
  };

  flake.darwinConfigurations.example = inputs.nix-darwin.lib.darwinSystem {
    modules = [
      ../../configurations/darwin/example.nix
      inputs.home-manager.darwinModules.home-manager
      { home-manager.useGlobalPkgs = true; home-manager.useUserPackages = true; }
    ];
  };

  perSystem = { pkgs, ... }: {
    legacyPackages.homeConfigurations.example = inputs.home-manager.lib.homeManagerConfiguration {
      inherit pkgs;
      modules = [
        ../../configurations/home/example.nix
        { home.homeDirectory = if pkgs.stdenv.isDarwin then "/Users/example" else "/home/example"; }
      ];
    };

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

    packages.pass-keychain = import ../home/pass-keychain { inherit pkgs; };
  };
}
