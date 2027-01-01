# Render the real mail module without importing a workstation profile.
let
  flake = builtins.getFlake (toString ../.);
  pkgs = flake.inputs.nixpkgs.legacyPackages.${builtins.currentSystem};
  profile = flake.inputs.home-manager.lib.homeManagerConfiguration {
    inherit pkgs;
    modules = [
      ../modules/home/mail
      {
        home.username = "fixture";
        home.homeDirectory = "/tmp/fixture";
        home.stateVersion = "25.11";
        hub.mail = {
          enable = true;
          workHistory = pkgs.stdenv.isDarwin;
          keychainPassEntries = [ "fixture/mail" ];
        };
      }
    ];
  };
in
profile.config.xdg.configFile."isyncrc".text
