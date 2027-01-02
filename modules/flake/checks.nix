{ inputs, ... }:
{
  perSystem = { pkgs, lib, ... }: {
    checks = lib.genAttrs [
      "activation-receipt"
      "agent-session"
      "aws-session-once"
      "file-associations"
      "gpg-module"
      "hammerspoon"
      "marketplace"
      "mele-exit-node"
      "module-api"
      "opencode-context7"
      "opencode-model-config-modes"
      "pi-module"
      "pi-relative-paths"
      "public-profiles"
      "shell-module"
      "tmux-recovery"
      "user-trust"
      "workon-herdr"
      "yknotify-context"
      "zsh-direnv-completion"
    ]
      (name: lib.callPackageWith {
        inherit pkgs lib inputs;
      } (../../tests + "/${name}.nix") { });
  };
}
