{ nixIndexModule ? null }:
{
  home.stateVersion = "24.11";
  imports = [
    ../home/me.nix
    ../home/shell
    ../home/notify
    ../home/pass-launchers.nix
    ../home/zsh
    ../home/direnv
    ../home/gpg.nix
    ../home/starship.nix
    ../home/git
    ../home/ghostty
    ../home/file-associations
    ../home/ssh
    ../home/nix.nix
    # Keep the database at the same import depth as a child of nix.nix.
    # Home Manager package order affects the generated environment.
    { imports = if nixIndexModule == null then [ ] else [ nixIndexModule ]; }
    ../home/pi
    ../home/tmux
    ../home/darwin-only.nix
    ../home/mail
  ];
}
