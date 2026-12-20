/**
 * Spec-TDD — pi extension
 *
 * Makes pi fluent in iterative vertical-slice TDD: plan implementation from specs,
 * execute red-green-refactor iterations with human feedback at every checkpoint.
 *
 * What this extension provides:
 *   • Injects TDD expertise into the system prompt
 *   • Registers commands: /tdd-plan, /tdd-iterate
 *   • Registers skill: tdd-planner
 *
 * For the companion skill, see ../skills/tdd-planner/SKILL.md
 */

import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { readFile } from "node:fs/promises";

export default function specTddExtension(pi: ExtensionAPI) {
	const tddExpertise = `
## Spec-TDD (Iterative Vertical-Slice TDD)

Use strict red-green-refactor for deterministic behavior. Evaluate judgment separately.

### Workflow
1. **Plan** — Identify acceptance criteria from spec, propose ordered vertical-slice iterations
2. **Iterate** — One approved slice at a time, carrying forward its checks and evaluation cases
3. **Verify** — Human checkpoints at each iteration

Each iteration starts with the smallest viable end-to-end slice (happy path) and adds complexity.

**Key commands:** /tdd-plan, /tdd-iterate
**Skill:** tdd-planner
`;

	pi.on("before_agent_start", async (event) => {
		return {
			systemPrompt: `${event.systemPrompt}\n${tddExpertise}`,
		};
	});

	async function sendRequest(task: string) {
		const evidence = await readFile(
			new URL("../skills/tdd-planner/references/evidence.md", import.meta.url),
			"utf8",
		);
		pi.sendUserMessage(`${task} Read the tdd-planner skill for the canonical workflow.\n\n${evidence.trim()}`);
	}

	pi.registerCommand("tdd-plan", {
		description: "Plan vertical-slice iterations from a spec",
		handler: async (args, ctx) => {
			if (!args.trim()) {
				ctx.ui.notify("Usage: /tdd-plan <path-to-spec.md>", "info");
				return;
			}
			await sendRequest(
				`Plan vertical-slice iterations for the spec at ${args.trim()}. ` +
				"Identify acceptance criteria and order slices from the smallest useful happy path. " +
				"Agree the first user-visible goal and acceptance check. Wait for explicit plan approval before coding."
			);
		},
	});

	pi.registerCommand("tdd-iterate", {
		description: "Execute one TDD iteration",
		handler: async (args, ctx) => {
			if (!args.trim()) {
				ctx.ui.notify("Usage: /tdd-iterate <iteration-description or 'continue'>", "info");
				return;
			}
			const task = args.trim() === "continue"
				? "Resume the approved plan from the delivery discussion or agreed record. " +
					"Carry forward prior evidence and pending acceptance. Ask if the current slice is unclear."
				: `Execute the TDD iteration: ${args.trim()}.`;
			await sendRequest(
				`${task} Work on one approved slice only. Report checklist status and recommend the next step. ` +
				"Do not advance until the agreed acceptance test has been performed and the user accepts the slice."
			);
		},
	});
}
