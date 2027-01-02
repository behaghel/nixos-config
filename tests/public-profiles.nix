{ pkgs, lib, inputs }:
let
  inherit (inputs) self;
  system = pkgs.stdenv.hostPlatform.system;
  homes = self.legacyPackages.${system}.homeConfigurations;
  deploymentNames = [ "default" "activate" "switch" "boot" "test" "rollback" "build" "update" ];
  mac = self.darwinConfigurations.example.config;
in
assert lib.assertMsg (lib.all (name: !(builtins.hasAttr name self.packages.${system})
  && !(builtins.hasAttr name self.apps.${system})) deploymentNames)
  "Public outputs must not expose deployment commands";
assert !(inputs ? nixos-unified || self ? nixos-unified);
assert builtins.attrNames self.nixosConfigurations == [ "mele-hub" ];
assert self.nixosConfigurations.mele-hub.config.home-manager.users.hub.home.homeDirectory == "/home/hub";
assert lib.assertMsg (builtins.attrNames self.darwinConfigurations == [ "example" ])
  "Only the synthetic Mac belongs in the public flake";
# The Linux account belongs only to its system, not the standalone examples.
assert lib.assertMsg (builtins.attrNames homes == [ "example" ])
  "Unexpected public Home Manager profile";
assert builtins.attrNames mac.myusers == [ "example" ];
assert !(builtins.elem "example" mac.nix.settings.trusted-users);
assert mac.home-manager.users.example.home.username == "example";
assert homes.example.config.home.username == "example";
pkgs.runCommand "public-profiles" { } "touch $out"
