{ pkgs }:

let
  inherit (pkgs) stdenvNoCC;
  version = "0.9.5";
  releases = {
    aarch64-darwin = { asset = "herdr-macos-aarch64"; hash = "sha256-+3fCIyoFqANUITgsiUOS9BdOTjihjkivPdApAVfDp+I="; };
    x86_64-darwin = { asset = "herdr-macos-x86_64"; hash = "sha256-X7CpCOx/Z0Xj4kVziwa/rVbEY5HDkas8CVX76tAfE2k="; };
    aarch64-linux = { asset = "herdr-linux-aarch64"; hash = "sha256-F9dTby2lCFlSNoDvJ53/ysjkojX05G/o2mwuxEFBiXw="; };
    x86_64-linux = { asset = "herdr-linux-x86_64"; hash = "sha256-FNnovItKngEY13wyJm921GHwm0A0LrI3UpYL2J9Zkp0="; };
  };
  inherit (releases.${stdenvNoCC.hostPlatform.system}) asset hash;
in
stdenvNoCC.mkDerivation {
  pname = "herdr";
  inherit version;
  src = pkgs.fetchurl {
    url = "https://github.com/herdrdev/herdr/releases/download/v${version}/${asset}";
    inherit hash;
  };
  dontUnpack = true;
  # Upstream Linux builds are static; leave the macOS signature intact as well.
  dontFixup = true;
  installPhase = ''
    runHook preInstall
    install -Dm755 "$src" "$out/bin/herdr"
    runHook postInstall
  '';
  meta = {
    description = "Terminal workspace manager for coding agents";
    homepage = "https://herdr.dev/tui/";
    mainProgram = "herdr";
    platforms = builtins.attrNames releases;
  };
}
