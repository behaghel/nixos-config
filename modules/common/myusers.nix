{ pkgs, lib, config, ... }:
{
  options.myusers = lib.mkOption {
    type = lib.types.attrsOf lib.types.deferredModule;
    description = ''
      Managed accounts keyed by username. Each value is a Home Manager
      module or module path. Configure nix.settings.trusted-users separately.
    '';
    default = { };
  };

  config = {
    users.users = lib.mapAttrs (name: _:
      lib.optionalAttrs pkgs.stdenv.isDarwin {
        home = "/Users/${name}";
      } // lib.optionalAttrs pkgs.stdenv.isLinux {
        isNormalUser = true;
      }
    ) config.myusers;

    home-manager.users = config.myusers;
  };
}
