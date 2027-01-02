
{ pkgs, ... }:

let
  firefoxPackage =
    if pkgs.stdenv.isDarwin then pkgs.firefox-bin else pkgs.firefox;
in
{
  programs.firefox = {
    enable = true;
    package = firefoxPackage;
    profiles =
      let settings = {
            "app.update.auto" = true;
            # no top tabs => tabcenter on the side
            "browser.tabs.inTitlebar" = 0;
            # reopen windows and tabs on startup
            "browser.startup.page" = 3;
          };
      in {
        home = {
          id = 0;
          inherit settings;
        };
        work2 = {
          id = 1;
          settings = settings // {
            "extensions.activeThemeID" = "cheers-bold-colorway@mozilla.org";
          };
        };
      };
  };
}
