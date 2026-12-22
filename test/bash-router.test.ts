import { describe, expect, it } from "vitest";
import {
	actionForAssessment,
	assessBashCommand,
	decideBashPolicy,
	dedicatedToolSuggestion,
	mergeCommandAssessments,
	shouldAuditCommand,
} from "../packages/maestro/src/bash-policy.js";
import { DEFAULT_EXECUTION_POLICY } from "../packages/maestro/src/execution-policy.js";
import { analyzeShellProgram } from "../packages/maestro/src/shell-program.js";

const effects = (command: string) => {
	const assessment = assessBashCommand(command).assessment;
	return assessment.effects ?? [];
};

describe("deterministic bash effects", () => {
	it.each([
		["git status --short", ["filesystem-read"]],
		["rg TODO src", ["filesystem-read"]],
		["touch marker", ["workspace-write"]],
		["touch /tmp/marker", ["host-write"]],
		["echo hi > notes.txt", ["workspace-write", "filesystem-read"]],
		["echo hi > /tmp/notes.txt", ["host-write", "filesystem-read"]],
		["cp /tmp/source ./dest", ["workspace-write"]],
		["git add src/a.ts", ["workspace-write"]],
		["git commit -m fix", ["workspace-write"]],
		["git -C /tmp/repo commit -m fix", ["host-write"]],
		["git reset --hard HEAD~1", ["workspace-write", "destructive"]],
		["git config --global user.email x", ["host-write"]],
		// `git init <path>` creates a repository wherever the path points, so the
		// path draws the same boundary `-C <path>` draws for everything else.
		["git init", ["workspace-write"]],
		["git init scratch", ["workspace-write"]],
		["git init --bare scratch.git", ["workspace-write"]],
		["git init /tmp/scratch", ["host-write"]],
		["git init ../scratch", ["host-write"]],
		["git -C /tmp/parent init scratch", ["host-write"]],
		// One word after `remote` separates listing the remotes from repointing
		// `origin`.
		["git remote add origin git@github.com:o/r.git", ["workspace-write"]],
		[
			"git remote set-url origin https://example.com/r.git",
			["workspace-write"],
		],
		["git remote remove origin", ["workspace-write"]],
		["git remote rename origin upstream", ["workspace-write"]],
		["git -C /tmp/repo remote add origin /tmp/r.git", ["host-write"]],
		["git remote", ["filesystem-read"]],
		["git remote -v", ["filesystem-read"]],
		["git remote show origin", ["filesystem-read"]],
		["git remote get-url origin", ["filesystem-read"]],
		["git push", ["remote-write"]],
		["npm test", ["code-execution"]],
		["kubectl get pods", ["remote-read"]],
		["kubectl apply -f deploy.yml", ["remote-write"]],
		["rm -rf dist", ["workspace-write", "destructive"]],
	])("classifies %s", (command, expected) => {
		expect(effects(command)).toEqual(expected);
	});

	it("accumulates effects across compound commands", () => {
		expect(effects("git status && touch marker")).toEqual([
			"filesystem-read",
			"workspace-write",
		]);
	});

	it.each([
		"git init /tmp/scratch",
		"git remote add origin git@github.com:o/r.git",
	])("resolves %s rather than calling the subcommand unknown", (command) => {
		const result = assessBashCommand(command);
		expect([...result.unresolved]).toEqual([]);
		expect(result.assessment.assessment).not.toBe("uncertain");
	});

	it("marks unknown executables unresolved instead of guessing read-only", () => {
		const result = assessBashCommand("acme status");
		expect(result.assessment.assessment).toBe("uncertain");
		expect(result.unresolved).toContain("unknown executable: acme");
	});

	it.each([
		"GIT_SSH_COMMAND='ssh -i key' git fetch",
		"GIT_EXTERNAL_DIFF=helper git diff",
		"GIT_PAGER=helper git log",
		"GIT_EDITOR=helper git commit",
		"PAGER=helper git log",
		"LESSOPEN=helper less file",
	])(
		"marks execution-affecting environment prefix unresolved: %s",
		(command) => {
			const result = assessBashCommand(command);
			expect(result.unresolved).toContain(
				"execution environment overrides command resolution",
			);
		},
	);

	it("recognizes remote reads without treating them as local filesystem reads", () => {
		expect(assessBashCommand("kubectl get pods").assessment).toMatchObject({
			assessment: "read-only",
		});
	});
});

describe("plan mode", () => {
	const inPlan = (command: string) =>
		decideBashPolicy({
			command,
			mode: "plan",
			policy: DEFAULT_EXECUTION_POLICY,
		}).action;

	it.each([
		// Quoting that hides a command from a naive reader.
		'ls "`touch x`"',
		"ls # don't\ntouch x # '",
		"ls $'\\'' ; touch x ; echo '",
		"env -S 'touch x'",
		// Options that write or run something, on tools that otherwise read.
		"find . -ok touch x ;",
		"find . -okdir touch x ;",
		"fd -Hx touch",
		"sort -o out in",
		"sort -uo out in",
		"sort --outp=out in",
		"uniq in out",
		"rg --pre ./run x",
		"less -o log file",
		"date -s 2020-01-01",
		"hostname other",
		"git diff --output=x",
		"git diff --outp=x",
		"git log --ext-diff",
		"git grep -O./run x",
		"git grep -lO./run x",
		"git --exec-path=. status",
		"git config -l --unset user.name",
		"GIT_TRACE2_EVENT=trace git status",
		"git branch new",
		"git branch -D old",
		"git tag v1",
		"git stash",
		"sed -n 'w out' in",
		"sed -n 1,5p -i in",
		"cd / && ls",
		"curl -sXPOST https://example.com",
		"curl -sd a=b https://example.com",
		"curl -so out https://example.com",
		"curl -K config https://example.com",
		"wget https://example.com",
		"wget -qO- --post-data=x https://example.com",
		"gh api -iX DELETE repos/o/r",
		"gh api -XDELETE repos/o/r",
		// A resource named like a read.
		"kubectl delete pod list",
		"helm uninstall x --namespace get",
		"az group delete --name show",
		"aws ec2 terminate-instances --instance-ids get",
		"gcloud compute ssh get",
		"aws logs delete-log-group --log-group-name x",
		"aws --ca-bundle list ec2 terminate-instances",
		"aws s3api get-object --bucket b --key k out",
		"curl -s -w '%output{x}hi' https://example.com",
		"echo x > file",
		"ls 2> file",
		"ls > /dev/nullx",
	])("refuses %j", (command) => {
		expect(inPlan(command)).toBe("refuse");
	});

	it.each([
		"cat f 2>/dev/null",
		"ls missing 2>&1",
		"ls >/dev/null 2>&1",
		"ls &>/dev/null",
		"git status 2>&1 | head -5",
		"cd src && ls",
		"sed -n 1,5p f",
		"sed -n '$p' f",
		"git branch",
		"git branch -vv --all",
		"git branch --show-current",
		"git tag --list",
		"git stash list",
		"git worktree list",
		"git config --get user.name",
		"git log --oneline # what's new",
		"date -u +%F",
		"sort -u in",
		"uniq -c in",
		"curl -sSfL https://example.com",
		"curl -s -o /dev/null -w '%{http_code}' https://example.com",
		"wget -qO- https://example.com",
		"gh api repos/o/r --jq .name",
		"kubectl -n web get pods",
		"aws ec2 describe-instances",
		"aws logs describe-log-groups",
		"az group list",
		"gcloud run services list",
		"helm list",
	])("allows %j", (command) => {
		expect(inPlan(command)).toBe("allow");
	});
});

describe("mode policy", () => {
	it("refuses recognized writes and code execution in plan", () => {
		for (const command of ["touch marker", "git commit -m x", "npm test"])
			expect(
				decideBashPolicy({
					command,
					mode: "plan",
					policy: DEFAULT_EXECUTION_POLICY,
				}).action,
			).toBe("refuse");
	});

	it("allows ordinary local work and confirms remote writes in auto", () => {
		expect(
			decideBashPolicy({
				command: "git commit -m x",
				mode: "auto",
				policy: DEFAULT_EXECUTION_POLICY,
			}).action,
		).toBe("allow");
		expect(
			decideBashPolicy({
				command: "git push",
				mode: "auto",
				policy: DEFAULT_EXECUTION_POLICY,
			}).action,
		).toBe("confirm");
	});

	it("uses the strongest configured action for multiple effects", () => {
		expect(
			actionForAssessment(
				"auto",
				{
					assessment: "effects",
					effects: ["workspace-write", "destructive"],
					confidence: "high",
					rationale: "test",
				},
				DEFAULT_EXECUTION_POLICY,
			),
		).toBe("confirm");
	});

	it("refuses unresolved read commands in plan when auditing is disabled", () => {
		const policy = {
			...DEFAULT_EXECUTION_POLICY,
			auditor: { ...DEFAULT_EXECUTION_POLICY.auditor, enabled: false },
		};
		const command = "find . -exec touch marker ;";
		expect(assessBashCommand(command).assessment.assessment).toBe("uncertain");
		expect(decideBashPolicy({ command, mode: "plan", policy }).action).toBe(
			"refuse",
		);
	});

	it("audits unresolved plan and auto commands, but not hack", () => {
		const unknown = assessBashCommand("acme status");
		expect(shouldAuditCommand("plan", unknown, DEFAULT_EXECUTION_POLICY)).toBe(
			true,
		);
		expect(shouldAuditCommand("auto", unknown, DEFAULT_EXECUTION_POLICY)).toBe(
			true,
		);
		expect(shouldAuditCommand("hack", unknown, DEFAULT_EXECUTION_POLICY)).toBe(
			false,
		);
	});
});

describe("assessment merging", () => {
	const policy = DEFAULT_EXECUTION_POLICY;
	const readOnly = {
		assessment: "read-only",
		confidence: "high",
		rationale: "acme status is read-only",
	} as const;

	it("never removes deterministic effects", () => {
		const deterministic = assessBashCommand("touch marker && acme status");
		const merged = mergeCommandAssessments(
			deterministic,
			readOnly,
			"plan",
			policy,
		);
		expect(merged).toMatchObject({
			assessment: "effects",
			effects: ["workspace-write"],
		});
		// In ask the same union would be an `allow`, below the `confirm` the
		// unresolved command earned — so the command stays uncertain, with the
		// established effect still named.
		const asked = mergeCommandAssessments(
			deterministic,
			readOnly,
			"ask",
			policy,
		);
		expect(asked).toMatchObject({
			assessment: "uncertain",
			effects: ["workspace-write"],
		});
		expect(actionForAssessment("ask", asked, policy)).toBe("confirm");
	});

	it("adds audited effects", () => {
		const deterministic = assessBashCommand("acme deploy");
		const merged = mergeCommandAssessments(
			deterministic,
			{
				assessment: "effects",
				effects: ["remote-write"],
				confidence: "high",
				rationale: "deploy changes remote state",
			},
			"auto",
			policy,
		);
		expect(merged).toMatchObject({
			assessment: "effects",
			effects: ["remote-write"],
		});
	});

	it("keeps established effects while uncertainty selects the fallback action", () => {
		const deterministic = assessBashCommand("git status && acme deploy");
		const merged = mergeCommandAssessments(
			deterministic,
			{
				assessment: "uncertain",
				confidence: "low",
				rationale: "unknown acme behavior",
			},
			"auto",
			policy,
		);
		expect(merged).toMatchObject({
			assessment: "uncertain",
			effects: ["filesystem-read"],
		});
		expect(actionForAssessment("auto", merged, policy)).toBe("confirm");
	});

	// The auditor is a model. Its word may make a command stricter; it may not
	// turn an unresolved command into an allowed one.
	it.each(["plan", "ask", "auto"] as const)(
		"does not let a read-only audit allow an uncertain command in %s",
		(mode) => {
			const deterministic = assessBashCommand("acme status");
			expect(deterministic.assessment.assessment).toBe("uncertain");
			const merged = mergeCommandAssessments(
				deterministic,
				readOnly,
				mode,
				policy,
			);
			expect(merged.assessment).toBe("uncertain");
			expect(merged.rationale).toContain("acme status is read-only");
			expect(actionForAssessment(mode, merged, policy)).toBe(
				policy.modes[mode].uncertain,
			);
			expect(actionForAssessment(mode, merged, policy)).not.toBe("allow");
			expect(
				decideBashPolicy({ command: "acme status", mode, policy }, merged)
					.action,
			).not.toBe("allow");
		},
	);

	it("does not let an audit of harmless effects lower an uncertain command", () => {
		const deterministic = assessBashCommand("acme sync");
		const merged = mergeCommandAssessments(
			deterministic,
			{
				assessment: "effects",
				effects: ["workspace-write"],
				confidence: "high",
				rationale: "writes a cache file",
			},
			"ask",
			policy,
		);
		expect(merged).toMatchObject({
			assessment: "uncertain",
			effects: ["workspace-write"],
		});
		expect(actionForAssessment("ask", merged, policy)).toBe("confirm");
	});

	it("escalates when the audit finds a stricter effect than the deterministic verdict", () => {
		const deterministic = assessBashCommand("git status");
		expect(actionForAssessment("ask", deterministic.assessment, policy)).toBe(
			"allow",
		);
		const merged = mergeCommandAssessments(
			deterministic,
			{
				assessment: "effects",
				effects: ["workspace-write", "destructive"],
				confidence: "high",
				rationale: "hook rewrites the index",
			},
			"ask",
			policy,
		);
		expect(merged).toMatchObject({
			assessment: "effects",
			effects: ["filesystem-read", "workspace-write", "destructive"],
		});
		expect(actionForAssessment("ask", merged, policy)).toBe("confirm");
		expect(actionForAssessment("plan", merged, policy)).toBe("refuse");
	});

	it("escalates an uncertain command when the policy ranks the audited effect higher", () => {
		const custom = {
			...policy,
			modes: {
				...policy.modes,
				plan: { ...policy.modes.plan, uncertain: "confirm" },
			},
		} as const;
		const merged = mergeCommandAssessments(
			assessBashCommand("acme purge"),
			{
				assessment: "effects",
				effects: ["destructive"],
				confidence: "high",
				rationale: "purge deletes data",
			},
			"plan",
			custom,
		);
		expect(actionForAssessment("plan", merged, custom)).toBe("refuse");
	});
});

describe("exact native-tool equivalents", () => {
	it.each([
		["cat README.md", "read"],
		["rg TODO src", "grep"],
		["find src -name '*.ts'", "find"],
		["ls packages", "ls"],
		["rm -rf dist", "delete"],
	])("maps %s to %s", (command, tool) => {
		expect(dedicatedToolSuggestion(analyzeShellProgram(command))).toBe(tool);
	});

	it("never splits compound shell automation", () => {
		expect(
			dedicatedToolSuggestion(analyzeShellProgram("cat a && cat b")),
		).toBeUndefined();
	});

	it("only steers to an available tool and allows confirmed shell bypass", () => {
		const base = {
			command: "cat README.md",
			mode: "auto" as const,
			policy: DEFAULT_EXECUTION_POLICY,
			availableTools: new Set(["read"]),
		};
		expect(decideBashPolicy(base)).toMatchObject({
			action: "refuse",
			suggestedTool: "read",
		});
		expect(decideBashPolicy({ ...base, confirmBash: true }).action).toBe(
			"confirm",
		);
	});
});
