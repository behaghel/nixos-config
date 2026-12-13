{ config, lib, pkgs, ... }:

let
  cfg = config.hub.herdr;
  toml = pkgs.formats.toml { };
in
{
  options.hub.herdr = {
    enable = lib.mkEnableOption "the Herdr terminal multiplexer";
    package = lib.mkOption {
      type = lib.types.package;
      default = import ./package.nix { inherit pkgs; };
      description = "The Herdr package to install and use for workon.";
    };
    bepo.enable = lib.mkEnableOption "BÉPO navigation shortcuts in Herdr and Ghostty";
    settings = lib.mkOption {
      type = toml.type;
      default = { };
      description = "Settings written to Herdr's config.toml. Leave empty to keep the file unmanaged.";
    };
    workon.enable = lib.mkEnableOption "using Herdr as the default workon backend instead of tmux";
  };

  config = {
    assertions = [{
      assertion = !cfg.workon.enable || cfg.enable;
      message = "hub.herdr.workon.enable requires hub.herdr.enable.";
    }];
    home.packages = lib.mkIf cfg.enable [ cfg.package ];
    hub.herdr.settings.keys = lib.mkIf cfg.bepo.enable (lib.mapAttrs (_: lib.mkDefault) (import ./bepo.nix));
    xdg.configFile."herdr/config.toml" = lib.mkIf (cfg.enable && cfg.settings != { }) {
      source = toml.generate "herdr-config.toml" cfg.settings;
    };
  };
}
