{ pkgs }:
pkgs.buildNpmPackage {
  pname = "pi-relative-paths-tests";
  version = "1.0.0";
  src = ../modules/home/pi/relative-paths;
  npmDeps = pkgs.importNpmLock { npmRoot = ../modules/home/pi/relative-paths; };
  npmConfigHook = pkgs.importNpmLock.npmConfigHook;
  nativeBuildInputs = [ pkgs.git ];
  dontNpmBuild = true;
  installPhase = ''
    export HOME="$TMPDIR/home"
    mkdir -p "$HOME"
    node --test test.ts
    touch "$out"
  '';
}
