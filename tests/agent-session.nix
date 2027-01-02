{ pkgs, lib, ... }:
let
  evaluated = lib.evalModules {
    specialArgs = { inherit pkgs; };
    modules = [
      ../modules/flake/agent-session/devenv.nix
      {
        options = {
          packages = lib.mkOption { type = lib.types.listOf lib.types.package; default = [ ]; };
          env = lib.mkOption { type = lib.types.attrsOf lib.types.anything; default = { }; };
          assertions = lib.mkOption { type = lib.types.listOf lib.types.anything; default = [ ]; };
          enterShell = lib.mkOption { type = lib.types.lines; default = ""; };
        };
        config.agentSession.enable = true;
      }
    ];
  };
  hookConfig = pkgs.writeText "agent-session-test-hook-config.json" "{}";
  withHooks = evaluated.extendModules {
    modules = [{
      options.git-hooks = {
        enable = lib.mkOption { type = lib.types.bool; default = true; };
        configFile = lib.mkOption { type = lib.types.package; default = hookConfig; };
      };
    }];
  };
  cfg = withHooks.config;
  moduleSource = lib.fileset.toSource {
    root = ../modules/flake/agent-session;
    fileset = lib.fileset.fileFilter (file: file.hasExt "ts" || file.name == "devenv.nix") ../modules/flake/agent-session;
  };
  # Repository policy and template edits must not invalidate CLI integration.
  adoption = pkgs.runCommand "agent-session-adoption-tests" {
    nativeBuildInputs = [ pkgs.bun pkgs.git pkgs.bash pkgs.nix ];
  } ''
    export HOME=$(mktemp -d)
    export XDG_CONFIG_HOME="$HOME/.config"
    export GIT_CONFIG_NOSYSTEM=1
    mkdir tests
    cp ${./agent-session-templates.test.ts} tests/agent-session-templates.test.ts
    cp -R ${../templates} templates
    cp ${../devenv.nix} devenv.nix
    cp ${../AGENTS.md} AGENTS.md
    cp ${../.gitignore} .gitignore
    bun test ./tests/agent-session-templates.test.ts --timeout 90000
    touch "$out"
  '';
  # Keep capability tests independent of the CLI bundle and consumer config.
  capability = { name, sources, tools ? [ ], node ? false }:
    let
      test = "tests/agent-session-${name}.test.ts";
      src = lib.fileset.toSource {
        root = ../.;
        fileset = lib.fileset.unions (sources ++ [
          (../. + "/${test}")
          ../modules/flake/agent-session/runtime.ts
          ../modules/flake/agent-session/types.ts
        ]);
      };
    in
    pkgs.runCommand "agent-session-${name}-tests" {
      nativeBuildInputs = [ (if node then pkgs.nodejs_24 else pkgs.bun) ] ++ tools;
    } ''
      export HOME=$(mktemp -d)
      export XDG_CONFIG_HOME="$HOME/.config"
      export GIT_CONFIG_NOSYSTEM=1
      cd ${src}
      ${if node then "node --test --test-timeout=90000 ./${test}" else "bun test ./${test} --timeout 90000"}
      touch "$out"
    '';
  argumentTests = capability {
    name = "arguments";
    sources = [
      ../modules/flake/agent-session/arguments.ts
      ../modules/flake/agent-session/names.ts
      ../modules/flake/agent-session/preferences.ts
    ];
  };
  batchReceiptTests = capability {
    name = "batch-receipt";
    sources = [ ../modules/flake/agent-session/batch-receipt.ts ../modules/flake/agent-session/names.ts ];
  };
  eligibilityTests = capability {
    name = "eligibility";
    sources = [ ../modules/flake/agent-session/eligibility.ts ];
  };
  gitTests = capability {
    name = "git";
    sources = [ ../modules/flake/agent-session/git.ts ./agent-session-repository.ts ];
    tools = [ pkgs.git ];
  };
  inactivityTests = capability {
    name = "inactivity";
    sources = [ ../modules/flake/agent-session/inactivity.ts ];
  };
  ownershipTests = capability {
    name = "ownership";
    sources = [ ../modules/flake/agent-session/ownership-tree.ts ];
  };
  presentationTests = capability {
    name = "presentation";
    node = true;
    sources = [
      ../modules/flake/agent-session/batch-output.ts
      ../modules/flake/agent-session/cleanup-preview.ts
    ];
  };
  retirementJournalTests = capability {
    name = "retirement-journal";
    node = true;
    sources = [ ../modules/flake/agent-session/retirement-journal.ts ];
  };
  combine = integration: pkgs.runCommand "agent-session-tests" {
    inherit (integration) AGENT_SESSION_TEST_CLI;
    passthru = { inherit integration adoption argumentTests batchReceiptTests eligibilityTests gitTests inactivityTests ownershipTests presentationTests retirementJournalTests; };
  } ''
    test -f ${integration}
    test -f ${adoption}
    test -f ${argumentTests}
    test -f ${batchReceiptTests}
    test -f ${eligibilityTests}
    test -f ${gitTests}
    test -f ${inactivityTests}
    test -f ${ownershipTests}
    test -f ${presentationTests}
    test -f ${retirementJournalTests}
    touch "$out"
  '';
in
assert builtins.all (item: item.assertion) cfg.assertions;
assert !(builtins.pathExists ../.agent-session.toml || builtins.pathExists ../scripts/agent-session);
combine (pkgs.runCommand "agent-session-integration-tests"
{
  nativeBuildInputs = cfg.packages ++ [ pkgs.bun pkgs.nodejs_24 pkgs.git pkgs.bash pkgs.zsh pkgs.fish pkgs.nix pkgs.python3 pkgs.lsof ];
  inherit (cfg.env) AGENT_SESSION_CONFIG AGENT_SESSION_COMPLETION_ROOT AGENT_SESSION_SHELL_ROOT;
  # Test the deployed JavaScript even when fixtures supply their own config.
  AGENT_SESSION_TEST_CLI = (builtins.head cfg.packages).cli;
  GENERATED_HOOK_TEST_TARGET = hookConfig;
  NO_HOOKS_CONFIG = evaluated.config.env.AGENT_SESSION_CONFIG;
  PEER_CONFIG = (evaluated.extendModules {
    modules = [{
      agentSession = {
        harness = "pi";
        peer = { enable = true; defaultGroup = "agent-tooling"; };
        pullRequests.babysitting = "offer";
      };
    }];
  }).config.env.AGENT_SESSION_CONFIG;
  DISABLED_HOOKS_CONFIG = (withHooks.extendModules {
    modules = [{ git-hooks.enable = false; }];
  }).config.env.AGENT_SESSION_CONFIG;
  RETAIN_DEFAULTS_CONFIG = (withHooks.extendModules {
    modules = [{ agentSession = { disposablePaths = [ ]; recognizeGeneratedHookConfig = false; }; }];
  }).config.env.AGENT_SESSION_CONFIG;
  ARTIFACT_POLICY_CONFIG = (withHooks.extendModules {
    modules = [{ agentSession.disposablePaths = [ ".cache" ]; }];
  }).config.env.AGENT_SESSION_CONFIG;
}
  ''
    export HOME=$(mktemp -d)
    export XDG_CONFIG_HOME="$HOME/.config"
    export GIT_CONFIG_NOSYSTEM=1
    mkdir -p modules/flake/agent-session tests
    cp ${moduleSource}/* modules/flake/agent-session/
    cp ${./agent-session.test.ts} tests/agent-session.test.ts
    cp ${./agent-session-repository.ts} tests/agent-session-repository.ts
    cp ${./agent-session-finish-output.ts} tests/agent-session-finish-output.ts
    cp ${./agent-session-runner.mjs} tests/agent-session-runner.mjs
    cp ${./agent-session-runner.test.mjs} tests/agent-session-runner.test.mjs
    mkdir -p marketplace/plugins/devenv-workflow/pi
    cp ${../marketplace/plugins/devenv-workflow/pi/session-activity.ts} marketplace/plugins/devenv-workflow/pi/session-activity.ts
    node --input-type=module - <<'JS'
    import { readFileSync } from "node:fs";
    const { harness, peer, pullRequests } = JSON.parse(readFileSync(process.env.PEER_CONFIG, "utf8"));
    if (pullRequests.babysitting !== "offer" || JSON.parse(readFileSync(process.env.NO_HOOKS_CONFIG, "utf8")).pullRequests.babysitting !== null)
      throw new Error("PR babysitting defaults module wiring failed");
    if (harness !== "pi" || peer.enable !== true || peer.defaultGroup !== "agent-tooling")
      throw new Error("Peer defaults module wiring failed");
    for (const [variable, expected, hook] of [
      ["AGENT_SESSION_CONFIG", [".devenv"], true],
      ["ARTIFACT_POLICY_CONFIG", [".cache"], true],
      ["RETAIN_DEFAULTS_CONFIG", [], false],
      ["NO_HOOKS_CONFIG", [".devenv"], false],
      ["DISABLED_HOOKS_CONFIG", [".devenv"], false]
    ]) {
      const config = JSON.parse(readFileSync(process.env[variable], "utf8"));
      const expectedLinks = hook ? { ".pre-commit-config.yaml": process.env.GENERATED_HOOK_TEST_TARGET } : {};
      if (JSON.stringify(config.disposable_paths) !== JSON.stringify(expected) ||
          JSON.stringify(config.generated_links) !== JSON.stringify(expectedLinks)) throw new Error("Artifact defaults module wiring failed: " + variable);
    }
    JS
    # Parallelize independent suites, not the safety checks within each test.
    # The runner preserves the per-test timeout and respects NIX_BUILD_CORES.
    node --test tests/agent-session-runner.test.mjs
    node tests/agent-session-runner.mjs
    touch "$out"
  '')
