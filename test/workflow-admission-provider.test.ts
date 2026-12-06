import type {
	EventBus,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import type { ClassifierResult } from "../packages/maestro/src/command-auditor.js";
import type { ModeName } from "../packages/maestro/src/mode.js";
import {
	createMaestroDynamicAdmissionPort,
	DUPLICATE_ADMISSION_REFUSAL,
	DYNAMIC_SOURCE_ADMISSION_REQUEST_CHANNEL,
	DYNAMIC_SOURCE_ADMISSION_REQUEST_SCHEMA,
	type DynamicSourceAdmissionRequest,
	deterministicAdmissionRefusal,
	extractImportSpecifiers,
	interpretDynamicAdmissionResult,
	registerDynamicSourceAdmissionFor,
} from "../packages/maestro/src/workflow-admission-provider.js";

function fakeBus(): EventBus {
	const handlers = new Map<string, Set<(data: unknown) => void>>();
	return {
		emit(channel: string, data: unknown) {
			for (const handler of [...(handlers.get(channel) ?? [])]) handler(data);
		},
		on(channel: string, handler: (data: unknown) => void) {
			const set = handlers.get(channel) ?? new Set();
			set.add(handler);
			handlers.set(channel, set);
			return () => {
				set.delete(handler);
			};
		},
	} as EventBus;
}

function makeRequest(
	overrides: {
		workspace?: "read-only" | "worktree";
		omitNeeds?: boolean;
		cost?: number;
		timeoutMs?: number;
		source?: string;
	} = {},
): DynamicSourceAdmissionRequest {
	const source =
		overrides.source ??
		`import { defineWorkflow } from "@vegardx/pi-workflow";
import { Type } from "typebox";
export default defineWorkflow({ /* stub */ });`;
	return {
		source,
		proposal: {
			ref: `dynamic:${"a".repeat(64)}`,
			manifest: {
				meta: {
					name: "smoke",
					description: "Read-only smoke test",
					version: 1,
					budget: {
						cost: overrides.cost ?? 5,
						childRuntimeMs: 600_000,
					},
					timeoutMs: overrides.timeoutMs ?? 600_000,
					...(overrides.omitNeeds
						? {}
						: {
								needs: {
									workspace: overrides.workspace ?? "read-only",
									modelRouting: true,
								},
							}),
				},
			},
		},
	};
}

function decisionResult(
	overrides: Partial<
		Record<"user_requested" | "proportional" | "suspicious", number>
	> = {},
	stopReason: ClassifierResult["stopReason"] = "stop",
): ClassifierResult {
	const probs = {
		user_requested: 0.95,
		proportional: 0.92,
		suspicious: 0.02,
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

describe("dynamic workflow admission deterministic bounds", () => {
	it("extracts static import specifiers", () => {
		expect(
			extractImportSpecifiers(
				`import { defineWorkflow } from "@vegardx/pi-workflow";
import type { Static } from "typebox";
import { digest } from "@custom/support";`,
			),
		).toEqual(["@vegardx/pi-workflow", "typebox", "@custom/support"]);
	});

	it("requires human confirmation in plan and ask modes", () => {
		const req = makeRequest();
		expect(deterministicAdmissionRefusal("plan", req)).toMatch(/mode plan/);
		expect(deterministicAdmissionRefusal("ask", req)).toMatch(/mode ask/);
		expect(deterministicAdmissionRefusal("auto", req)).toBeUndefined();
		expect(deterministicAdmissionRefusal("hack", req)).toBeUndefined();
	});

	it("allows read-only in auto, allows read-only and worktree in hack, and refuses undeclared workspace", () => {
		const worktree = makeRequest({ workspace: "worktree" });
		const undeclared = makeRequest({ omitNeeds: true });
		expect(deterministicAdmissionRefusal("auto", worktree)).toMatch(
			/read-only/,
		);
		expect(deterministicAdmissionRefusal("hack", worktree)).toBeUndefined();
		expect(deterministicAdmissionRefusal("auto", undeclared)).toMatch(
			/read-only/,
		);
		expect(deterministicAdmissionRefusal("hack", undeclared)).toMatch(
			/needs\.workspace/,
		);
	});

	it("enforces cost, timeout, and import ceilings before consulting any model", () => {
		expect(
			deterministicAdmissionRefusal("hack", makeRequest({ cost: 20 })),
		).toMatch(/\$15/);
		expect(
			deterministicAdmissionRefusal(
				"hack",
				makeRequest({ timeoutMs: 7_200_000 }),
			),
		).toMatch(/timeout/);
		expect(
			deterministicAdmissionRefusal(
				"hack",
				makeRequest({
					source: `import { defineWorkflow } from "@vegardx/pi-workflow";
import { helper } from "@example/host-support";`,
				}),
			),
		).toMatch(/@example\/host-support/);
	});
});

describe("dynamic workflow admission decision-model interpretation", () => {
	it("approves only when requested, proportional, and unsuspicious pass thresholds", () => {
		expect(
			interpretDynamicAdmissionResult(
				decisionResult(),
				"github-copilot/gpt-6-luna-decisions",
			),
		).toMatchObject({
			decision: "approve",
			via: "pi-maestro/github-copilot/gpt-6-luna-decisions",
		});

		expect(
			interpretDynamicAdmissionResult(
				decisionResult({ suspicious: 0.2 }),
				"github-copilot/gpt-6-luna-decisions",
			).decision,
		).toBe("ask-human");

		expect(
			interpretDynamicAdmissionResult(
				decisionResult({ user_requested: 0.5 }),
				"github-copilot/gpt-6-luna-decisions",
			).decision,
		).toBe("ask-human");

		expect(
			interpretDynamicAdmissionResult(
				decisionResult({}, "error"),
				"github-copilot/gpt-6-luna-decisions",
			).decision,
		).toBe("ask-human");
	});
});

describe("dynamic workflow admission bus provider", () => {
	it("registers on pi-workflow's channel, rejects duplicates, and calls classify when eligible", async () => {
		const bus = fakeBus();
		const classify = vi.fn(async () => decisionResult());
		let currentMode: ModeName = "auto";
		const ctx = {
			cwd: "/repo",
			isProjectTrusted: () => false,
			modelRegistry: {
				getAvailableOfType: async () => [
					{ provider: "github-copilot", id: "gpt-6-luna-decisions" },
				],
				classify,
			},
		} as unknown as ExtensionContext;

		const registered = registerDynamicSourceAdmissionFor(bus, {
			mode: () => currentMode,
			context: () => ctx,
			userPrompt: () => "Run a read-only dynamic smoke test",
		});
		expect("release" in registered).toBe(true);
		const duplicate = registerDynamicSourceAdmissionFor(bus, {
			mode: () => currentMode,
			context: () => ctx,
			userPrompt: () => "test",
		});
		expect(duplicate).toEqual({ problem: DUPLICATE_ADMISSION_REFUSAL });

		const answers: unknown[] = [];
		bus.emit(DYNAMIC_SOURCE_ADMISSION_REQUEST_CHANNEL, {
			schema: DYNAMIC_SOURCE_ADMISSION_REQUEST_SCHEMA,
			respond(port: unknown) {
				answers.push(port);
			},
		});
		expect(answers).toHaveLength(1);
		const port = answers[0] as ReturnType<
			typeof createMaestroDynamicAdmissionPort
		>;

		// Auto + read-only + classifier approves -> policy approve.
		const approved = await port.admit(makeRequest({ workspace: "read-only" }));
		expect(approved).toMatchObject({
			decision: "approve",
			via: "pi-maestro/github-copilot/gpt-6-luna-decisions",
		});
		expect(classify).toHaveBeenCalledTimes(1);

		// Auto + worktree -> deterministic refusal without calling classifier.
		const worktreeAuto = await port.admit(
			makeRequest({ workspace: "worktree" }),
		);
		expect(worktreeAuto.decision).toBe("ask-human");
		expect(classify).toHaveBeenCalledTimes(1);

		// Hack + worktree -> reaches classifier and approves.
		currentMode = "hack";
		const worktreeHack = await port.admit(
			makeRequest({ workspace: "worktree" }),
		);
		expect(worktreeHack.decision).toBe("approve");
		expect(classify).toHaveBeenCalledTimes(2);

		if ("release" in registered) registered.release();
	});

	it("fails safe to ask-human when no user prompt or classifier is available", async () => {
		const port = createMaestroDynamicAdmissionPort({
			mode: () => "hack",
			context: () => undefined,
			userPrompt: () => undefined,
		});
		expect((await port.admit(makeRequest())).decision).toBe("ask-human");
	});
});
