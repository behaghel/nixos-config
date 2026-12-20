---
name: spec-verifier
description: "Audit domain, system, iteration, and standalone development specs against their corpus-specific quality rules. Use when validating a spec, checking requirements, reviewing acceptance criteria, or when the user asks whether a spec is complete or ready."
---

# Spec Verification

## Purpose

Verify a specification against the rules of its corpus. Catching gaps here prevents both incorrect implementation and pollution of durable domain knowledge.

## Requirements before completeness

Apply the [contract review](../spec-collector/references/contract-review.md) supplied by the command, or read it here when verifying directly. Use these checks in every mode, including when reviewing an existing spec during implementation:

- Separate required outcomes and constraints from implementation choices and delivery plans. An existing “must,” mechanism, or passing test does not prove the human required that design.
- For a disputed requirement, investigate its reason, source, and consumers. A technical protocol or schema can be a genuine requirement; missing history is not permission to remove a safety guarantee.
- Ask whether a simpler design satisfies the requirement. Require concrete evidence or an actual domain/authority contract for added machinery; do not demand new workflow stages for hypothetical edge cases.
- Identify material assumptions that conflict with user feedback or implementation evidence. Recommend a focused `grill-me` session using the collector's guidance: one question and recommendation at a time, not an interview for every edit. Silence is not approval.
- Check that agreed changes reach the owning spec in plain language. Significant design choices belong in code/linked ADRs, delivery plans in issues or iteration specs, and discussion history outside normative pages. Do not require new documents or a repository-wide backfill.
- Preserve tests for required behavior, not tests whose only purpose is to enforce a rejected mechanism.

Report only consequential gaps. An unresolved requirement makes dependent work not ready; it need not block unrelated work or trigger rewriting untouched specs. Do not promote examples or evaluation scenarios into requirements just to make the spec feel complete.

## Classify before verifying

When `domains.yaml` exists:

- `domain` frontmatter → **domain specification**.
- `system` frontmatter → **system specification**.
- Neither → **iteration specification**.

Without a manifest, use conventional development-spec verification.

### Domain specification checks

- Belongs to the narrowest capable domain and matches its fully qualified name.
- States durable, present-tense responsibilities, boundaries, language, behavior, invariants, or semantic contracts.
- Defines concepts once and links to canonical owners with relative Markdown links.
- Contains no project scope, implementation sequencing, delivery criteria, rollout, migration, progress, deadlines, legacy comparisons, temporary workarounds, or verification plans.
- Uses only allowed normative frontmatter.

### System specification checks

- The requirement cannot be assigned to one domain by subsidiarity.
- `system` matches `project.name`; status is valid.
- Requirements use RFC 2119 language.
- Domain-owned terms and contracts are linked rather than redefined.
- Contains no project-management, legacy, transitional, or temporary delivery concerns.

## Iteration and standalone verification dimensions

### 1. Completeness

Is the agreed outcome clear, can it be checked, and are the boundaries that matter protected? A short issue or acceptance example can be ready without separate sections. Ask for omitted information only if its absence could change the result, violate a boundary, or leave a material requirement unverified.

### 2. Criteria Quality

Every acceptance criterion must pass these checks:

- **Observable:** Describes an externally visible behavior, not an internal state
- **Testable:** Can be verified with a concrete test or check
- **Focused:** Does not bundle unrelated behaviors
- **Clear:** Defines what counts as success without excluding other valid responses

Red flags:

- "Should be fast/clean/good" → Vague, not testable
- "Handle errors gracefully" → Which errors? What's "graceful"?
- Criteria that prescribe implementation ("use Redis", "add a class") → Should be behavioral

### 3. Scope Clarity

- Are consequential limits clear? Ask for file-level scope only if crossing that boundary matters.

### 4. Decision Completeness

- Are decisions that affect a requirement or real boundary clear and consistent? Leave ordinary implementation choices open.

### 5. Verification Coverage

- Is there a credible way to check each agreed outcome? It can be inline, refer to an existing test, or use a manual check or evaluation scenario.

→ Full checklist with specific questions: `references/verification-checklist.md`

## Output Format

State the detected mode first, then report only dimensions appropriate to that mode:

```
## Spec Verification Report

### Mode: [DOMAIN | SYSTEM | ITERATION | STANDALONE]
### Verdict: [READY | NEEDS WORK | INCOMPLETE]

### Completeness: [section gaps]
### Criteria Quality: [issues per criterion]
### Scope Clarity: [scope issues]
### Requirements and Design: [inherited machinery, disputed requirements, or material assumptions]
### Decision Coverage: [missing decisions]
### Verification Coverage: [unmapped criteria]

### Strengths: [what's well done]
### Required Changes: [must fix before implementation]
### Suggestions: [optional improvements]
```

Trigger verification automatically after collecting a spec, or when a user shares a spec for review.
