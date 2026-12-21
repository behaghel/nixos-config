{ lib, pkgs, ... }:

{
  # Standalone Home Manager activation does not inherit nix-darwin settings.
  hub.yknotify.diagnostics.enable = true;
  hub.pi.prWake.enable = pkgs.stdenv.isDarwin;
  home.sessionVariables.AGENT_SESSION_PI_PEERS = lib.mkIf pkgs.stdenv.isDarwin "1";
  hub.herdr = lib.mkIf pkgs.stdenv.isDarwin {
    enable = true;
    bepo.enable = true;
    settings = {
      onboarding = false;
      theme = { name = "nord"; auto_switch = false; };
      ui.status_indicators = "symbols";
      ui.toast.delivery = "system";
    };
  };

  home.packages = with pkgs; [
    ffmpeg
  ];
}
