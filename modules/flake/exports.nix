# Named consumer imports, independent of host and profile discovery.
{ lib, inputs, ... }:
let
  # Explicit names keep helpers from silently becoming public modules.
  paths = dir: names: lib.genAttrs names (name: dir + "/${name}");
  files = dir: names: lib.genAttrs names (name: dir + "/${name}.nix");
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
    darwinModules = shared // files ../darwin [
      "default" "homebrew-apps" "open-source-tailscale" "system-defaults"
      "utm-builder" "zsh-completion-fix"
    ] // { keyboard = ../darwin/keyboard; };
    nixosModules = shared // files ../nixos [ "default" "smtp2go" "utm-builder-image" ]
      // paths ../nixos [ "common" "gui" ];
    homeModules = files ../home [
      "darwin-only" "default" "dev" "gpg" "linux-only" "me" "nix-dev" "nix"
      "pass-launchers" "starship"
    ] // paths ../home [
      "alacritty" "dircolors" "direnv" "emacs" "file-associations" "firefox"
      "ghostty" "git" "hammerspoon" "herdr" "kitty" "mail" "notify" "opencode"
      "pass-keychain" "password-store" "pi" "shell" "ssh" "texlive" "tmux" "zsh"
    ];
    overlays = {
      default = lib.composeManyExtensions (import ../../overlays/default.nix { inherit inputs; });
      isync-oauth = import ../../overlays/isync-oauth.nix;
    };
  };
}
