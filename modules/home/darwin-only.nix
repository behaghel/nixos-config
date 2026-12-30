{ config, lib, pkgs, ... }:
let
  guiPath = lib.concatStringsSep ":" (config.home.sessionPath ++ [
    "/usr/bin"
    "/bin"
    "/usr/sbin"
    "/sbin"
  ]);
in
{
  imports = [
    ./darwin/apps.nix
    ./darwin/aws-session-once
    ./darwin/bepo.nix
    ./darwin/fonts.nix
    ./ghostty
    ./darwin/syncthing.nix
    ./darwin/yknotify
    ./hammerspoon
  ];

  config = lib.mkIf pkgs.stdenv.isDarwin {
    services.local-modules.nix-darwin.keyboard.bepo.enable = lib.mkDefault true;

    # Home Manager's linkApps exposes store symlinks, which Spotlight does not
    # index. copyApps keeps the same app names/paths but installs real bundles.
    targets.darwin.linkApps.enable = false;
    targets.darwin.copyApps.enable = true;

    # On the first switch, linkGeneration must remove the old
    # ~/Applications/Home Manager Apps symlink before the copyApps permission
    # check or rsync sees a read-only Nix store directory instead of ~/Applications.
    home.activation.prepareCopiedApps = lib.hm.dag.entryBetween
      [ "checkAppManagementPermission" "copyApps" ] [ "linkGeneration" ] ":";

    # Verify Home Manager's own launch agents after setupLaunchAgents. Other
    # software owns the rest of ~/Library/LaunchAgents: an agent it has paused or
    # disabled must neither be restarted here nor fail the activation.
    home.activation.verifyLaunchAgents = lib.hm.dag.entryAfter [ "setupLaunchAgents" ] ''
      set -euo pipefail

      AGENTS_DIR="$HOME/Library/LaunchAgents"
      uid="$(/usr/bin/id -u)"
      failed=0

      get_label() {
        local plist="$1"
        if command -v /usr/libexec/PlistBuddy >/dev/null 2>&1; then
          /usr/libexec/PlistBuddy -c 'Print :Label' "$plist" 2>/dev/null && return 0
        fi
        if command -v /usr/bin/plutil >/dev/null 2>&1; then
          /usr/bin/plutil -extract Label raw -o - "$plist" 2>/dev/null && return 0
        fi
        if command -v /usr/bin/defaults >/dev/null 2>&1; then
          local base="''${plist%.plist}"
          /usr/bin/defaults read "$base" Label 2>/dev/null && return 0
        fi
        basename "$plist" .plist
      }

      echo "Verifying Home Manager launch agents in $AGENTS_DIR" >&2

      shopt -s nullglob
      for managed in "$newGenPath/LaunchAgents"/*.plist; do
        plist="$AGENTS_DIR/$(basename "$managed")"
        label="$(get_label "$plist")" || label="$(basename "$plist" .plist)"
        if ! /bin/launchctl print "gui/$uid/$label" >/dev/null 2>&1; then
          echo "LaunchAgent '$label' not loaded; attempting bootstrap..." >&2
          if ! /bin/launchctl bootstrap "gui/$uid" "$plist" 2>&1; then
            echo "ERROR: Failed to bootstrap LaunchAgent '$label' from $plist" >&2
            failed=1
          else
            echo "Bootstrapped '$label' successfully." >&2
          fi
        fi
      done

      if [ "$failed" -ne 0 ]; then
        echo "One or more LaunchAgents failed to load. See activation log for details." >&2
        exit 1
      fi
    '';

    # Ensure launchd propagates SSH environment to GUI/daemon apps (Emacs, etc.).
    # This lets Emacs access the GPG agent SSH socket for GitHub over SSH
    # and avoids noisy X11 askpass fallbacks.
    home.activation.exportSshEnv = lib.hm.dag.entryAfter [ "setupLaunchAgents" ] ''
      set -euo pipefail
      sock="$HOME/.gnupg/S.gpg-agent.ssh"
      /bin/launchctl setenv SSH_AUTH_SOCK "$sock"
      /bin/launchctl setenv SSH_ASKPASS /usr/bin/true
      /bin/launchctl setenv GIT_ASKPASS /usr/bin/true
      /bin/launchctl setenv SSH_ASKPASS_REQUIRE never
      # Provide a predictable PATH and UTF-8 locale to GUI apps (Emacs, etc.).
      # Keep this explicit so GUI Emacs does not need to invoke an interactive
      # shell via exec-path-from-shell just to discover Nix/Home Manager tools.
      PATH_VAL="${guiPath}"
      /bin/launchctl setenv PATH "$PATH_VAL"
      /bin/launchctl setenv LANG en_US.UTF-8
      /bin/launchctl setenv LC_ALL en_US.UTF-8
      # Also ensure the GUI (Aqua) domain has the env set, so GUI apps see it.
      uid="$(/usr/bin/id -u)"
      /bin/launchctl asuser "$uid" /bin/launchctl setenv SSH_AUTH_SOCK "$sock" || true
      /bin/launchctl asuser "$uid" /bin/launchctl setenv SSH_ASKPASS /usr/bin/true || true
      /bin/launchctl asuser "$uid" /bin/launchctl setenv GIT_ASKPASS /usr/bin/true || true
      /bin/launchctl asuser "$uid" /bin/launchctl setenv SSH_ASKPASS_REQUIRE never || true
      /bin/launchctl asuser "$uid" /bin/launchctl setenv PATH "$PATH_VAL" || true
      /bin/launchctl asuser "$uid" /bin/launchctl setenv LANG en_US.UTF-8 || true
      /bin/launchctl asuser "$uid" /bin/launchctl setenv LC_ALL en_US.UTF-8 || true
    '';

    # (no one-off cleanup tasks here; user prefers manual/explicit cleanup)
  };
}
