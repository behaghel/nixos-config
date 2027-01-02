# This is your nixos configuration.
# For home configuration, see /modules/home/*
{ pkgs, lib, ... }:
{
  imports = [
    ./common
    ./smtp2go.nix
  ];
  services.openssh.enable = true;

  hardware.gpgSmartcards.enable = true;
  services.pcscd.enable = true;
  services.udev.packages = lib.mkBefore [
    pkgs.ccid
  ];
}
