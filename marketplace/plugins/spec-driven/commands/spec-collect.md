---
description: Collect or revalidate requirements with just enough discussion and documentation for the decision at hand
argument-hint: [--mode domain|iteration|system] [subject]
allowed-tools: [Read, Glob, Grep, Bash]
---

# Collect Spec

Read `spec-collector` and use its mode and output guidance. If `domains.yaml` exists, default to the narrowest owning domain. Honor an explicit `--mode domain|iteration|system`. Keep durable domain and system requirements separate from delivery scope and verification plans.

Read the existing issue, relevant specs, code, and tests before asking questions. Start with the simplest credible behavior. If a gap would materially change the outcome or a real boundary, ask one focused question with a recommendation. For iteration or standalone work, use the collection topics as prompts when needed; don't repeat settled discussion or require approval at each topic.

Use the smallest record that makes the agreed outcome and how to check it clear. A brief acceptance example in the conversation or existing issue can be enough; use the fuller outline only when it earns its place. Don't record an assumption as agreement or turn a reasonable example into a universal requirement. Confirm only material new requirements or unresolved trade-offs; acceptance of the working result comes later.
