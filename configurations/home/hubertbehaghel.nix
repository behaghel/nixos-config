{ flake, pkgs, lib, ... }:
let
  inherit (flake) inputs;
  inherit (inputs) self;
  isLinux = pkgs.stdenv.isLinux;
  homeHost = "F2400216";
in
{
  imports =
    [
      self.homeModules.default
      self.homeModules.dev
      self.homeModules.emacs
      self.homeModules.texlive
      self.homeModules.password-store
      self.homeModules.linux-only
    ] ++ lib.optionals (homeHost == "F2400216") [
      ./hubertbehaghel/F2400216.nix
    ];
  programs.gpg.useNixGPG = true;

  # Defined by /modules/home/me.nix
  # And used all around in /modules/home/*
  me = {
    username = "hubertbehaghel";
    fullname = "Hubert Behaghel";
    email = "hubert.behaghel@veriff.net";
  };

  home.packages = with pkgs; [
    gemini-cli
  ] ++ lib.optionals isLinux [
    codex
  ];

  hub.mail = {
    enable = true;
    workHistory = !isLinux;
    workBackup = !isLinux;
    keychainPassEntries = (import ./mail-pass-entries.nix)
      ++ lib.optional (!isLinux) "veriff/mail-backup/restic";
  } // lib.optionalAttrs isLinux {
    imapnotify = {
      enable = true;
      accounts = [ "work" ];
      notify = true;
    };
  };

  targets.genericLinux.enable = isLinux;

  hub.syncthing.enable = lib.mkIf (!isLinux) true;

  hub.pi = {
    enable = true;
    # Keep the existing macOS install; update it explicitly with `pi update`.
    # Linux still provisions Pi on hosts without that installation.
    npm.enable = isLinux;
    local.enable = true;
    ds4.enable = true;
  };

  home.stateVersion = "24.11";
}
