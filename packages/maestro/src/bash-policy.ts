import {
	BASH_ACTIONS,
	type BashAction,
	type BashDecision,
	type BashEffect,
	type CommandAssessment,
	type DeterministicAssessment,
	type SuggestableTool,
} from "./bash-contracts.js";
import {
	assessGhApi,
	assessHttp,
	assessRemoteVerb,
	hasLongOption,
} from "./command-options.js";
import type { ExecutionPolicySettings } from "./execution-policy.js";
import type { ModeName } from "./mode.js";
import {
	analyzeShellProgram,
	type ShellProgramAnalysis,
} from "./shell-program.js";

const HOST_READ = new Set([
	"pwd",
	"ls",
	"wc",
	"stat",
	"du",
	"df",
	"which",
	"type",
	"printenv",
	"whoami",
	"id",
	"groups",
	"uname",
	"true",
	"false",
]);
const FILE_READ = new Set(["cat", "head", "tail", "less", "more", "bat"]);
const SEARCH = new Set(["grep", "rg", "ag", "ack"]);
const FIND = new Set(["find", "fd"]);
const FILTERS = new Set(["jq", "sort", "uniq", "cut", "tr"]);
const WRITING_FILTERS = new Set(["awk", "sed", "yq"]);
const PACKAGE = new Set([
	"npm",
	"npx",
	"pnpm",
	"yarn",
	"bun",
	"deno",
	"cargo",
	"go",
	"make",
	"just",
]);
const LOCAL_WRITES = new Set([
	"cp",
	"mv",
	"mkdir",
	"touch",
	"ln",
	"install",
	"tee",
	"truncate",
	"patch",
]);
const DESTRUCTIVE = new Set(["rm", "rmdir", "shred"]);
const INTERPRETER =
	/^(?:sh|bash|zsh|dash|fish|node|deno|python\d*|ruby|perl|php|tsx|ts-node)$/u;
const GIT_READ = new Set([
	"status",
	"diff",
	"log",
	"show",
	"rev-parse",
	"ls-files",
	"grep",
	"describe",
	"shortlog",
	"blame",
	"cat-file",
	"for-each-ref",
	"merge-base",
	"name-rev",
]);
const GIT_WRITE = new Set([
	"add",
	"commit",
	"checkout",
	"switch",
	"restore",
	"merge",
	"rebase",
	"cherry-pick",
	"revert",
	"reset",
	"clean",
	"stash",
	"worktree",
	"branch",
	"tag",
	"update-ref",
	"apply",
	"am",
]);
/**
 * `git remote` actions that rewrite the repository's configured remotes.
 *
 * The bare `git remote`, `git remote -v`, `git remote show` and
 * `git remote get-url` report; these change `.git/config`. Splitting them is
 * the only honest reading — one word after the subcommand is the difference
 * between listing the remotes and repointing `origin`.
 */
const GIT_REMOTE_WRITE = new Set([
	"add",
	"remove",
	"rm",
	"rename",
	"set-url",
	"set-head",
	"set-branches",
]);
const GH_READ = new Set(["view", "list", "status", "diff", "checks", "watch"]);
const GH_WRITE = new Set([
	"create",
	"edit",
	"delete",
	"close",
	"reopen",
	"merge",
	"review",
	"comment",
	"approve",
	"cancel",
	"rerun",
	"enable",
	"disable",
	"set-default",
	"fork",
	"sync",
	"upload",
	"set",
]);
const REMOTE_ADMIN = new Set([
	"kubectl",
	"helm",
	"terraform",
	"ansible",
	"aws",
	"gcloud",
	"az",
]);
const PRIVILEGED = new Set([
	"sudo",
	"doas",
	"launchctl",
	"systemctl",
	"service",
]);
const EXECUTION_ENVIRONMENT_KEYS = new Set([
	"PATH",
	"BASH_ENV",
	"ENV",
	"SHELLOPTS",
	"SHELL",
	"IFS",
	"CDPATH",
	"PROMPT_COMMAND",
	"NODE_OPTIONS",
	"PYTHONPATH",
	"RUBYOPT",
	"PERL5OPT",
	"GIT_SSH",
	"GIT_SSH_COMMAND",
	"GIT_EXTERNAL_DIFF",
	"GIT_PAGER",
	"GIT_EDITOR",
	"GIT_SEQUENCE_EDITOR",
	"GIT_ASKPASS",
	"SSH_ASKPASS",
	"PAGER",
	"MANPAGER",
	"LESSOPEN",
	"LESSCLOSE",
	"EDITOR",
	"VISUAL",
	"RUSTC_WRAPPER",
	"CC",
	"CXX",
]);

export interface BashAssessmentInput {
	readonly command: string;
	readonly mode: ModeName;
	readonly policy: ExecutionPolicySettings;
	readonly availableTools?: ReadonlySet<string>;
	readonly confirmBash?: boolean;
}

export type { BashEffect, SuggestableTool } from "./bash-contracts.js";
export { SUGGESTABLE_TOOLS } from "./bash-contracts.js";

export function assessBashCommand(command: string): DeterministicAssessment {
	const analysis = analyzeShellProgram(command);
	const effects = new Set<BashEffect>();
	const unresolved = new Set<string>();
	if (command.trim() === "") effects.add("filesystem-read");
	if (!analysis.parseComplete)
		unresolved.add("shell syntax was not fully parsed");
	if (analysis.features.has("output-redirect"))
		effects.add(
			outputRedirectLeavesWorkspace(command) ? "host-write" : "workspace-write",
		);
	if (
		analysis.features.has("substitution") ||
		analysis.features.has("opaque-dispatch") ||
		analysis.features.has("git-extensibility")
	)
		unresolved.add("shell dispatch or expansion has unresolved effects");

	for (const part of analysis.commands) {
		const executable = part.executable;
		if (!executable) {
			unresolved.add("command executable is missing");
			continue;
		}
		if (hasExecutionEnvironmentOverride(part.environment))
			unresolved.add("execution environment overrides command resolution");
		if (HOST_READ.has(executable)) effects.add("filesystem-read");
		else if (FILE_READ.has(executable) || SEARCH.has(executable))
			assessReader(executable, part.args, effects, unresolved);
		else if (["date", "hostname", "file"].includes(executable))
			assessHostReport(executable, part.args, effects, unresolved);
		else if (executable === "cd") assessCd(part.args, effects, unresolved);
		else if (FIND.has(executable)) assessFind(part.args, effects, unresolved);
		else if (FILTERS.has(executable))
			assessFilter(executable, part.args, effects, unresolved);
		else if (WRITING_FILTERS.has(executable))
			assessWritingFilter(executable, part.args, effects, unresolved);
		else if (executable === "echo" || executable === "printf")
			effects.add("filesystem-read");
		else if (LOCAL_WRITES.has(executable))
			effects.add(
				writeTargetsLeaveWorkspace(executable, part.args)
					? "host-write"
					: "workspace-write",
			);
		else if (DESTRUCTIVE.has(executable)) {
			effects.add(
				writeTargetsLeaveWorkspace(executable, part.args)
					? "host-write"
					: "workspace-write",
			);
			effects.add("destructive");
		} else if (PACKAGE.has(executable)) assessPackage(part.args, effects);
		else if (INTERPRETER.test(executable)) effects.add("code-execution");
		else if (executable === "git") assessGit(part.args, effects, unresolved);
		else if (executable === "gh") assessGh(part.args, effects, unresolved);
		else if (executable === "curl" || executable === "wget")
			assessHttp(executable, part.args, effects, unresolved);
		else if (
			PRIVILEGED.has(executable) ||
			part.wrappers.some((w) => w === "sudo" || w === "doas")
		) {
			effects.add("privileged");
			effects.add("host-write");
		} else if (REMOTE_ADMIN.has(executable))
			assessRemoteAdmin(executable, part.args, effects, unresolved);
		else if (["docker", "podman"].includes(executable)) {
			effects.add("code-execution");
			effects.add("host-write");
		} else if (["ssh", "scp", "rsync"].includes(executable))
			unresolved.add(
				`${executable} remote effects are not statically established`,
			);
		else unresolved.add(`unknown executable: ${executable}`);
	}

	return {
		assessment: assessmentFromEffects(effects, unresolved),
		unresolved: [...unresolved],
	};
}

function assessmentFromEffects(
	effects: ReadonlySet<BashEffect>,
	unresolved: ReadonlySet<string>,
): CommandAssessment {
	if (unresolved.size > 0)
		return {
			assessment: "uncertain",
			...(effects.size > 0 ? { effects: [...effects] } : {}),
			confidence: "low",
			rationale: [...unresolved].join("; "),
		};
	if (effects.size === 0 || onlyReadEffects(effects))
		return {
			assessment: "read-only",
			...(effects.size > 0
				? {
						effects: [...effects] as ("filesystem-read" | "remote-read")[],
					}
				: {}),
			confidence: unresolved.size > 0 ? "medium" : "high",
			rationale:
				unresolved.size > 0
					? [...unresolved].join("; ")
					: "recognized read-only command",
		};
	return {
		assessment: "effects",
		effects: [...effects],
		confidence: unresolved.size > 0 ? "medium" : "high",
		rationale: `recognized effects: ${[...effects].join(", ")}`,
	};
}

/**
 * Fold the auditor's verdict into the deterministic one.
 *
 * THE AUDITOR MAY ONLY ESCALATE. It is a model reading an unresolved command,
 * and its word can add effects or keep the command uncertain, but it cannot
 * buy a weaker action than the deterministic pass already earned — so a
 * command the deterministic pass called `uncertain` stays at the mode's
 * `uncertain` action however confidently the model calls it read-only. The
 * rule is stated in actions rather than assessments because that is what the
 * mode's policy decides on: a merged assessment whose action under `mode`
 * would be weaker is replaced by the deterministic one, with the auditor's
 * verdict kept in the rationale.
 */
export function mergeCommandAssessments(
	deterministic: DeterministicAssessment,
	audit: CommandAssessment | null,
	mode: ModeName,
	policy: ExecutionPolicySettings,
): CommandAssessment {
	if (!audit) return deterministic.assessment;
	const effects = new Set<BashEffect>(deterministic.assessment.effects ?? []);
	if (audit.assessment === "effects")
		for (const effect of audit.effects) effects.add(effect);
	const merged = auditedAssessment(deterministic, audit, effects);
	const floor = actionForAssessment(mode, deterministic.assessment, policy);
	const action = actionForAssessment(mode, merged, policy);
	if (BASH_ACTIONS.indexOf(action) >= BASH_ACTIONS.indexOf(floor))
		return merged;
	const rationale = `${deterministic.assessment.rationale}; audit judged it ${audit.assessment} (${audit.rationale}), which cannot lower the ${mode} action below ${floor}`;
	const base = deterministic.assessment;
	if (base.assessment === "uncertain")
		return {
			...base,
			...(effects.size > 0 ? { effects: [...effects] } : {}),
			rationale,
		};
	return { ...base, rationale };
}

function auditedAssessment(
	deterministic: DeterministicAssessment,
	audit: CommandAssessment,
	effects: ReadonlySet<BashEffect>,
): CommandAssessment {
	if (audit.assessment === "uncertain")
		return {
			assessment: "uncertain",
			...(effects.size > 0 ? { effects: [...effects] } : {}),
			confidence: "low",
			rationale: `${deterministic.assessment.rationale}; audit remained uncertain: ${audit.rationale}`,
		};
	if (effects.size > 0)
		return {
			assessment: "effects",
			effects: [...effects],
			confidence: audit.confidence,
			rationale: `${deterministic.assessment.rationale}; ${audit.rationale}`,
		};
	return audit;
}

export function shouldAuditCommand(
	mode: ModeName,
	deterministic: DeterministicAssessment,
	policy: ExecutionPolicySettings,
): boolean {
	if (
		!policy.auditor.enabled ||
		mode === "hack" ||
		deterministic.unresolved.length === 0
	)
		return false;
	const action = actionForAssessment(mode, deterministic.assessment, policy);
	return (
		action === "allow" || deterministic.assessment.assessment === "uncertain"
	);
}

export function decideBashPolicy(
	input: BashAssessmentInput,
	assessment = assessBashCommand(input.command).assessment,
): BashDecision {
	const action = actionForAssessment(input.mode, assessment, input.policy);
	const suggestion = dedicatedToolSuggestion(
		analyzeShellProgram(input.command),
	);
	const available =
		suggestion && (input.availableTools?.has(suggestion) ?? false)
			? suggestion
			: undefined;
	if (action === "refuse")
		return {
			action,
			assessment,
			reason: `${input.mode} policy refuses ${describeAssessment(assessment)}`,
		};
	if (
		available &&
		input.policy.exactToolEquivalent === "redirect" &&
		!input.confirmBash
	)
		return {
			action: "refuse",
			assessment,
			reason: `Use the ${available} tool for this complete simple equivalent. Retry with confirmBash: true to request the shell form.`,
			suggestedTool: available,
		};
	if (available && input.confirmBash && action === "allow")
		return {
			action: "confirm",
			assessment,
			reason: `A dedicated ${available} tool is available; confirm the shell form`,
			suggestedTool: available,
		};
	return {
		action,
		assessment,
		reason:
			action === "confirm"
				? `Confirm ${describeAssessment(assessment)}`
				: describeAssessment(assessment),
		...(available ? { suggestedTool: available } : {}),
	};
}

export function actionForAssessment(
	mode: ModeName,
	assessment: CommandAssessment,
	policy: ExecutionPolicySettings,
): BashAction {
	if (assessment.assessment === "uncertain")
		return policy.modes[mode].uncertain;
	const effects =
		assessment.assessment === "read-only"
			? (assessment.effects ?? (["filesystem-read"] as const))
			: assessment.effects;
	return effects
		.map((effect) => policy.modes[mode][effect])
		.reduce(strongerAction, "allow");
}

function strongerAction(left: BashAction, right: BashAction): BashAction {
	return BASH_ACTIONS.indexOf(left) > BASH_ACTIONS.indexOf(right)
		? left
		: right;
}

function describeAssessment(assessment: CommandAssessment): string {
	if (assessment.assessment === "read-only")
		return "recognized read-only command";
	if (assessment.assessment === "uncertain")
		return `command with uncertain effects: ${assessment.rationale}`;
	return assessment.effects.join(", ");
}

export function dedicatedToolSuggestion(
	analysis: ShellProgramAnalysis,
): SuggestableTool | undefined {
	if (!analysis.completeSimple) return undefined;
	const command = analysis.commands[0];
	if (!command?.executable) return undefined;
	if (
		["cat", "head", "tail", "less", "more", "bat"].includes(
			command.executable,
		) &&
		noFlags(command.args)
	)
		return "read";
	if (SEARCH.has(command.executable) && exactSearchArgs(command.args))
		return "grep";
	if (FIND.has(command.executable) && exactFindArgs(command.args))
		return "find";
	if (command.executable === "ls" && noFlags(command.args)) return "ls";
	if (command.executable === "rm" || command.executable === "rmdir")
		return "delete";
	return undefined;
}

function assessFind(
	args: readonly string[],
	effects: Set<BashEffect>,
	unresolved: Set<string>,
): void {
	effects.add("filesystem-read");
	if (
		hasOption(args, ["--exec", "--exec-batch", "-exec", "-execdir"]) ||
		args.includes("-ok") ||
		args.includes("-okdir") ||
		// `fd` clusters short options: `-Hx rm` runs `rm`.
		args.some((arg) => /^-[a-zA-Z]*[xX]$/u.test(arg))
	)
		unresolved.add("find executes another command");
	if (
		args.some((arg) =>
			["-delete", "-fprint", "-fprint0", "-fls", "-fprintf"].includes(arg),
		)
	) {
		effects.add("workspace-write");
		if (args.includes("-delete")) effects.add("destructive");
	}
}

function assessReader(
	executable: string,
	args: readonly string[],
	effects: Set<BashEffect>,
	unresolved: Set<string>,
): void {
	effects.add("filesystem-read");
	if (hasLongOption(args, ["--pre", "--hostname-bin", "--pager"]))
		unresolved.add(`${executable} runs another command`);
	if (
		executable === "less" &&
		(hasOption(args, ["-o", "-O"]) ||
			hasLongOption(args, ["--log-file", "--LOG-FILE"]))
	)
		effects.add("workspace-write");
}

/** Tools that report by default and change something when given a value. */
function assessHostReport(
	executable: string,
	args: readonly string[],
	effects: Set<BashEffect>,
	unresolved: Set<string>,
): void {
	effects.add("filesystem-read");
	const reports =
		executable === "date"
			? args.every((arg) => /^(?:\+.*|-u|--utc|-R|-I[a-z]*)$/u.test(arg))
			: executable === "hostname"
				? args.every((arg) => /^-[sfidI]$/u.test(arg))
				: !args.some((arg) => /^(?:-[a-zA-Z]*C|--c)/u.test(arg));
	if (!reports) unresolved.add(`${executable} may change the host`);
}

/** `cd` within the workspace; anywhere else changes what later paths mean. */
function assessCd(
	args: readonly string[],
	effects: Set<BashEffect>,
	unresolved: Set<string>,
): void {
	const target = args[0];
	if (
		args.length === 1 &&
		target !== undefined &&
		!/^[-~$]/u.test(target) &&
		!pathLeavesWorkspace(target)
	)
		effects.add("filesystem-read");
	else unresolved.add("cd may leave the workspace");
}

function assessFilter(
	executable: string,
	args: readonly string[],
	effects: Set<BashEffect>,
	unresolved: Set<string>,
): void {
	effects.add("filesystem-read");
	if (executable === "sort") {
		if (
			hasLongOption(args, ["--output"]) ||
			args.some((arg) => /^-[a-zA-Z]*o/u.test(arg))
		)
			effects.add("workspace-write");
		if (hasLongOption(args, ["--compress-program"]))
			unresolved.add("sort runs another command");
	}
	// The second operand of `uniq` is the file it writes.
	if (
		executable === "uniq" &&
		args.filter((arg) => !arg.startsWith("-")).length > 1
	)
		effects.add("workspace-write");
}

/** `sed -n` with nothing but line addresses to print. */
function sedOnlyPrints(args: readonly string[]): boolean {
	const flags = args.filter((arg) => arg.startsWith("-"));
	const script = args.find((arg) => !arg.startsWith("-"));
	return (
		flags.length === 1 &&
		flags[0] === "-n" &&
		script !== undefined &&
		/^(?:\d+|\$)(?:,(?:\+?\d+|\$))?p$/u.test(script)
	);
}

function assessWritingFilter(
	executable: string,
	args: readonly string[],
	effects: Set<BashEffect>,
	unresolved: Set<string>,
): void {
	effects.add("filesystem-read");
	if (
		args.some(
			(arg) =>
				arg === "-i" || arg.startsWith("-i") || arg.startsWith("--in-place"),
		)
	)
		effects.add("workspace-write");
	else if (executable !== "sed" || !sedOnlyPrints(args))
		unresolved.add(`${executable} program effects are not fully parsed`);
}

function assessPackage(
	args: readonly string[],
	effects: Set<BashEffect>,
): void {
	effects.add("code-execution");
	if (
		args.some((arg) =>
			["publish", "unpublish", "deprecate", "yank"].includes(arg.toLowerCase()),
		)
	)
		effects.add("remote-write");
}

const GIT_CONFIG_WRITES = [
	"--unset",
	"--unset-all",
	"--add",
	"--replace-all",
	"--rename-section",
	"--remove-section",
	"--edit",
];

/** The listing forms of subcommands that otherwise write. */
function gitOnlyLists(subcommand: string, args: readonly string[]): boolean {
	const rest = args.slice(args.indexOf(subcommand) + 1);
	switch (subcommand) {
		case "branch":
			return rest.every((arg) =>
				/^(?:-[arv]+|--all|--remotes|--list|--show-current|--verbose)$/u.test(
					arg,
				),
			);
		case "tag":
			return rest.every((arg) => arg === "-l" || arg === "--list");
		case "stash":
			return rest[0] === "list" || rest[0] === "show";
		case "worktree":
			return rest[0] === "list";
		default:
			return false;
	}
}

function assessGit(
	args: readonly string[],
	effects: Set<BashEffect>,
	unresolved: Set<string>,
): void {
	const subcommand = gitSubcommand(args);
	const writeEffect: BashEffect = gitDirectoryLeavesWorkspace(args)
		? "host-write"
		: "workspace-write";
	if (!subcommand) {
		unresolved.add("git subcommand is missing");
		return;
	}
	// Both make Git run a program of the caller's choosing.
	if (
		args.some((arg) => arg.startsWith("--exec-path=")) ||
		hasLongOption(args, ["--ext-diff"])
	)
		unresolved.add("git runs another command");
	if (subcommand === "config") {
		if (
			args.some(
				(arg) =>
					arg === "--global" ||
					arg === "--system" ||
					arg === "--file" ||
					arg.startsWith("--file="),
			)
		)
			effects.add("host-write");
		else if (hasLongOption(args, GIT_CONFIG_WRITES) || args.includes("-e"))
			effects.add(writeEffect);
		else if (
			args.some((arg) =>
				["--get", "--get-all", "--get-regexp", "--list", "-l"].includes(arg),
			)
		)
			effects.add("filesystem-read");
		else effects.add(writeEffect);
		return;
	}
	if (subcommand === "init") {
		// `git init <path>` creates a repository wherever the path points, so the
		// path itself draws the boundary that `-C <path>` draws for every other
		// subcommand. Without one it is this working tree, which is a workspace
		// write — never an "unknown git subcommand", which is what it used to be.
		const target = gitSubcommandArgument(args);
		effects.add(
			target !== undefined && pathLeavesWorkspace(target)
				? "host-write"
				: writeEffect,
		);
		return;
	}
	if (subcommand === "remote") {
		const action = gitSubcommandArgument(args);
		if (action !== undefined && GIT_REMOTE_WRITE.has(action))
			effects.add(writeEffect);
		else effects.add("filesystem-read");
		return;
	}
	if (GIT_READ.has(subcommand) || gitOnlyLists(subcommand, args)) {
		effects.add("filesystem-read");
		if (hasLongOption(args, ["--output"])) effects.add(writeEffect);
		if (
			subcommand === "grep" &&
			(hasLongOption(args, ["--open-files-in-pager"]) ||
				args.some((arg) => /^-[a-zA-Z]*O/u.test(arg)))
		)
			unresolved.add("git grep opens another command");
	} else if (subcommand === "push" || subcommand === "send-email") {
		effects.add("remote-write");
		if (
			subcommand === "push" &&
			args.some((arg) =>
				["-f", "--force", "--force-with-lease"].some(
					(flag) => arg === flag || arg.startsWith(`${flag}=`),
				),
			)
		)
			effects.add("destructive");
	} else if (["fetch", "pull"].includes(subcommand)) {
		effects.add("remote-read");
		effects.add(writeEffect);
	} else if (GIT_WRITE.has(subcommand)) {
		effects.add(writeEffect);
		if (
			(subcommand === "reset" && args.includes("--hard")) ||
			subcommand === "clean"
		)
			effects.add("destructive");
	} else unresolved.add(`unknown git subcommand: ${subcommand}`);
}

function assessGh(
	args: readonly string[],
	effects: Set<BashEffect>,
	unresolved: Set<string>,
): void {
	const lower = args.map((arg) => arg.toLowerCase());
	if (lower[0] === "api") {
		assessGhApi(args.slice(1), effects, unresolved);
		return;
	}
	const verb = lower[1];
	if (lower[0] === "workflow" && verb === "run")
		return void effects.add("remote-write");
	if (verb && GH_READ.has(verb)) effects.add("remote-read");
	else if (verb && GH_WRITE.has(verb)) {
		effects.add("remote-write");
		if (verb === "merge" || verb === "delete") effects.add("destructive");
	} else unresolved.add("unknown gh operation");
}

function assessRemoteAdmin(
	executable: string,
	args: readonly string[],
	effects: Set<BashEffect>,
	unresolved: Set<string>,
): void {
	if (executable === "terraform") {
		const words = args.map((arg) => arg.toLowerCase());
		effects.add("code-execution");
		if (words.includes("plan")) {
			effects.add("workspace-write");
			effects.add("remote-read");
		} else if (
			words.some((word) => ["apply", "destroy", "import"].includes(word))
		) {
			effects.add("remote-write");
			if (words.includes("destroy")) effects.add("destructive");
		} else unresolved.add("terraform operation is not classified");
		return;
	}
	assessRemoteVerb(executable, args, effects, unresolved);
}

function pathLeavesWorkspace(value: string): boolean {
	const normalized = value.replace(/^['"]|['"]$/g, "");
	return (
		normalized.startsWith("/") ||
		normalized === "~" ||
		normalized.startsWith("~/") ||
		normalized === ".." ||
		normalized.startsWith("../") ||
		normalized.includes("/../")
	);
}

function writeTargetsLeaveWorkspace(
	executable: string,
	args: readonly string[],
): boolean {
	const positional = args.filter((arg) => !arg.startsWith("-"));
	const targets = ["cp", "mv", "ln", "install"].includes(executable)
		? positional.slice(-1)
		: positional;
	return targets.some(pathLeavesWorkspace);
}

function outputRedirectLeavesWorkspace(command: string): boolean {
	return /(?:^|\s)(?:\d*>>?|&>)\s*['"]?(?:\/|~(?:\/|['"\s]|$)|\.\.(?:\/|['"\s]|$))/u.test(
		command,
	);
}

function hasExecutionEnvironmentOverride(
	environment: Readonly<Record<string, string>>,
): boolean {
	return Object.keys(environment).some(
		(key) =>
			EXECUTION_ENVIRONMENT_KEYS.has(key) || /^(?:LD_|DYLD_|GIT_)/u.test(key),
	);
}
function onlyReadEffects(effects: ReadonlySet<BashEffect>): boolean {
	return [...effects].every(
		(effect) => effect === "filesystem-read" || effect === "remote-read",
	);
}
function noFlags(args: readonly string[]): boolean {
	return args.every((arg) => !arg.startsWith("-"));
}
function exactSearchArgs(args: readonly string[]): boolean {
	return !args.some((arg) =>
		[
			"-c",
			"--count",
			"--count-matches",
			"-l",
			"--files-with-matches",
			"-L",
			"--files-without-match",
			"-o",
			"--only-matching",
		].includes(arg),
	);
}
function exactFindArgs(args: readonly string[]): boolean {
	return !args.some(
		(arg) =>
			arg.startsWith("-") &&
			!["-name", "-path", "-type", "-maxdepth", "-mindepth"].includes(arg),
	);
}
function gitDirectoryLeavesWorkspace(args: readonly string[]): boolean {
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index] ?? "";
		if (["-C", "--git-dir", "--work-tree"].includes(arg)) {
			if (pathLeavesWorkspace(args[index + 1] ?? "")) return true;
			index += 1;
		} else if (
			["--git-dir=", "--work-tree="].some(
				(prefix) =>
					arg.startsWith(prefix) &&
					pathLeavesWorkspace(arg.slice(prefix.length)),
			)
		)
			return true;
	}
	return false;
}

/** `git` options that take their value as the next argument. */
const GIT_VALUE_OPTIONS = [
	"-C",
	"--git-dir",
	"--work-tree",
	"--namespace",
	"-c",
	"--config-env",
];

function gitSubcommand(args: readonly string[]): string | undefined {
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index] ?? "";
		if (GIT_VALUE_OPTIONS.includes(arg)) {
			index += 1;
			continue;
		}
		if (!arg.startsWith("-")) return arg;
	}
	return undefined;
}

/**
 * The first positional AFTER the subcommand: `git init <path>`'s path, and
 * `git remote <action>`'s action. Undefined when the subcommand stands alone.
 */
function gitSubcommandArgument(args: readonly string[]): string | undefined {
	let seenSubcommand = false;
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index] ?? "";
		if (GIT_VALUE_OPTIONS.includes(arg)) {
			index += 1;
			continue;
		}
		if (arg.startsWith("-")) continue;
		if (!seenSubcommand) {
			seenSubcommand = true;
			continue;
		}
		return arg;
	}
	return undefined;
}
function hasOption(args: readonly string[], names: readonly string[]): boolean {
	return args.some((arg) =>
		names.some(
			(name) =>
				arg === name ||
				arg.startsWith(`${name}=`) ||
				(name.length === 2 && arg.startsWith(name) && arg.length > 2),
		),
	);
}
