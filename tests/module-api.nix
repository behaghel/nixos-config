{ pkgs, lib, inputs }:
let
  platform = inputs.self;
  system = pkgs.stdenv.hostPlatform.system;
  # The consumer supplies only its own inputs and a stand-in activation package.
  # In particular, it does not import nixos-unified or the platform's hosts.
  consumer = inputs.flake-parts.lib.mkFlake {
    inputs = {
      self = consumer;
      inherit (inputs) nixpkgs emacs;
    };
  } {
    systems = [ system ];
    imports = [
      platform.flakeModules.nixpkgs
      platform.flakeModules.homeActivation
    ];
    perSystem = { pkgs, ... }: {
      packages.activate = assert pkgs.config.allowUnfree; pkgs.writeShellApplication {
        name = "fixture-activate";
        text = "exit 1";
      };
    };
  };
  home = inputs.home-manager.lib.homeManagerConfiguration {
    inherit pkgs;
    modules = [
      platform.homeModules.me
      {
        me.username = "fixture";
        home.homeDirectory = "/tmp/fixture";
        home.stateVersion = "25.11";
      }
    ];
  };
  shared = modules: [ modules.managedUsers modules.localNetwork modules.fonts ];
  linux = inputs.nixpkgs.lib.nixosSystem {
    system = "x86_64-linux";
    specialArgs.flake.inputs.self = ../.;
    modules = shared platform.nixosModules ++ [
      inputs.home-manager.nixosModules.home-manager
      {
        system.stateVersion = "25.11";
        myusers = [ "example" ];
      }
    ];
  };
  mac = inputs.nix-darwin.lib.darwinSystem {
    modules = shared platform.darwinModules ++ [
      inputs.home-manager.darwinModules.home-manager
      platform.darwinModules.utm-builder
      { nixpkgs.hostPlatform = "aarch64-darwin"; }
    ];
  };
in
assert lib.hasSuffix "/bin/activate-home" consumer.apps.${system}.default.program;
assert home.config.home.username == "fixture";
assert mac.config.hub.localNetwork.entries == { };
assert mac.config.fonts.packages != [ ];
assert !mac.config.hub.darwin.utmBuilder.enable;
assert mac.config.myusers == [ ];
assert linux.config.home-manager.users.example.home.username == "example";
assert !(builtins.elem "example" linux.config.nix.settings.trusted-users);
assert linux.config.hub.localNetwork.entries == { };
assert linux.config.fonts.packages != [ ];
pkgs.runCommand "module-api" { } "touch $out"
