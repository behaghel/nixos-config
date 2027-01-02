{ config, lib, pkgs, ... }:
{
  options.hub.devenv.package = lib.mkPackageOption pkgs "devenv" { };
  config.home.packages = [ config.hub.devenv.package ];
}
