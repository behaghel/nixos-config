import { primaryRoot, repositoryRoot } from "./git.ts";
import { loadConfig, metadataSlugs, readMetadataInventory, discoverManagedWorktrees, resolveSessionTarget } from "./sessions.ts";
import {
	isCommandWord,
	sessionCommandNames,
	currentSessionCommandNames,
	globalCommandNames,
	argumentError,
} from "./arguments.ts";

const prOptions = ["--pr", "--trust-pr", "-c", "--create-branch"];
const presentationOptions = ["--color=auto", "--color=always", "--color=never", "--verbose"];
const commandOptions: Record<string, string[]> = {
	branch: ["create", "--json", ...presentationOptions],
	activity: ["touch", "reconcile", "--dry-run", "--json", ...presentationOptions],
	ownership: ["--root", "--parent", "--dry-run", "--expected", "--yes", "--json", ...presentationOptions],
	launch: presentationOptions,
	resume: ["--peer-group", "--no-peer", ...presentationOptions],
	repair: presentationOptions,
	create: ["--dry-run", "--json", "--fresh-branch", ...prOptions, ...presentationOptions],
	"start-sandbox": ["restricted", "project"],
	start: ["--sandbox", "--profile", "--no-agent", "--peer-group", "--no-peer", ...prOptions, ...presentationOptions],
	list: ["--inspect", "--json", "--refresh", ...presentationOptions],
	doctor: ["--json", ...presentationOptions],
	"global-sandbox": ["disposable"],
	"global-doctor": ["--json", ...presentationOptions],
	finish: ["--interactive", "--all", "--branches", "--keep-branch", "--delete-branches", "--expected", "--force", "--yes", "--dry-run", "--json", ...presentationOptions],
	"global-list": ["--inspect", "--interactive", "--no-interactive", "--json", "--refresh", "--worktree", ...presentationOptions],
	"global-batch": ["finish", "--inactive-for", "--exclude", "--keep-branch", "--dry-run", "--expected", "--yes", "--json", ...presentationOptions],
	"global-finish": ["--all", "--gone", "--keep-branch", "--delete-branches", "--force", "--yes", "--dry-run", "--json", ...presentationOptions],
};

export function completionCandidates(scope: string): string[] {
	if (scope.endsWith(":zsh") || scope.endsWith(":fish")) {
		const format = scope.endsWith(":zsh") ? "zsh" : "fish";
		const plain = scope.slice(0, -(format.length + 1));
		const description = plain === "options:finish" ? "Recorded descendants of selected session"
			: plain === "options:global-finish" ? "Repository-wide sessions" : undefined;
		return completionCandidates(plain).map((candidate) => {
			const detail = candidate === "--branches" ? "Branches used in selected worktree" : candidate === "--all" ? description : undefined;
			return detail ? `${candidate}${format === "zsh" ? ":" : "\t"}${detail}` : candidate;
		});
	}
	if (scope === "commands") return sessionCommandNames;
	if (scope === "current-commands") {
		try {
			resolveSessionTarget(".");
			return currentSessionCommandNames;
		} catch {
			return [];
		}
	}
	if (scope === "shells") return ["bash", "zsh", "fish"];
	if (scope.startsWith("options:")) return commandOptions[scope.slice(8)] ?? [];
	const global = [...globalCommandNames, "--"];
	try {
		const root = primaryRoot(repositoryRoot());
		const recorded = metadataSlugs(root);
		if (scope === "ownership-parents") return readMetadataInventory(root).filter((record) => record.version >= 3).map((record) => record.slug);
		if (scope === "repair") {
			return [...discoverManagedWorktrees(root, loadConfig(root)).keys()]
				.filter((slug) => !recorded.includes(slug))
				.sort();
		}
		if (scope === "targets" || scope === "sessions") {
			const discovered = discoverManagedWorktrees(root, loadConfig(root));
			const slugs = [...new Set([...recorded, ...discovered.keys()])].sort();
			let current: string[] = [];
			try {
				resolveSessionTarget(".");
				current = ["."];
			} catch {
				// No implicit target is offered without a verified current binding.
			}
			return scope === "sessions" ? [...current, ...slugs] : [...global, ...current, ...slugs.filter((slug) => !isCommandWord(slug))];
		}
		if (["cd", "run", "launch", "resume", "list", "finish"].includes(scope)) return recorded;
	} catch {
		// Completion remains usable outside a configured Git checkout.
	}
	return scope === "targets" ? global : [];
}

export function completionScript(shell: string): string {
	if (shell === "bash") {
		return `# bash completion for agent-session
# Recorded descendants: as <session> finish --all
# Repository-wide sessions: as finish --all
# Bash inserts plain flags; CLI help explains both scopes.
_agent_session() {
  local current action subject=1 action_index=2 scope candidates candidate
  current="\${COMP_WORDS[COMP_CWORD]}"
  if [[ \${COMP_WORDS[1]-} == -- ]]; then subject=2; action_index=3; fi
  if [[ $COMP_CWORD -eq $subject ]]; then
    scope=targets
    [[ $subject -eq 2 ]] && scope=sessions
  elif [[ $subject -eq 1 && " ${globalCommandNames.join(" ")} " == *" \${COMP_WORDS[1]} "* ]]; then
    if [[ \${COMP_WORDS[1]} == sandbox && $COMP_CWORD -gt 2 ]]; then COMPREPLY=(); return; fi
    if [[ \${COMP_WORDS[1]} == completion ]]; then
      [[ $COMP_CWORD -eq 2 ]] || { COMPREPLY=(); return; }
      scope=shells
    else
      scope="options:global-\${COMP_WORDS[1]}"
    fi
  elif [[ $COMP_CWORD -eq $action_index ]]; then
    scope=commands
    [[ \${COMP_WORDS[subject]} == . ]] && scope=current-commands
  else
    action="\${COMP_WORDS[action_index]}"
    if [[ $action == run && $COMP_CWORD -gt $action_index ]]; then
      if [[ $COMP_CWORD -eq $(( action_index + 1 )) ]]; then
        COMPREPLY=( $(compgen -c -- "$current") )
      else
        COMPREPLY=()
        while IFS= read -r candidate; do COMPREPLY+=("$candidate"); done < <(compgen -f -- "$current")
      fi
      return
    fi
    if [[ $action == create || $action == start ]] && [[ \${COMP_WORDS[COMP_CWORD-1]-} == --pr || \${COMP_WORDS[COMP_CWORD-1]-} == --profile ]]; then
      COMPREPLY=(); return
    fi
    scope="options:$action"
    if [[ $action == start && \${COMP_WORDS[COMP_CWORD-1]-} == --sandbox ]]; then scope=options:start-sandbox; fi
    if [[ $action == ownership && \${COMP_WORDS[COMP_CWORD-1]-} == --parent ]]; then scope=ownership-parents; fi
  fi
  candidates="$(agent-session __complete "$scope" 2>/dev/null)"
  COMPREPLY=( $(compgen -W "$candidates" -- "$current") )
}
complete -F _agent_session agent-session as
`;
	}
	if (shell === "zsh") {
		return `#compdef agent-session as
local subject=2 action_index=3 scope action
local -a candidates
if [[ $words[2] == -- ]]; then subject=3; action_index=4; fi
if (( CURRENT == subject )); then
  scope=targets
  (( subject == 3 )) && scope=sessions
  candidates=(\${(f)"$(agent-session __complete "$scope" 2>/dev/null)"})
  _describe 'session or command' candidates
  return
fi
if (( subject == 2 )) && [[ " ${globalCommandNames.join(" ")} " == *" $words[2] "* ]]; then
  if [[ $words[2] == sandbox ]] && (( CURRENT > 3 )); then return; fi
  if [[ $words[2] == completion ]]; then
    (( CURRENT == 3 )) || return
    scope=shells
  else
    scope="options:global-$words[2]"
  fi
elif (( CURRENT == action_index )); then
  scope=commands
  [[ $words[$subject] == . ]] && scope=current-commands
  candidates=(\${(f)"$(agent-session __complete "$scope" 2>/dev/null)"})
  _describe 'command' candidates
  return
else
  action=$words[$action_index]
  if [[ $action == run ]] && (( CURRENT > action_index )); then
    local -a run_words
    local run_current=$(( CURRENT - action_index )) start=$(( action_index + 1 ))
    run_words=("\${(@)words[$start,-1]}")
    local -a words
    local CURRENT=$run_current
    words=("$run_words[@]")
    _normal
    return
  fi
  if [[ $action == create || $action == start ]] && [[ $words[$(( CURRENT - 1 ))] == --pr || $words[$(( CURRENT - 1 ))] == --profile ]]; then
    _message 'PR number or URL'
    return
  fi
  scope="options:$action"
  if [[ $action == start && $words[$(( CURRENT - 1 ))] == --sandbox ]]; then scope=options:start-sandbox; fi
  if [[ $action == ownership && $words[$(( CURRENT - 1 ))] == --parent ]]; then scope=ownership-parents; fi
fi
if [[ $scope == options:finish || $scope == options:global-finish ]]; then scope="$scope"':zsh'; fi
candidates=(\${(f)"$(agent-session __complete "$scope" 2>/dev/null)"})
_describe 'option' candidates
`;
	}
	if (shell === "fish") {
		return `# fish completion for agent-session
function __agent_session_candidates
  set -l words (commandline -opc)
  set -l count_words (count $words)
  set -l subject 2
  set -l action_index 3
  set -l scope
  if test "$words[2]" = --
    set subject 3
    set action_index 4
  end
  if test $count_words -lt $subject
    set scope targets
    if test $subject -eq 3
      set scope sessions
    end
  else if test $subject -eq 2; and contains -- "$words[2]" ${globalCommandNames.join(" ")}
    if test "$words[2]" = sandbox; and test $count_words -gt 2
      return
    end
    if test "$words[2]" = completion
      test $count_words -eq 2; or return
      set scope shells
    else
      set scope "options:global-$words[2]"
    end
  else if test $count_words -lt $action_index
    set scope commands
    if test "$words[$subject]" = .
      set scope current-commands
    end
  else
    if test "$words[$action_index]" = run
      # Fish skips option tokens itself, so the escape separator is not counted.
      __fish_complete_subcommand --fcs-skip=3
      return
    end
    if contains -- "$words[$action_index]" create start; and contains -- "$words[-1]" --pr --profile
      return
    end
    set scope "options:$words[$action_index]"
    if test "$words[$action_index]" = start; and test "$words[-1]" = --sandbox
      set scope options:start-sandbox
    end
    if test "$words[$action_index]" = ownership; and test "$words[-1]" = --parent
      set scope ownership-parents
    end
  end
  if contains -- "$scope" options:finish options:global-finish
    set scope "$scope":fish
  end
  agent-session __complete "$scope" 2>/dev/null
end
complete -c agent-session -e
complete -c agent-session -f -a '(__agent_session_candidates)'
`;
	}
	throw argumentError(`Unsupported shell '${shell}'. Expected one of: bash, zsh, fish.`);
}
