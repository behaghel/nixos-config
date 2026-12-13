{ pkgs, lib, inputs }:

let
  mkConfig = settings: (inputs.home-manager.lib.homeManagerConfiguration {
    inherit pkgs;
    modules = [
      ../modules/home/tmux/default.nix
      {
        home.username = "tester";
        home.homeDirectory = "/tmp/tester";
        home.stateVersion = "24.11";
        hub.herdr = settings;
      }
    ];
  }).config;
  disabled = mkConfig { };
  installed = mkConfig { enable = true; };
  preferred = mkConfig { enable = true; workon.enable = true; bepo.enable = true; };
  workon = cfg: cfg.home.file.".local/bin/workon".source;
in
assert !(lib.elem installed.hub.herdr.package disabled.home.packages);
assert lib.elem installed.hub.herdr.package installed.home.packages;
pkgs.runCommand "workon-herdr-test"
{
  nativeBuildInputs = [ pkgs.bash pkgs.coreutils pkgs.gnugrep pkgs.jq installed.hub.herdr.package ];
  preferredWorkon = workon preferred;
  installedWorkon = workon installed;
  disabledWorkon = workon disabled;
  assistantWrapper = preferred.home.file.".local/bin/workon-assistant".source;
  bepoConfig = preferred.xdg.configFile."herdr/config.toml".source;
  SHELL = "${pkgs.bash}/bin/bash";
} ''
  # Do not use any existing Herdr or tmux session, even outside a Nix sandbox.
  unset HERDR HERDR_PANE_ID HERDR_SESSION HERDR_SOCKET_PATH TMUX TMUX_PANE WORKON_BACKEND ASSIST_CMD
  export HOME=$(mktemp -d /tmp/workon-herdr.XXXXXX)
  export XDG_CONFIG_HOME="$HOME/config" XDG_DATA_HOME="$HOME/data" XDG_STATE_HOME="$HOME/state"
  export XDG_RUNTIME_DIR="$HOME/run" HERDR_CONFIG_PATH="$HOME/config.toml"
  trap 'herdr server stop >/dev/null 2>&1 || true; rm -rf "$HOME"' EXIT
  mkdir -p "$XDG_RUNTIME_DIR" "$HOME/project space" "$HOME/.local/bin"
  ln -s "$assistantWrapper" "$HOME/.local/bin/workon-assistant"
  printf '#!%s\nprintf "%%s\\n" "$1" >> "$HOME/notified"\n' "$SHELL" > "$HOME/.local/bin/agent-notify"
  chmod +x "$HOME/.local/bin/agent-notify"
  mkdir "$HOME/bin"
  export PATH="$HOME/bin:$PATH"
  printf '#!%s\ntouch "$HOME/tmux-called"\nexit 42\n' "$SHELL" > "$HOME/bin/tmux"
  chmod +x "$HOME/bin/tmux"
  install -m 600 "$bepoConfig" "$HERDR_CONFIG_PATH"
  herdr config check
  printf '\n[terminal]\nshell_mode = "non_login"\n' >> "$HERDR_CONFIG_PATH"

  # Installation alone keeps tmux as the default. Disabled Herdr fails explicitly.
  "$installedWorkon" "$HOME" || test "$?" -eq 42
  test -f "$HOME/tmux-called"
  rm "$HOME/tmux-called"
  if WORKON_BACKEND=herdr "$disabledWorkon" "$HOME" 2> error; then exit 1; fi
  grep -F 'workon: Herdr is not enabled' error

  project=$(cd "$HOME/project space" && pwd -P)
  printf '%s\n' 'printf "%s\n" "$PWD" > "first result"' > "$project/.workon-assistant"
  "$preferredWorkon" "$project" example first </dev/null
  WORKON_BACKEND=herdr WORKON_NOTIFY_ON_EXIT=0 "$installedWorkon" \
    -a 'printf "%s\n" "$PWD" > "second result"' "$project" example second </dev/null
  for _ in {1..50}; do
    if [ -s "$project/first result" ] && [ -s "$project/second result" ] && [ -s "$HOME/notified" ]; then break; fi
    sleep 0.1
  done
  if ! grep -Fx "$project" "$project/first result" || ! grep -Fx "$project" "$project/second result"; then
    herdr pane list
    for pane in $(herdr pane list | jq -r '.result.panes[].pane_id'); do
      herdr pane read "$pane"
    done
    exit 1
  fi
  test ! -e "$HOME/tmux-called"
  test "$(< "$HOME/notified")" = '✅ Agent finished'
  herdr workspace list | jq -e '
    .result.workspaces | length == 1 and .[0].tab_count == 2 and .[0].pane_count == 4'
  herdr tab list | jq -e '[.result.tabs[].label] == ["first", "second"]'
  WORKON_BACKEND=tmux "$preferredWorkon" "$HOME" || test "$?" -eq 42
  test -f "$HOME/tmux-called"
  touch "$out"
''
