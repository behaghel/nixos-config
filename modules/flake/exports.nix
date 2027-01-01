# Named consumer imports, independent of host and profile discovery.
{ lib, ... }:
let
  shared = {
    fonts = ../nixos/gui/fonts.nix;
    localNetwork = ../common/local-network.nix;
    managedUsers = ../common/myusers.nix;
  };
in
{
  # Unlike nixosModules, flake-parts does not merge Darwin exports by name.
  # Preserve the existing auto-wired module paths alongside explicit exports.
  options.flake.darwinModules = lib.mkOption {
    type = lib.types.lazyAttrsOf lib.types.raw;
  };

  config.flake = {
    flakeModules = {
      homeActivation = ./activate-home.nix;
      nixpkgs = ./nixpkgs.nix;
    };
    darwinModules = shared;
    nixosModules = shared;
  };
}
