# Verification Prompts

Use the checks that matter to the work. Missing headings are not findings. For normative domain or system specs, use the parent skill's corpus rules; don't demand delivery sections.

## Requirements and design (all modes)

- Is required behavior separate from the current mechanism, delivery plan, and illustrative examples?
- Are real consumer, security, and authority contracts protected? Investigate disputed requirements instead of inferring them from code or tests.
- What would fail with the simpler design? Look for evidence or a real boundary, not a hypothetical reason to add machinery.
- Are material assumptions explicit and kept outside normative requirements until agreed? Ask a focused question only if the answer changes the work.
- Is the change limited to what this work needs? Link significant decisions where useful; don't require new documents for routine clarification.

## Iteration and standalone work

- Is the agreed outcome observable? An issue with a reproduction and expected result can be enough.
- Are failure cases included where they protect a guarantee or would change the design? Don't require a fixed number or category of scenarios.
- Are consequential limits clear? Ask for specific paths only when editing outside them matters.
- Can each agreed outcome be checked credibly? Use existing evidence, an automated check, a manual test, or a representative evaluation as appropriate. Don't require a separate table.
- For an agent evaluation, does the scenario accept multiple good responses unless exact wording, sequencing, or behavior is a real contract?

Call out what would change the outcome or violate a guarantee. Don't ask for an implementation choice merely because two capable implementors could choose differently.
