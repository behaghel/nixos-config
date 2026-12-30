{ pkgs }:
pkgs.runCommand "yknotify-context-tests"
{
  nativeBuildInputs = [ pkgs.python3 pkgs.git ];
  YKNOTIFY_CONTEXT_HELPER = "${../modules/home/darwin/yknotify}/context.py";
  PYTHONDONTWRITEBYTECODE = "1";
} ''
  python3 ${./test-yknotify-context.py}
  python3 ${./test-yknotify-diagnostics.py}
  touch "$out"
''
