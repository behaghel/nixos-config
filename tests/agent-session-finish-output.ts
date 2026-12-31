// Exercise the real review, prompt and redraw logic on a PTY. The CLI tests
// separately verify that removal emits these outcomes in descendant order.
import { FinishOutput } from "../modules/flake/agent-session/finish-output.ts";

const output = new FinishOutput({ color: "never" });
const scopes = ["grandchild", "child", "parent"].map((slug) => ({
	slug, worktreePath: `/checkout/.worktrees/${slug}`,
	metadataPath: `/checkout/.git/agent-session/sessions/${slug}.json`,
	ownedBranches: [`agent/${slug}`], keepBranch: true,
}));
output.planTree("parent", scopes, []);
if (!output.confirm()) throw new Error("Review not confirmed");
output.begin();
const outcomes = scopes.map(({ slug, worktreePath }) => {
	output.starting("worktree", "Removing", slug);
	const outcome = { slug, worktreePath, outcome: "finished" as const, reason: "removed" };
	output.treeResource(outcome);
	return outcome;
});
process.stdout.write(output.finishTree(outcomes, []));
