{ pkgs }:
pkgs.runCommand "zsh-direnv-completion-test"
{
  nativeBuildInputs = [ pkgs.bash pkgs.direnv pkgs.zsh ];
} ''
  HOOK_FILE=${../modules/home/direnv/completions.zsh} bash ${./zsh-direnv-completion.sh}
  touch $out
''
