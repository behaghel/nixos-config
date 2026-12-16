---
name: grill-me
description: |
  Interview the user to reach shared understanding of a plan. Use when refining a design, resolving dependent decisions one at a time, or specifying an LLM-based agent without prescribing ordinary judgment.
---

# Plan Interviewing

Investigate before asking: if the codebase or other available evidence answers a question, use it. Walk the consequential branches in dependency order. Ask one question at a time, with your recommendation and why it matters. Stop when the remaining uncertainty would not materially change the plan.

## When designing an LLM-based agent

Find what makes this agent distinctive: what it is allowed to do, what matters to this user, and what knowledge or judgment it needs that a capable agent would not bring on its own. Use edge cases and contrasting examples to probe that understanding, not to manufacture rules.

Challenge your own recommendation even when the user agrees: **What would go wrong if we left this to the agent's judgment?** Agreement that an answer is reasonable is not agreement to require it. If you could infer the answer from context, consider whether the agent can too. If reliability is uncertain, test it rather than prescribing the reasoning step by default.

Keep only what earns its place:

- **Guarantee:** Make authority, confidentiality, and integrity boundaries explicit.
- **Intent:** Record user-specific goals, preferences, or facts the agent cannot reasonably infer.
- **Guidance:** Teach non-obvious expertise or use contrasting examples to show where judgment should differ.
- **Evaluation:** Check the outcome or trade-off in a scenario without requiring a script for how the agent gets there.
- **Nothing:** Leave ordinary judgment to the agent when additional instructions would not improve the outcome.

For example, check that the agent flags an unmet contractual condition when asked whether a rollout is ready. That does not make an unsolicited proposal to turn the condition into a strategic success measure useful or required.
