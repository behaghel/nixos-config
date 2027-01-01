# Spec: Repository defaults for managed agent sessions

## Problem

An operator working across related repositories wants agents to find one another
without remembering a special launcher or reconnecting each conversation. The
same operator may delegate review and CI follow-up in one repository but not
another. Sharing a collaboration group must not share that delegation.

## Contract

A trusted repository can declare these independent defaults in `devenv.nix`:

```nix
agentSession = {
  enable = true;
  harness = "pi";
  peer = {
    enable = true;
    defaultGroup = "agent-tooling";
  };
  pullRequests.babysitting = "on";
};
```

The repository describes behaviour, not Pi packages or launcher commands. Pi is
the first supported harness. The operator supplies the installed capabilities;
`agent-session` neither installs extensions nor changes global Pi preferences.
Existing custom `agentCommand` invocations remain available without rewriting
arbitrary executables or their arguments.

Only ordinary managed `start` and `resume` apply these defaults. They do not
change standalone `pi`, `launch`, `run`, `--no-agent`, sandbox or unattended
wake behaviour. An untrusted checkout cannot enable collaboration or authorize
PR work by declaring itself trusted. Repository defaults require trust from
outside the checkout. Group membership is not evidence of trust.

### Optional capabilities and mandatory execution guarantees

A capability describes **what the session can do**. An execution guarantee
constrains **where or how it may run**. Both belong to the same launch decision,
but their failure behaviour differs:

| Kind | Example | If unavailable |
| --- | --- | --- |
| Optional capability | Peer collaboration or PR babysitting | Warn and continue without that capability, within the authorized execution environment. |
| Mandatory execution guarantee | The selected sandbox profile and its verified launcher binding | Refuse to launch. Never substitute host execution, another profile or a different launcher. |

Resolve execution constraints before optional capabilities. Preferences can
select among permitted behaviours; they cannot relax a guarantee. A feature
that only works on the host does not justify leaving a sandbox. Resuming a
bound session preserves its constraints even if personal defaults change.
Verification must check the actual execution target: when a required launcher
is missing or its binding changes, no substitute process starts.

This distinction does not introduce a second preferences system or turn every
optional setting into a configurable enforcement policy. See the existing
[sandbox launch contract](../modules/flake/agent-session/README.md).

### Resolving a launch

Resolve each choice independently, highest priority first:

1. Explicit operator choice: an invocation override takes precedence over a
   remembered session choice.
2. Personal restriction against automatic enablement.
3. Trusted repository default.
4. Personal default.
5. Built-in behaviour: peers off; offer PR babysitting for eligible creations.

Omission means inherit, not disable. A repository with no new settings retains
existing preferences, including personal peer selection and Pi's PR choices.
On resume, use current defaults for the session actually being resumed. Keep
explicit session decisions, not a snapshot of resolved defaults. One-off
choices do not overwrite remembered decisions. The operator can inspect the
effective settings, including group, and see which source determined each.
Distinguish a requested setting from an unavailable capability or an actual
connection or watch.

If a requested capability is missing, identify it in a visible warning and
continue with the available capabilities. Never substitute a different group,
install missing software or infer a watch. This is not permission to bypass
workspace, trust or conversation checks, or to relaunch after a running agent
exits with an error.

### Peer collaboration

- With peers enabled and no named group, linked worktrees in one Git clone
  discover each other. Separate clones, even of the same origin, stay apart.
  Clone scope is not a shared group named `default`.
- A named group replaces clone scope. Trusted repositories on the same local
  account can select the same name to collaborate across repositories. Other
  groups and clone-scoped sessions do not join it implicitly.
- `as demo start --peer-group agent-tooling` and
  `as demo resume --peer-group agent-tooling` explicitly join that group and
  remember it for later resumes.
  `as demo resume --no-peer` skips discovery for this invocation without
  clearing the saved group. The same opt-out applies to `start`.
- Participants can discover and message one another. Discovery scope is not
  an access-control boundary. Membership alone does not authorize disclosure,
  edits, publication, PR delegation or execution of a peer's instructions.
- Managed Pi launches do not require a separate `pi-peers` command. Preserve
  local operation without automatic relay startup, exact creator conversation
  selection, ordinary continuation and availability of peer tools on resume
  without re-enabling unrelated tools. Preserve optional personal contribution
  integration without requiring it for collaboration.

### PR babysitting

`on` delegates eligible verified PR creations automatically, `offer` asks and
`off` suppresses automatic enrollment and suggestions. Delegation can trigger
model turns, edits, pushes and replies, not merge or deployment. Existing
verification, explicit opt-outs and availability holds still apply.

The repository policy applies only to PRs verified as belonging to that
repository. Creating a PR elsewhere, even in the same peer group, does not
carry this policy across. An ambiguous target cannot receive automatic
delegation from these defaults. Manual watching remains available. Changing
defaults or resuming never cancels, recreates or retroactively adds watches.
A navigation link or successful creation alone is not proof of enrollment.

## Observable criteria and verification

| ID | Observable outcome | Evidence |
| --- | --- | --- |
| P1 | Two repositories selecting the same group discover one another and exchange a message; a third outside it cannot discover them. | Managed launch fixtures and local multi-session exchange with a confirmed reply. |
| P2 | Without a named group, sibling worktrees see one another but a second clone does not. | Linked-worktree and separate-clone discovery checks. |
| P3 | A selected group survives resume and a one-off private launch. Changed defaults affect only inherited choices. | Repeated CLI launches, inspecting provenance, actual group and conversation identity. |
| P4 | Restrictions beat repository defaults; defaults beat ordinary personal preferences. Untrusted settings confer no authority. | Conflicting preference and trust fixtures checking effective behaviour, not only output. |
| P5 | Missing support produces a warning and a usable session. Existing exclusions and unrelated tools remain intact. | Missing-provider, custom-command, resume and excluded-entry-point regression checks; check actual launch count. |
| B1 | Only verified eligible local creations follow the selected mode. A hold, ambiguous target or foreign repository cannot acquire delegation from it. | Controlled creation events and actual enrollment records for all modes, including a same-group foreign target. |
| B2 | Existing watches and explicit session choices survive changes to inherited defaults. | Compare watch identities and effective choices before and after resume; verify manual unwatch stays stopped. |

## Boundaries and references

Live group switching, a generic harness framework, changing the personal
installation layout and configuration of wake, triage, deployment, model or
thinking level are not required. Existing responsibilities are described in
[agent-session](../modules/flake/agent-session/README.md),
[local peer collaboration](../modules/home/pi/peer/README.md) and
[PR follow-up](../modules/home/pi/goto-pr/README.md).
