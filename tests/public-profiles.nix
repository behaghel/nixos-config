{ pkgs, lib, inputs, receiptPolicy }:
let
  inherit (inputs) self;
  homes = self.legacyPackages.${pkgs.stdenv.hostPlatform.system}.homeConfigurations;
  mac = self.darwinConfigurations.example.config;
in
assert lib.assertMsg (receiptPolicy == null) "Public examples must not publish deployment receipts";
assert lib.assertMsg (builtins.attrNames self.darwinConfigurations == [ "example" ])
  "Only the synthetic Mac belongs in the public flake";
# The Linux host still imports hub. Helpers must not become standalone profiles.
assert lib.assertMsg (builtins.attrNames homes == [ "example" "hub" ])
  "Unexpected public Home Manager profile";
assert builtins.attrNames mac.myusers == [ "example" ];
assert !(builtins.elem "example" mac.nix.settings.trusted-users);
assert mac.home-manager.users.example.home.username == "example";
assert homes.example.config.home.username == "example";
pkgs.runCommand "public-profiles" { } "touch $out"
