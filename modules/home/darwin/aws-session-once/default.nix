{ lib, pkgs, ... }:

{
  # Used from ~/.aws/config, in front of a credential_process command:
  # see docs/aws-one-touch.md.
  home.packages = lib.mkIf pkgs.stdenv.isDarwin [
    (pkgs.writeShellScriptBin "aws-session-once" ''
      exec ${pkgs.python3}/bin/python3 -B ${./aws-session-once.py} "$@"
    '')
  ];
}
