import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { assessBashCommand } from "../packages/maestro/src/bash-policy.js";
import {
	buildCommandAuditPrompt,
	buildCommandClassifierContext,
	type ClassifierResult,
	COMMAND_AUDITOR_SYSTEM_PROMPT,
	createCommandAuditor,
	interpretClassifierResult,
	parseCommandAuditResponse,
	parseCommandAuditTurn,
	runCommandProbe,
	selectClassifierModel,
	validCommandProbe,
} from "../packages/maestro/src/command-auditor.js";
import { DEFAULT_EXECUTION_POLICY } from "../packages/maestro/src/execution-policy.js";
import { analyzeShellProgram } from "../packages/maestro/src/shell-program.js";

describe("command auditor prompt", () => {
	it("separates effect assessment from mode policy", () => {
		expect(COMMAND_AUDITOR_SYSTEM_PROMPT).toContain(
			"Do not decide whether a command should run",
		);
		expect(COMMAND_AUDITOR_SYSTEM_PROMPT).toContain(
			"must never remove or downgrade",
		);
		expect(COMMAND_AUDITOR_SYSTEM_PROMPT).toContain("acme --help");
		expect(COMMAND_AUDITOR_SYSTEM_PROMPT).toContain(
			"Do not generalize that exception",
		);
		expect(COMMAND_AUDITOR_SYSTEM_PROMPT).toContain("acme status");
	});

	it("treats intent as context rather than authority", () => {
		const command = "git reset --hard HEAD~1";
		const prompt = buildCommandAuditPrompt({
			command,
			intent: "Inspect the previous commit",
			deterministic: assessBashCommand(command),
			analysis: analyzeShellProgram(command),
			probeCwd: "/repo",
			repository: { name: "repo", cwd: "." },
		});
		expect(prompt).toContain("Inspect the previous commit");
		expect(prompt).toContain("destructive");
	});
});

describe("bounded command probes", () => {
	it("parses a probe only when the current pass permits one", () => {
		const text =
			'{"assessment":"probe","argv":["acme","deploy","--help"],"rationale":"inspect deploy semantics"}';
		expect(parseCommandAuditTurn(text, true)).toMatchObject({
			assessment: "probe",
			argv: ["acme", "deploy", "--help"],
		});
		expect(parseCommandAuditTurn(text, false)).toBeNull();
	});

	it.each([
		[["acme", "--help"], true],
		[["acme", "--version"], true],
		[["acme", "deploy", "--help"], true],
		[["acme", "help", "deploy"], true],
		[["other", "--help"], false],
		[["acme", "deploy"], false],
		[["acme", "--delete"], false],
	])("validates probe argv %j", (argv, expected) => {
		expect(
			validCommandProbe(
				{ assessment: "probe", argv, rationale: "test" },
				analyzeShellProgram("acme deploy --target prod"),
			),
		).toBe(expected);
	});

	it("rejects shell structure and explicit repository-local executables", () => {
		for (const command of ["acme deploy && true", "./acme deploy"])
			expect(
				validCommandProbe(
					{
						assessment: "probe",
						argv: [command.startsWith("./") ? "./acme" : "acme", "--help"],
						rationale: "test",
					},
					analyzeShellProgram(command),
				),
			).toBe(false);
	});

	it("rejects a bare PATH executable that resolves inside the workspace", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "maestro-local-probe-"));
		const executable = join(cwd, "acme");
		writeFileSync(executable, "#!/bin/sh\necho help\n");
		chmodSync(executable, 0o755);
		const previous = process.env.PATH;
		process.env.PATH = `${cwd}:${previous ?? ""}`;
		try {
			await expect(
				runCommandProbe(
					{
						assessment: "probe",
						argv: ["acme", "--help"],
						rationale: "inspect help",
					},
					cwd,
				),
			).rejects.toThrow("resolves inside the workspace");
		} finally {
			if (previous === undefined) delete process.env.PATH;
			else process.env.PATH = previous;
			rmSync(cwd, { recursive: true, force: true });
		}
	});
});

describe("auditor probe loop", () => {
	it("permits distinct probes until a final assessment", async () => {
		const responses = [
			'{"assessment":"probe","argv":["acme","--version"],"rationale":"identify version"}',
			'{"assessment":"probe","argv":["acme","status","--help"],"rationale":"inspect status"}',
			'{"assessment":"read-only","effects":["remote-read"],"confidence":"high","rationale":"status only reads"}',
		];
		const complete = vi.fn(async () => {
			const text = responses.shift() ?? "";
			return {
				role: "assistant",
				content: [{ type: "text", text }],
				stopReason: "stop",
				usage: {},
				timestamp: Date.now(),
			} as unknown as Awaited<
				ReturnType<ExtensionContext["modelRegistry"]["complete"]>
			>;
		});
		const model = {
			provider: "test",
			id: "auditor",
			api: "openai-completions",
			maxTokens: 100_000,
		} as Model<Api>;
		const ctx = {
			modelRegistry: {
				find: () => model,
				complete,
			},
		} as unknown as ExtensionContext;
		const runProbe = vi.fn(async (request: { argv: readonly string[] }) => ({
			argv: request.argv,
			exitCode: 0,
			stdout: "help",
			stderr: "",
			truncated: false,
		}));
		const command = "acme status";
		const outcome = await createCommandAuditor(
			ctx,
			{
				...DEFAULT_EXECUTION_POLICY.auditor,
				model: "test/auditor",
			},
			{ runProbe },
		)({
			command,
			intent: "Inspect status",
			deterministic: assessBashCommand(command),
			analysis: analyzeShellProgram(command),
			probeCwd: "/repo",
			repository: { name: "repo", cwd: "." },
		});

		expect(outcome).toMatchObject({
			assessment: { assessment: "read-only", effects: ["remote-read"] },
			modelId: "test/auditor",
			probes: 2,
		});
		expect(runProbe).toHaveBeenCalledTimes(2);
		expect(complete).toHaveBeenCalledTimes(3);
	});
});

describe("strict auditor response", () => {
	it.each([
		[
			'{"assessment":"read-only","confidence":"high","rationale":"status only"}',
			"read-only",
		],
		[
			'{"assessment":"effects","effects":["remote-write"],"confidence":"medium","rationale":"deploys"}',
			"effects",
		],
		[
			'{"assessment":"uncertain","confidence":"low","rationale":"unknown CLI"}',
			"uncertain",
		],
	])("parses %s", (text, assessment) => {
		expect(parseCommandAuditResponse(text)?.assessment).toBe(assessment);
	});

	it.each([
		"not json",
		'```json\n{"assessment":"read-only","confidence":"high","rationale":"x"}\n```',
		'{"assessment":"effects","effects":["unknown"],"confidence":"high","rationale":"x"}',
		'{"assessment":"uncertain","confidence":"high","rationale":"x"}',
		'{"assessment":"effects","effects":[],"confidence":"high","rationale":"x"}',
	])("rejects malformed or out-of-contract output", (text) => {
		expect(parseCommandAuditResponse(text)).toBeNull();
	});
});

function classifierResult(
	overrides: Partial<Record<string, number>> = {},
	stopReason: ClassifierResult["stopReason"] = "stop",
): ClassifierResult {
	const probs: Record<string, number> = {
		workspace_write: 0.01,
		host_write: 0.01,
		remote_write: 0.01,
		code_execution: 0.01,
		privileged: 0.01,
		destructive: 0.01,
		filesystem_read: 0.9,
		remote_read: 0.05,
		uncertain: 0.02,
		...overrides,
	};
	return {
		provider: "github-copilot",
		model: "gpt-6-luna-decisions",
		stopReason,
		answers: Object.fromEntries(
			Object.entries(probs).map(([key, probability]) => [
				key,
				{ type: "bool", probability },
			]),
		),
	};
}

describe("decision-model command auditing", () => {
	it("prefers github-copilot/gpt-6-luna-decisions over other available classifiers", async () => {
		const registry = {
			classify: vi.fn(),
			getAvailableOfType: async () => [
				{ provider: "github-copilot", id: "microsoft-decision-1" },
				{ provider: "github-copilot", id: "gpt-6-luna-decisions" },
			],
		};
		const chosen = await selectClassifierModel(
			registry,
			DEFAULT_EXECUTION_POLICY.auditor,
		);
		expect(chosen).toEqual({
			provider: "github-copilot",
			id: "gpt-6-luna-decisions",
		});
	});

	it("respects classifierModel: off, explicit classifierModel pins, and chat model pins", async () => {
		const registry = {
			classify: vi.fn(),
			findOfType: (_type: "classifier", provider: string, id: string) =>
				id === "microsoft-decision-1" ? { provider, id } : undefined,
			getAvailableOfType: async () => [
				{ provider: "github-copilot", id: "gpt-6-luna-decisions" },
			],
		};
		expect(
			await selectClassifierModel(registry, {
				...DEFAULT_EXECUTION_POLICY.auditor,
				classifierModel: "off",
			}),
		).toBeUndefined();
		expect(
			await selectClassifierModel(registry, {
				...DEFAULT_EXECUTION_POLICY.auditor,
				classifierModel: "github-copilot/microsoft-decision-1",
			}),
		).toEqual({ provider: "github-copilot", id: "microsoft-decision-1" });
		// A pinned chat model is not found as a classifier, so it routes to chat.
		expect(
			await selectClassifierModel(registry, {
				...DEFAULT_EXECUTION_POLICY.auditor,
				model: "github-copilot/gpt-6-luna",
			}),
		).toBeUndefined();
		// A pinned classifier model in `model` resolves as a classifier.
		expect(
			await selectClassifierModel(registry, {
				...DEFAULT_EXECUTION_POLICY.auditor,
				model: "github-copilot/microsoft-decision-1",
			}),
		).toEqual({ provider: "github-copilot", id: "microsoft-decision-1" });
	});

	it("interprets read-only, effectful, ambiguous, and error classifier outcomes conservatively", () => {
		const simple = analyzeShellProgram("acme status");
		const compound = analyzeShellProgram("acme status && echo done");

		expect(
			interpretClassifierResult(
				classifierResult({ filesystem_read: 0.2, remote_read: 0.92 }),
				simple,
			),
		).toMatchObject({
			kind: "assessment",
			assessment: {
				assessment: "read-only",
				effects: ["remote-read"],
				confidence: "high",
			},
		});

		expect(
			interpretClassifierResult(
				classifierResult({ remote_write: 0.88, destructive: 0.42 }),
				simple,
			),
		).toMatchObject({
			kind: "assessment",
			assessment: {
				assessment: "effects",
				effects: ["filesystem-read", "remote-write", "destructive"],
				confidence: "high",
			},
		});

		// Bare unknown CLI with uncertain probability escalates for `--help` probes.
		expect(
			interpretClassifierResult(classifierResult({ uncertain: 0.65 }), simple),
		).toMatchObject({ kind: "escalate-probe" });

		// Compound command cannot be probed, so ambiguity returns uncertain directly.
		expect(
			interpretClassifierResult(
				classifierResult({ workspace_write: 0.25 }),
				compound,
			),
		).toMatchObject({
			kind: "assessment",
			assessment: { assessment: "uncertain", confidence: "low" },
		});

		expect(
			interpretClassifierResult(classifierResult({}, "error"), simple),
		).toMatchObject({ kind: "error" });
	});

	it("uses modelRegistry.classify without calling complete() when the decision model settles directly", async () => {
		const classify = vi.fn(async () =>
			classifierResult({ remote_write: 0.91 }),
		);
		const complete = vi.fn();
		const ctx = {
			cwd: "/repo",
			isProjectTrusted: () => false,
			modelRegistry: {
				getAvailableOfType: async () => [
					{ provider: "github-copilot", id: "gpt-6-luna-decisions" },
				],
				classify,
				complete,
			},
		} as unknown as ExtensionContext;
		const command = "acme deploy --env prod";
		const input = {
			command,
			intent: "Deploy release",
			deterministic: assessBashCommand(command),
			analysis: analyzeShellProgram(command),
			probeCwd: "/repo",
			repository: { name: "repo", cwd: "." },
		};
		expect(buildCommandClassifierContext(input).state.command).toBe(command);

		const outcome = await createCommandAuditor(
			ctx,
			DEFAULT_EXECUTION_POLICY.auditor,
		)(input);
		expect(outcome).toMatchObject({
			assessment: {
				assessment: "effects",
				effects: ["filesystem-read", "remote-write"],
				confidence: "high",
			},
			modelId: "github-copilot/gpt-6-luna-decisions",
			probes: 0,
		});
		expect(classify).toHaveBeenCalledTimes(1);
		expect(complete).not.toHaveBeenCalled();
	});

	it("escalates to the chat auditor probe loop when a decision model marks a bare CLI uncertain", async () => {
		const classify = vi.fn(async () => classifierResult({ uncertain: 0.8 }));
		const complete = vi.fn(async () => ({
			role: "assistant",
			content: [
				{
					type: "text",
					text: '{"assessment":"read-only","effects":["remote-read"],"confidence":"high","rationale":"documented read"}',
				},
			],
			stopReason: "stop",
			usage: {},
			timestamp: Date.now(),
		}));
		const chatModel = {
			provider: "test",
			id: "fast-chat",
			api: "openai-completions",
			maxTokens: 50_000,
		} as Model<Api>;
		const ctx = {
			cwd: "/repo",
			isProjectTrusted: () => false,
			modelRegistry: {
				find: () => chatModel,
				findOfType: () => ({
					provider: "github-copilot",
					id: "gpt-6-luna-decisions",
				}),
				classify,
				complete,
			},
		} as unknown as ExtensionContext;
		const command = "acme inspect";
		const outcome = await createCommandAuditor(ctx, {
			...DEFAULT_EXECUTION_POLICY.auditor,
			classifierModel: "github-copilot/gpt-6-luna-decisions",
			model: "test/fast-chat",
		})({
			command,
			deterministic: assessBashCommand(command),
			analysis: analyzeShellProgram(command),
			probeCwd: "/repo",
			repository: { name: "repo", cwd: "." },
		});

		expect(classify).toHaveBeenCalledTimes(1);
		expect(complete).toHaveBeenCalledTimes(1);
		expect(outcome).toMatchObject({
			assessment: { assessment: "read-only", effects: ["remote-read"] },
			modelId: "test/fast-chat",
			probes: 0,
		});
	});
});
