# Spec: Execution profiles for managed agent sessions

## Problem

An operator wants ordinary development in one repository to write directly to
its managed worktree, and reviews in another to work on an isolated copy. One
review may need a package registry without giving every review Internet access.
The operator should not have to remember launcher commands or choose a VM
backend. Resuming yesterday's review must not turn it into today's development
session.

This is the target `agent-session` contract, not a list of installed features.
It extends the [repository defaults contract](https://github.com/behaghel/nixos-config/blob/c5f6d102e087368fec13b95f2d202a01dc8da210/docs/agent-session-capabilities-spec.md#resolving-a-launch)
for execution. See the [existing sandbox commands](../modules/flake/agent-session/README.md#managed-restricted-execution)
for current behaviour.

## What the operator chooses

- **Mode** determines how work reaches the host. Restricted works on an isolated
  snapshot with separate review before export. Project permits immediate writes
  within the authorised managed worktree. Disposable remains standalone, not a
  repository default.
- **Profile** names an operator-approved set of capabilities compatible with
  the mode and harness. It is the unit of configuration and authorisation. A
  Restricted profile can permit selected network destinations without permitting
  write-through. A Project profile can be offline.
- **Grant** is an explicit exception for one managed session, not a change to
  its mode, the shared profile or the defaults for other sessions.

The repository describes desired behaviour, not executables, provider settings,
credentials or installation steps. The operator supplies approved profiles and
controls where they may be selected automatically. Trust in a repository is not
permission to select every installed profile. The execution provider enforces
capabilities; `agent-session` selects, remembers and checks the requirements.
It does not define a second provider configuration language.

## Resolving a new session

Apply the shared precedence independently to mode and profile: invocation
choice, then remembered explicit choice where applicable, personal restriction
on automatic selection, externally trusted repository default, personal default,
then built-in behaviour. Omission inherits. Resolve the profile for the chosen
mode. Never silently substitute another profile for an incompatible selection.
A repository default is not a mandate. An operator can override it within the
permissions available to them.

For example, with a trusted repository default of Restricted and an offline
profile, these illustrative invocations differ only for the new assignment:

```text
as audit start                         → Restricted, offline
as deps start --profile dependencies   → Restricted, approved registries
as edit start --sandbox project        → Project, default Project profile
```

Without an applicable execution default or explicit request, ordinary sessions
remain ordinary. Ignore untrusted repository settings as a source of authority;
never treat group membership or the repository's own declaration as trust.
Do not execute untrusted repository code on the host to discover its policy.

Resolve execution before local links, project preparation or agent startup.
An explicit or resolved isolation requirement is **mandatory**. If the harness
or provider cannot enforce it, explain the missing requirement and do not run
host preparation or launch an agent. Never retry as an ordinary session.
An unavailable optional capability such as peer discovery can instead produce
a warning and continue **inside the required boundary**. Execution defaults do
not opt sandboxed sessions into peers, PR work, mobile access or background wakes.

## Continuation and exceptions

Keep explicit decisions distinct from inherited preferences. The session's
established execution boundary is not a preference. Recheck it against current
operator policy on every subsequent entry. Changed defaults apply to new
assignments; they cannot convert an existing session, including an ordinary
one. Reusing the same profile name with broader permissions does not authorise
those permissions. If the original requirements cannot be honoured under current
policy, refuse continuation rather than silently widening access, reviving a
revoked permission or starting a replacement conversation.

The operator can authorise network access for one Restricted assignment. Show
what access it enables, including whether data can be sent, its scope and when
it ends. Neither the agent nor repository may approve its own request. A grant
follows the managed session identity, never a reused slug, directory, peer group
or profile name. A temporary grant retains its original deadline across suspension.
Revocation and expiry must be enforced by the provider, not an instruction to
the agent. Refuse an unsupported grant without relaxing the existing boundary.
Network permission alone grants no credentials, signing, publication or deployment.

Inspection distinguishes requested settings and their sources, the established
mode and profile, active exceptions and what the provider actually enforces.
A saved preference is not evidence that a sandbox is running. Do not display
secret values.

## Observable criteria

| Scenario | Verification |
| --- | --- |
| Two repositories have different defaults. | Start without flags in each. Check the effective source and whether an edit actually reaches its managed worktree. Override one assignment; a fresh sibling still inherits its default. |
| A repository requests an unapproved profile. | Exercise trusted and untrusted settings against personal restrictions. Confirm no unauthorised provider, preparation command or permission is activated. |
| An optional integration is missing, then required isolation is missing. | Observe a warning and one confined launch in the first case; no host preparation or fallback launch in the second. |
| Defaults change or a profile is redefined under the same name. | Resume an old session and start a fresh one. Verify actual file and network access, not just displayed names. Removing required support blocks continuation. |
| One of two Restricted sessions gets temporary registry access. | Use a controlled endpoint. Verify access only from the authorised session, no write-through, unchanged deadline after resume, and denial after revocation or expiry and on slug reuse. |

Provider-specific configuration syntax, VM management, a general harness plugin
framework and changes to other capabilities' defaults are outside this contract.
