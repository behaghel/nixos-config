{ pkgs, lib, ... }:
let
  evaluate = settings: (lib.evalModules {
    specialArgs = {
      inherit pkgs;
      flake.inputs.self = ../.;
    };
    modules = [
      ../modules/common/myusers.nix
      {
        options = {
          users.users = lib.mkOption { type = lib.types.attrs; };
          home-manager.users = lib.mkOption { type = lib.types.attrs; };
          nix.settings.trusted-users = lib.mkOption {
            type = lib.types.listOf lib.types.str;
            default = [ "root" ];
          };
        };
      }
      settings
    ];
  }).config;
  empty = evaluate { };
  selected = evaluate { myusers = [ "alice" ]; };
  explicit = evaluate {
    myusers = [ "alice" "bob" ];
    nix.settings.trusted-users = [ "root" "bob" ];
  };
in
assert lib.assertMsg (empty.users.users == { } && empty.home-manager.users == { })
  "Files under configurations/home must not create accounts";
assert lib.assertMsg (builtins.attrNames selected.users.users == [ "alice" ]
  && builtins.attrNames selected.home-manager.users == [ "alice" ]
  && selected.nix.settings.trusted-users == [ "root" ])
  "Selecting a managed account must not grant Nix trust";
assert lib.assertMsg (explicit.nix.settings.trusted-users == [ "root" "bob" ])
  "The host alone selects additional trusted users";
pkgs.runCommand "user-trust" { } "touch $out"
