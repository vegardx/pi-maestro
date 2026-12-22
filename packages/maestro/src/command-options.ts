/**
 * Reading a command's options closely enough to call it harmless.
 *
 * Everything here errs one way: an option nobody described makes the reading
 * incomplete, and the policy treats an incomplete reading as uncertain.
 */

import type { BashEffect } from "./bash-contracts.js";

interface ParsedOptions {
	/** Each option's name (`X`, `--request`) with its value, in order. */
	readonly options: readonly (readonly [string, string | undefined])[];
	/** Every option was one the caller described. */
	readonly complete: boolean;
}

/** Whether an option takes a value, by its letter or long name. */
type OptionTable = ReadonlyMap<string, boolean>;

function table(flags: string, valued: string): OptionTable {
	const names = (list: string) => list.split(" ").filter(Boolean);
	return new Map([
		...names(flags).map((name) => [name, false] as const),
		...names(valued).map((name) => [name, true] as const),
	]);
}

/**
 * Reads options the way getopt does, clusters included: `-sXPOST` is `-s` and
 * `-X POST`.
 */
function parseOptions(
	args: readonly string[],
	known: OptionTable,
): ParsedOptions {
	const options: [string, string | undefined][] = [];
	let complete = true;
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index] ?? "";
		if (arg === "--") break;
		if (arg.startsWith("--")) {
			const split = arg.indexOf("=");
			const name = split === -1 ? arg : arg.slice(0, split);
			const valued = known.get(name);
			if (valued === undefined) complete = false;
			else if (split !== -1) options.push([name, arg.slice(split + 1)]);
			else if (valued) {
				index += 1;
				options.push([name, args[index]]);
			} else options.push([name, undefined]);
			continue;
		}
		if (!arg.startsWith("-") || arg === "-") continue;
		for (let at = 1; at < arg.length; at += 1) {
			const letter = arg[at] ?? "";
			const valued = known.get(letter);
			if (valued === undefined) {
				complete = false;
				break;
			}
			if (!valued) {
				options.push([letter, undefined]);
				continue;
			}
			const attached = arg.slice(at + 1);
			if (attached === "") index += 1;
			options.push([letter, attached === "" ? args[index] : attached]);
			break;
		}
	}
	return { options, complete };
}

/**
 * A long option by its name or any abbreviation: Git and GNU tools accept
 * `--outp=x` for `--output=x`.
 */
export function hasLongOption(
	args: readonly string[],
	names: readonly string[],
): boolean {
	return args.some((arg) => {
		const [name = ""] = arg.split("=", 1);
		return (
			name.length > 3 &&
			name.startsWith("--") &&
			names.some((candidate) => candidate.startsWith(name))
		);
	});
}

interface RequestTool {
	readonly known: OptionTable;
	readonly method: ReadonlySet<string>;
	/** Options that send a body, which makes the request a write. */
	readonly body: ReadonlySet<string>;
}

const GH_API: RequestTool = {
	known: table(
		"i --include --paginate --silent --slurp --verbose",
		"X H f F q t p --method --header --field --raw-field --input --jq --template --preview --hostname --cache",
	),
	method: new Set(["X", "--method"]),
	body: new Set(["f", "F", "--field", "--raw-field", "--input"]),
};
const CURL: RequestTool = {
	known: table(
		"s S f L i I v k g G N n 4 6 0 # O J --silent --show-error --fail --fail-with-body --location --include --head --verbose --insecure --globoff --get --no-buffer --compressed --ipv4 --ipv6 --http1.1 --http2 --remote-name --remote-header-name",
		"H A m e u w r x X d F T o D c b --header --user-agent --max-time --connect-timeout --referer --user --write-out --range --proxy --request --url --retry --retry-delay --data --data-raw --data-binary --data-ascii --data-urlencode --form --form-string --upload-file --json --output --output-dir --dump-header --cookie-jar --cookie",
	),
	method: new Set(["X", "--request"]),
	body: new Set([
		"d",
		"F",
		"T",
		"--data",
		"--data-raw",
		"--data-binary",
		"--data-ascii",
		"--data-urlencode",
		"--form",
		"--form-string",
		"--upload-file",
		"--json",
	]),
};
const CURL_FILES = new Set([
	"O",
	"J",
	"o",
	"D",
	"c",
	"--remote-name",
	"--remote-header-name",
	"--output",
	"--output-dir",
	"--dump-header",
	"--cookie-jar",
]);
const WGET: RequestTool = {
	known: table(
		"q S --quiet --server-response --spider --no-verbose",
		"O T t U --output-document --timeout --tries --user-agent --header --method --body-data --body-file --post-data --post-file --directory-prefix",
	),
	method: new Set(["--method"]),
	body: new Set(["--body-data", "--body-file", "--post-data", "--post-file"]),
};
/** Output "files" that are not files. */
const DISCARDS = new Set(["-", "/dev/null"]);

function assessRequest(
	tool: RequestTool,
	args: readonly string[],
	effects: Set<BashEffect>,
	unresolved: Set<string>,
): ParsedOptions["options"] {
	const { options, complete } = parseOptions(args, tool.known);
	const writes = options.some(
		([name, value]) =>
			tool.body.has(name) ||
			(tool.method.has(name) &&
				!["get", "head"].includes(value?.toLowerCase() ?? "")),
	);
	effects.add(writes ? "remote-write" : "remote-read");
	if (!complete) unresolved.add("request options are not all known");
	return options;
}

export function assessGhApi(
	args: readonly string[],
	effects: Set<BashEffect>,
	unresolved: Set<string>,
): void {
	assessRequest(GH_API, args, effects, unresolved);
}

export function assessHttp(
	executable: string,
	args: readonly string[],
	effects: Set<BashEffect>,
	unresolved: Set<string>,
): void {
	if (executable === "wget") {
		const options = assessRequest(WGET, args, effects, unresolved);
		// `wget` saves to a file unless told otherwise.
		const discards = options.some(
			([name, value]) =>
				name === "--spider" ||
				(["O", "--output-document"].includes(name) &&
					DISCARDS.has(value ?? "")),
		);
		if (!discards) effects.add("workspace-write");
		return;
	}
	const options = assessRequest(CURL, args, effects, unresolved);
	// A write-out format can name files to write, or be read from a file.
	if (
		options.some(
			([name, value = ""]) =>
				["w", "--write-out"].includes(name) && /^@|%output/u.test(value),
		)
	)
		unresolved.add("curl write-out may write files");
	if (
		options.some(
			([name, value]) => CURL_FILES.has(name) && !DISCARDS.has(value ?? ""),
		)
	)
		effects.add("workspace-write");
}

const REMOTE_READ =
	/^(?:get|list|ls|describe|show|logs|status|history|search|version|(?:get|list|describe)-[a-z-]+)$/u;
const REMOTE_DESTRUCTIVE =
	/^(?:delete|destroy|terminate|uninstall|rm|remove|purge|(?:delete|terminate|remove|deregister)-[a-z-]+)$/u;
const REMOTE_WRITE =
	/^(?:apply|create|update|set|patch|deploy|run|install|upgrade|rollback|scale|edit|replace|label|annotate|(?:create|update|put|modify|run|start|stop|reboot)-[a-z-]+)$/u;
const REMOTE_EXECUTION = /^(?:ssh|scp|exec|invoke|call|command)$/u;
/** Options before the verb whose value is the next word. */
const REMOTE_GLOBAL_VALUES = new Set([
	"-n",
	"--namespace",
	"--context",
	"--cluster",
	"--kubeconfig",
	"--kube-context",
	"--profile",
	"--region",
	"--project",
	"--subscription",
	"-o",
	"--output",
]);
/**
 * The words up to the first option after them: the command itself, before
 * anything that merely names a resource. A resource may be called `get`.
 * Undefined when an unfamiliar option comes first, since its value could pass
 * for the verb.
 */
function remoteCommandWords(args: readonly string[]): string[] | undefined {
	const words: string[] = [];
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index] ?? "";
		if (arg.startsWith("-")) {
			if (words.length > 0) break;
			if (REMOTE_GLOBAL_VALUES.has(arg)) index += 1;
			else if (!REMOTE_GLOBAL_VALUES.has(arg.split("=", 1)[0] ?? ""))
				return undefined;
			continue;
		}
		words.push(arg.toLowerCase());
	}
	return words;
}

/** The words that can be the verb; group names before it can look like one. */
function remoteVerbs(executable: string, words: readonly string[]): string[] {
	switch (executable) {
		case "kubectl":
		case "helm":
			return words.slice(0, 1);
		case "aws":
			return words.slice(1, 2);
		case "az":
		case "gcloud":
			return words.slice(1, 4);
		default:
			return [];
	}
}

/** Cluster and cloud command lines, all shaped `<group…> <verb> <resource…>`. */
export function assessRemoteVerb(
	executable: string,
	args: readonly string[],
	effects: Set<BashEffect>,
	unresolved: Set<string>,
): void {
	const words = remoteCommandWords(args) ?? [];
	const verbs = remoteVerbs(executable, words);
	const destructive = verbs.some((word) => REMOTE_DESTRUCTIVE.test(word));
	if (destructive || verbs.some((word) => REMOTE_WRITE.test(word))) {
		effects.add("remote-write");
		if (destructive) effects.add("destructive");
	} else if (
		verbs.some((word) => REMOTE_READ.test(word)) &&
		// `gcloud compute ssh get` runs on a host called `get`, and
		// `aws s3api get-object` saves to a file.
		!words.some((word) => REMOTE_EXECUTION.test(word) || word === "get-object")
	)
		effects.add("remote-read");
	else unresolved.add(`${executable} operation is not classified`);
}
