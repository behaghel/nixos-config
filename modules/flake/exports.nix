# Named consumer imports, independent of host and profile discovery.
{ lib, inputs, ... }:
let
  # Run upstream discovery separately: only project module families into the
  # public flake. No deployment constructors or per-system outputs are needed.
  discovered = inputs.flake-parts.lib.mkFlake { inherit inputs; } {
    systems = [ ];
    imports = [ inputs.nixos-unified.flakeModules.autoWire ];
  };
  shared = {
    fonts = ../nixos/gui/fonts.nix;
    localNetwork = ../common/local-network.nix;
    managedUsers = ../common/myusers.nix;
  };
in
{
  flake = {
    lib.mkHomeProfile = import ../lib/home-profile.nix;
    lib.mkOverlays = { emacs }: import ../../overlays/default.nix { inputs = { inherit emacs; }; };
    flakeModules = {
      homeActivation = ./activate-home.nix;
      nixpkgs = ./nixpkgs.nix;
    };
    inherit (discovered) homeModules;
    darwinModules = discovered.darwinModules // shared;
    nixosModules = discovered.nixosModules // shared;
    overlays = {
      default = lib.composeManyExtensions (import ../../overlays/default.nix { inherit inputs; });
      isync-oauth = import ../../overlays/isync-oauth.nix;
    };
  };
}
