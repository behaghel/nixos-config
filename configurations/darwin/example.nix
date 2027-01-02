{
  imports = [ ../../modules/common/myusers.nix ];
  nixpkgs.hostPlatform = "aarch64-darwin";
  system.stateVersion = 6;
  system.primaryUser = "example";
  myusers.example = ../home/example.nix;
}
