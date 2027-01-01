import { CliError } from "./runtime.ts";

// Command input, persisted records and module settings share these constraints.
export function validPeerGroup(value: unknown): value is string {
	return typeof value === "string" && /^[a-zA-Z0-9_-]{1,48}$/.test(value);
}

export function validProfileName(name: unknown): name is string {
	return typeof name === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name);
}

export function validateSlug(slug: string): void {
	if (
		!slug ||
		!/^[a-z0-9][a-z0-9.-]*$/.test(slug) ||
		slug.includes("..") ||
		slug.includes("--")
	) {
		throw new CliError(
			"Use lowercase letters, numbers, dots, or dashes in the task slug.",
			64,
		);
	}
}
