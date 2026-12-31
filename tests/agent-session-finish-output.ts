// Exercise the real review, prompt and redraw logic on a PTY. The CLI tests
// separately verify that removal emits these outcomes in descendant order.
import { FinishOutput } from "../modules/flake/agent-session/finish-output.ts";

const output = new FinishOutput({ color: "never" });
const bulk = process.argv[2] === "bulk";
const slugs = bulk ? ["first", "second", "dirty"] : ["grandchild", "child", "parent"];
const scopes = slugs.map((slug) => ({
	slug, worktreePath: `/checkout/.worktrees/${slug}`,
	metadataPath: `/checkout/.git/agent-session/sessions/${slug}.json`,
	ownedBranches: [`agent/${slug}`], keepBranch: true,
}));
if (bulk) {
	output.planBulk("all", scopes.map((scope) => ({
		slug: scope.slug, scope, problem: scope.slug === "dirty" ? "Uncommitted changes" : undefined,
	})), false);
} else {
	output.planTree("parent", scopes, []);
}
if (!output.confirm()) throw new Error("Review not confirmed");
output.begin();
const outcomes = scopes.map(({ slug, worktreePath }) => {
	if (slug !== "dirty") output.starting("worktree", "Removing", slug);
	const outcome = slug === "dirty"
		? { slug, worktreePath, outcome: "refused" as const, reason: "dirty" }
		: { slug, worktreePath, outcome: "finished" as const, reason: "confirmed-removal" };
	if (bulk) output.bulkResource(outcome);
	else output.treeResource(outcome);
	return outcome;
});
process.stdout.write(bulk ? output.finishBulk(outcomes) : output.finishTree(outcomes, []));
