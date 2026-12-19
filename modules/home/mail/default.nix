{ pkgs, config, lib, ... }:
with lib;

let
  cfg = config.hub.mail;
  cacheDir = "${config.xdg.cacheHome or (config.home.homeDirectory + "/.cache")}/mail-sync";
  stampFile = "${cacheDir}/last";
  alertStampFile = "${cacheDir}/last-alert";
  statusFile = "${cacheDir}/status.json";
  passCacheDir = "${cacheDir}/pass";
  passCacheTtl = 14400; # 4 hours
  isDarwin = pkgs.stdenv.isDarwin;

  cacheArtefacts = import ./cache.nix {
    inherit pkgs lib passCacheDir passCacheTtl;
  };
  inherit (cacheArtefacts) passCacheScript;
  keychainArtefacts = import ./keychain.nix {
    inherit pkgs lib;
    entries = cfg.keychainPassEntries;
    account = config.home.username;
    stateFile = "${config.xdg.stateHome or (config.home.homeDirectory + "/.local/state")}/pass-keychain/mail.json";
  };
  credentialCommand =
    if isDarwin
    then "${keychainArtefacts.reader}/bin/mail-keychain-pass"
    else "${passCacheScript}/bin/mail-pass";
  gmailOAuthHelper = cacheArtefacts.gmailOAuthHelper credentialCommand;

  accountsArtefacts = import ./accounts.nix {
    inherit pkgs lib credentialCommand gmailOAuthHelper;
  };
  inherit (accountsArtefacts) mailAccounts;

  maildir = "${config.home.homeDirectory}/Mail";

  auditSources = pkgs.linkFarm "work-mail-audit-sources" [
    { name = "audit.py"; path = ./audit.py; }
    { name = "recover.py"; path = ./recover.py; }
    { name = "reconcile.py"; path = ./reconcile.py; }
  ];
  workAudit = pkgs.writeShellApplication {
    name = "work-mail-audit";
    runtimeInputs = [ pkgs.mu ];
    text = ''
      unset MUHOME
      exec ${pkgs.python3}/bin/python3 -IB ${auditSources}/audit.py "$@"
    '';
  };

  workBackup = pkgs.writeShellApplication {
    name = "work-mail-backup";
    runtimeInputs = with pkgs; [ coreutils flock jq restic rclone ];
    text = ''
      source_dir=${lib.escapeShellArg "${maildir}/work"}
      sync_lock=${lib.escapeShellArg "${config.xdg.runtimeDir or (config.home.homeDirectory + "/.cache")}/mail-sync.lock"}
      state_dir=${lib.escapeShellArg "${config.xdg.stateHome}/work-mail-backup"}
      reader=${lib.escapeShellArg credentialCommand}
      notifier=/usr/bin/osascript
      ${builtins.readFile ./backup.sh}
      # Verify outside both mailbox sync locks, even on a not-yet-due wake.
      exec ${pkgs.python3}/bin/python3 -IB ${./verify_backup.py} "$source_dir" "$state_dir" "$notifier"
    '';
  };

  syncArtefacts = import ./sync.nix {
    inherit pkgs lib config maildir;
    accountGroups = lib.unique (lib.concatMap
      (account: builtins.attrNames account.mbsync.groups)
      (builtins.attrValues mailAccounts));
    stampFile = cfg.stampFile;
    statusFile = cfg.statusFile;
  };
  inherit (syncArtefacts) mailSyncScript mailSyncAutocorrectScript;
  mailTrayScript = syncArtefacts.mailTrayScript or null;
  trayLauncher =
    if pkgs.stdenv.isLinux then
      pkgs.writeShellScript "mail-sync-tray-launch" ''
        set -euo pipefail
        RUNTIME_DIR="''${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
        export XDG_RUNTIME_DIR="$RUNTIME_DIR"
        export DBUS_SESSION_BUS_ADDRESS="''${DBUS_SESSION_BUS_ADDRESS:-unix:path=$RUNTIME_DIR/bus}"
        if [ -z "''${WAYLAND_DISPLAY-}" ] && [ -S "$RUNTIME_DIR/wayland-0" ]; then
          export WAYLAND_DISPLAY="wayland-0"
        fi
        if [ -z "''${DISPLAY-}" ] && [ -S /tmp/.X11-unix/X0 ]; then
          export DISPLAY=":0"
        fi
        exec ${mailTrayScript}/bin/mail-tray
      '' else null;
in
{
  imports = [ ./imapnotify.nix ];

  options.hub.mail = {
    workBackup = mkEnableOption "daily encrypted Work Maildir snapshots on macOS";
    workHistory = mkEnableOption "work All Mail with separate incremental pulls after initial import";
    enable = mkOption {
      description = "Enable mails";
      type = types.bool;
      default = false;
    };
    interval = mkOption {
      description = "How often to sync mail and re-index (systemd timer syntax).";
      type = types.str;
      default = "10m";
      example = "5m";
    };
    cacheDir = mkOption {
      description = "Directory used by mail-sync for cache files and health stamps.";
      type = types.str;
      default = cacheDir;
      readOnly = true;
    };
    stampFile = mkOption {
      description = "File storing the epoch of the last successful mail sync run.";
      type = types.str;
      default = stampFile;
      readOnly = true;
    };
    alertStampFile = mkOption {
      description = "File storing when the last mail-sync health alert was shown.";
      type = types.str;
      default = alertStampFile;
      readOnly = true;
    };
    statusFile = mkOption {
      description = "File storing last mail-sync attempt, success, and status.";
      type = types.str;
      default = statusFile;
      readOnly = true;
    };
    keychainPassEntries = mkOption {
      description = ''
        Exact password-store keys promoted to identically named macOS Login
        Keychain services during Home Manager activation. Promotion decrypts
        only on the initial verified run, changed ciphertext, or missing items.
        Password Store remains authoritative; Linux reads it directly.
      '';
      type = types.listOf types.str;
      default = [ ];
    };
  };

  config = mkIf cfg.enable {
    assertions = [
      {
        assertion = !cfg.workBackup || (isDarwin && cfg.workHistory && builtins.elem "veriff/mail-backup/restic" cfg.keychainPassEntries);
        message = "Work backups require Darwin, workHistory and the restic Keychain entry.";
      }
      {
        assertion = !isDarwin || cfg.keychainPassEntries != [ ];
        message = "hub.mail.keychainPassEntries must declare mail credentials on macOS.";
      }
      {
        assertion = lib.length cfg.keychainPassEntries == lib.length (lib.unique cfg.keychainPassEntries);
        message = "hub.mail.keychainPassEntries must not contain duplicates.";
      }
    ];

    home.activation.mailPassKeychain = lib.mkIf isDarwin (
      lib.hm.dag.entryAfter [ "writeBoundary" ] ''
        $DRY_RUN_CMD ${keychainArtefacts.sync}/bin/mail-keychain-pass-sync
        $DRY_RUN_CMD ${pkgs.coreutils}/bin/rm -rf ${lib.escapeShellArg passCacheDir}
      ''
    );

    home.packages = with pkgs;
      [ mu gmailOAuthHelper ]
      ++ lib.optionals cfg.workBackup [ workAudit ]
      ++ lib.optionals pkgs.stdenv.isLinux [ mailTrayScript ];

    programs = {
      mu.enable = false;
      msmtp.enable = true;
      gpg.enable = true;
      mbsync = {
        enable = true;
        package = pkgs.isync;
        extraConfig = ''
          SyncState "*"

        '';
      };
    };

    accounts.email = {
      maildirBasePath = maildir;
      accounts = mkMerge [
        mailAccounts
        # Keep the initial import outside both the scheduled account groups
        # and the ordinary `mbsync work` path used by mail clients.
        (mkIf cfg.workHistory {
          work.mbsync.groups.work-history.channels.all = {
            farPattern = "[Gmail]/All Mail";
            nearPattern = "history";
            extraConfig = {
              Sync = "PullNew";
              Create = "Near";
              Remove = "None";
              Expunge = "None";
              CopyArrivalDate = "yes";
            };
          };
        })
      ];
    };

    systemd.user.services.mail-sync = lib.mkIf pkgs.stdenv.isLinux {
      Unit = {
        Description = "Fetch mail (mbsync) and index (mu)";
        After = [ "network-online.target" ];
        Wants = [ "network-online.target" ];
        X-RestartIfChanged = false;
      };
      Service = {
        Type = "oneshot";
        Environment = [
          "VERBOSE=0"
          "MAIL_PASS_SUPPRESS_NOTIFY=1"
          "MAIL_SYNC_AUTOCORRECT=1"
        ];
        ExecStart = "${mailSyncScript}/bin/mail-sync-run";
      };
      Install = { WantedBy = [ ]; };
    };

    systemd.user.timers.mail-sync = lib.mkIf pkgs.stdenv.isLinux {
      Unit = { Description = "Periodic mail sync"; };
      Timer = {
        OnBootSec = "1m";
        OnUnitActiveSec = cfg.interval;
        Persistent = true;
        Unit = "mail-sync.service";
      };
      Install = { WantedBy = [ "timers.target" ]; };
    };

    systemd.user.services.mail-sync-health = lib.mkIf pkgs.stdenv.isLinux {
      Unit = { Description = "Mail sync health check"; };
      Service = {
        Type = "oneshot";
        ExecStart = toString (pkgs.writeShellScript "mail-sync-health" ''
          set -eu
          stamp=${lib.escapeShellArg cfg.stampFile}
          alert_stamp=${lib.escapeShellArg cfg.alertStampFile}
          stamp_dir="$(dirname "$stamp")"
          alert_dir="$(dirname "$alert_stamp")"
          mkdir -p "$stamp_dir"
          mkdir -p "$alert_dir"
          now=$(date +%s)
          parse() { s="$1"; case "$s" in *m) echo $(( ''${s%m} * 60 ));; *h) echo $(( ''${s%h} * 3600 ));; *s) echo ''${s%s};; *) echo "$s";; esac; }
          interval_sec=$(parse "${cfg.interval}") || interval_sec=600
          threshold=$(( interval_sec * 3 ))
          critical_threshold=14400
          alert_interval=$(( interval_sec * 3 / 2 ))
          [ "$alert_interval" -lt 900 ] && alert_interval=900
          last=0
          [ -f "$stamp" ] && last=$(cat "$stamp" 2>/dev/null || echo 0)
          age=$(( now - last ))
          last_alert=0
          [ -f "$alert_stamp" ] && last_alert=$(cat "$alert_stamp" 2>/dev/null || echo 0)
          notify=0
          urgency="normal"
          if [ "$last" -eq 0 ] || [ "$age" -gt "$threshold" ]; then
            if [ $(( now - last_alert )) -ge "$alert_interval" ]; then
              notify=1
              if [ "$age" -gt "$critical_threshold" ]; then
                urgency="critical"
              fi
            fi
            if systemctl --user is-active --quiet mail-sync.service; then
              notify=0
            fi
            if [ "$notify" -eq 1 ]; then
              if command -v notify-send >/dev/null 2>&1; then
                if [ "$urgency" = "critical" ]; then
                  notify-send --urgency=critical --expire-time=0 "📭 Mail sync stalled" "Last run: $([ "$last" -eq 0 ] && echo unknown || date -d @"$last")" -i dialog-warning || true
                else
                  notify-send "📭 Mail sync stale" "Last run: $([ "$last" -eq 0 ] && echo unknown || date -d @"$last")" -i mail-unread || true
                fi
              fi
              printf '%s\n' "$now" >"$alert_stamp.tmp" && mv "$alert_stamp.tmp" "$alert_stamp"
            fi
            systemctl --user start mail-sync.service >/dev/null 2>&1 || true
          fi
        '');
      };
      Install = { WantedBy = [ ]; };
    };

    systemd.user.timers.mail-sync-health = lib.mkIf pkgs.stdenv.isLinux {
      Unit = { Description = "Periodic mail sync health check"; };
      Timer = {
        OnBootSec = "5m";
        OnUnitActiveSec = cfg.interval;
        Persistent = true;
        Unit = "mail-sync-health.service";
      };
      Install = { WantedBy = [ "timers.target" ]; };
    };

    systemd.user.services.mail-sync-tray = lib.mkIf pkgs.stdenv.isLinux {
      Unit = {
        Description = "Mail sync tray status";
        After = [ "graphical-session.target" ];
        PartOf = [ "graphical-session.target" ];
      };
      Service = {
        Type = "simple";
        ExecStart = "${trayLauncher}";
        Environment = [
          "MAIL_SYNC_STATUS_FILE=${cfg.statusFile}"
          "MAIL_SYNC_STAMP_FILE=${cfg.stampFile}"
          "MAIL_SYNC_MAILDIR=${maildir}"
          "MAIL_SYNC_INTERVAL=${cfg.interval}"
          "PYSTRAY_BACKEND=appindicator"
          "GI_TYPELIB_PATH=${mailTrayScript.giTypelibPath}"
          "MAIL_TRAY_GI_TYPELIB_PATH=${mailTrayScript.giTypelibPath}"
          "LD_LIBRARY_PATH=${mailTrayScript.giLibraryPath}:$LD_LIBRARY_PATH"
          "PATH=${pkgs.mu}/bin:$PATH"
        ];
      };
      Install = { WantedBy = [ "graphical-session.target" ]; };
    };

    # Darwin launchd agents: periodic sync + health monitor
    launchd.agents = lib.mkIf pkgs.stdenv.isDarwin (
      let
        intervalSec =
          let m = builtins.match "([0-9]+)([smh]?)" cfg.interval;
          in if m == null then 600 else
          let
            n = builtins.fromJSON (builtins.elemAt m 0);
            u = builtins.elemAt m 1;
            mul = if u == "h" then 3600 else if u == "m" then 60 else 1;
          in
          n * mul;
        healthScript = pkgs.writeShellScript "mail-sync-health-darwin" ''
          set -euo pipefail
          stamp=${lib.escapeShellArg cfg.stampFile}
          alert_stamp=${lib.escapeShellArg cfg.alertStampFile}
          mkdir -p "$(dirname "$stamp")" "$(dirname "$alert_stamp")"
          now=$(date +%s)
          interval_sec=${toString intervalSec}
          threshold=$(( interval_sec * 3 ))
          critical_threshold=14400
          alert_interval=$(( interval_sec * 3 / 2 ))
          [ "$alert_interval" -lt 900 ] && alert_interval=900
          last=0
          [ -f "$stamp" ] && last=$(cat "$stamp" 2>/dev/null || echo 0)
          age=$(( now - last ))
          last_alert=0
          [ -f "$alert_stamp" ] && last_alert=$(cat "$alert_stamp" 2>/dev/null || echo 0)
          date_str() { s="$1"; if [ "$s" -eq 0 ]; then echo unknown; else (date -d @"$s" 2>/dev/null || date -r "$s" 2>/dev/null || echo "$s"); fi; }
          notify=0; urgency=normal
          if [ "$last" -eq 0 ] || [ "$age" -gt "$threshold" ]; then
            if [ $(( now - last_alert )) -ge "$alert_interval" ]; then
              notify=1; [ "$age" -gt "$critical_threshold" ] && urgency=critical || true
            fi
            ("${mailSyncScript}/bin/mail-sync-run" || true) &
            if [ "$notify" -eq 1 ]; then
              msg="Last run: $(date_str "$last")"
              if command -v hub-notify >/dev/null 2>&1; then
                hub-notify "📭 Mail sync stale" "$msg" || true
              fi
              printf '%s\n' "$now" >"$alert_stamp.tmp" && mv "$alert_stamp.tmp" "$alert_stamp"
            fi
          fi
        '';
      in
      {
        "mail-sync" = {
          enable = true;
          config = {
            Label = "org.nixos.mail-sync";
            ProgramArguments = [ "${mailSyncScript}/bin/mail-sync-run" ];
            EnvironmentVariables = {
              VERBOSE = "0";
              MAIL_PASS_SUPPRESS_NOTIFY = "1";
              MAIL_SYNC_AUTOCORRECT = "1";
            };
            RunAtLoad = true;
            StartInterval = intervalSec;
            StandardOutPath = "${config.home.homeDirectory}/Library/Logs/mail-sync.log";
            StandardErrorPath = "${config.home.homeDirectory}/Library/Logs/mail-sync.log";
          };
        };
        "work-mail-audit" = mkIf cfg.workBackup {
          enable = true;
          config = {
            Label = "org.nixos.work-mail-audit";
            ProgramArguments = [ "${workAudit}/bin/work-mail-audit" "--scheduled" ];
            RunAtLoad = true;
            StartInterval = 3700;
            StandardErrorPath = "${config.home.homeDirectory}/Library/Logs/work-mail-audit.log";
          };
        };
        "work-mail-backup" = mkIf cfg.workBackup {
          enable = true;
          config = {
            Label = "org.nixos.work-mail-backup";
            ProgramArguments = [ "${workBackup}/bin/work-mail-backup" ];
            RunAtLoad = true;
            # Offset retries from both periodic syncs to avoid lock starvation.
            StartInterval = 3700;
            StandardOutPath = "${config.home.homeDirectory}/Library/Logs/work-mail-backup.log";
            StandardErrorPath = "${config.home.homeDirectory}/Library/Logs/work-mail-backup.log";
          };
        };
        "mail-sync-history" = mkIf cfg.workHistory {
          enable = true;
          config = {
            Label = "org.nixos.mail-sync-history";
            ProgramArguments = [ "${mailSyncScript}/bin/mail-sync-run" "--work-history" ];
            RunAtLoad = true;
            StartInterval = intervalSec;
            StandardOutPath = "${config.home.homeDirectory}/Library/Logs/mail-sync-history.log";
            StandardErrorPath = "${config.home.homeDirectory}/Library/Logs/mail-sync-history.log";
          };
        };
        "mail-sync-health" = {
          enable = true;
          config = {
            Label = "org.nixos.mail-sync-health";
            ProgramArguments = [ "${healthScript}" ];
            RunAtLoad = true;
            StartInterval = intervalSec;
            StandardOutPath = "${config.home.homeDirectory}/Library/Logs/mail-sync-health.log";
            StandardErrorPath = "${config.home.homeDirectory}/Library/Logs/mail-sync-health.log";
          };
        };
      }
    );

    home.shellAliases = {
      mail-sync = "MAIL_SYNC_WAIT=1 ${mailSyncScript}/bin/mail-sync-run";
      mail-sync-verbose = "MAIL_SYNC_WAIT=1 ${mailSyncScript}/bin/mail-sync-run --verbose";
      mail-sync-autocorrect = "${mailSyncAutocorrectScript}/bin/mail-sync-autocorrect";
    };
  };
}
