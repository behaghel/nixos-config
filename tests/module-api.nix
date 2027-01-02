{ pkgs, lib, inputs }:
let
  platform = inputs.self;
  # A newly discovered module must be published without a second registration.
  # Deployment outputs from the same upstream module must stay isolated.
  probe = inputs.flake-parts.lib.mkFlake {
    inputs = inputs // {
      nixos-unified.flakeModules.autoWire = {
        flake = {
          homeModules.probe = ../modules/home/me.nix;
          darwinModules.probe = ../modules/darwin/default.nix;
          nixosModules.probe = ../modules/nixos/default.nix;
          nixosConfigurations.unwanted = throw "Deployment leaked from discovery";
        };
      };
    };
  } {
    systems = [ ];
    imports = [ ../modules/flake/exports.nix ];
  };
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
      platform.homeModules.nix
      platform.homeModules.dev
      {
        hub.devenv.package = pkgs.hello;
        me.username = "fixture";
        home.homeDirectory = "/tmp/fixture";
        home.stateVersion = "25.11";
      }
    ];
  };
  profile = platform.lib.mkHomeProfile { nixIndexModule = inputs.nix-index-database.homeModules.nix-index; };
  shared = modules: [ modules.managedUsers modules.localNetwork modules.fonts ];
  linux = inputs.nixpkgs.lib.nixosSystem {
    system = "x86_64-linux";
    modules = shared platform.nixosModules ++ [
      platform.nixosModules.default
      inputs.home-manager.nixosModules.home-manager
      {
        system.stateVersion = "25.11";
        myusers.alice = {
          home.stateVersion = "25.11";
          home.sessionVariables.FIXTURE = "inline";
        };
      }
    ];
  };
  mac = inputs.nix-darwin.lib.darwinSystem {
    modules = shared platform.darwinModules ++ [
      inputs.home-manager.darwinModules.home-manager
      platform.darwinModules.utm-builder
      platform.darwinModules.default
      {
        nixpkgs.hostPlatform = "aarch64-darwin";
        nixpkgs.overlays = platform.lib.mkOverlays { inherit (inputs) emacs; };
        myusers.example = ../configurations/home/example.nix;
      }
    ];
  };
in
assert lib.assertMsg (probe.homeModules ? probe && probe.darwinModules ? probe && probe.nixosModules ? probe)
  "Discovered modules must not require manual registration";
assert !(probe.nixosConfigurations ? unwanted);
assert lib.hasSuffix "/bin/activate-home" consumer.apps.${system}.default.program;
assert lib.isDerivation consumer.checks.${system}.activation-receipt;
assert lib.all builtins.pathExists (builtins.attrValues platform.homeModules);
assert lib.all builtins.pathExists (builtins.attrValues platform.darwinModules);
assert home.config.home.username == "fixture";
assert mac.config.hub.localNetwork.entries == { };
assert mac.config.fonts.packages != [ ];
assert !mac.config.hub.darwin.utmBuilder.enable;
assert builtins.elem pkgs.hello home.config.home.packages;
assert home.config.programs.nix-index.enable;
assert (import platform.homeModules.default).home.stateVersion == profile.home.stateVersion;
assert lib.any (m: builtins.isAttrs m && (m.imports or [ ]) != [ ]) profile.imports;
assert mac.config.home-manager.users.example.home.username == "example";
assert linux.config.home-manager.users.alice.home.sessionVariables.FIXTURE == "inline";
assert linux.config.users.users.alice.isNormalUser;
assert !(builtins.elem "alice" linux.config.nix.settings.trusted-users);
assert linux.config.hub.localNetwork.entries == { };
assert linux.config.fonts.packages != [ ];
pkgs.runCommand "module-api" { } "touch $out"
