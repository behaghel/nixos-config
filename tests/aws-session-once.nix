{ pkgs }:
pkgs.runCommand "aws-session-once-tests"
{
  nativeBuildInputs = [ pkgs.python3 ];
  AWS_SESSION_ONCE_HELPER = ../modules/home/darwin/aws-session-once/aws-session-once.py;
  PYTHONDONTWRITEBYTECODE = "1";
} ''
  python3 ${./test-aws-session-once.py}
  touch "$out"
''
