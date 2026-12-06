import type {
	BashOperations,
	ExtensionContext,
	ExtensionToolContext,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { gateBash, refusal } from "../packages/maestro/src/bash-gate.js";
import {
	createAuditedBash,
	createBashTool,
	createGatedBashOperations,
} from "../packages/maestro/src/bash-tool.js";
import { DEFAULT_EXECUTION_POLICY } from "../packages/maestro/src/execution-policy.js";
import { mode } from "../packages/maestro/src/mode.js";

function operations(
	named: "plan" | "auto" | "hack",
	confirm?: () => Promise<boolean>,
) {
	const ran: string[] = [];
	const direct: BashOperations = {
		exec: async (command) => {
			ran.push(command);
			return { exitCode: 0 };
		},
	};
	return {
		ran,
		ops: createGatedBashOperations({
			cwd: "/repo",
			mode: () => mode(named),
			policy: () => DEFAULT_EXECUTION_POLICY,
			direct,
			...(confirm ? { confirm: async () => confirm() } : {}),
		}),
	};
}

describe("mode-aware shell enforcement", () => {
	it("allows recognized reads in plan", async () => {
		const state = operations("plan");
		await state.ops.exec("git status --short", "/repo", { onData() {} });
		expect(state.ran).toEqual(["git status --short"]);
	});

	it.each(["touch marker", "echo x > marker", "git commit -m x", "npm test"])(
		"refuses %s in plan before host execution",
		async (command) => {
			const state = operations("plan");
			await expect(
				state.ops.exec(command, "/repo", { onData() {} }),
			).rejects.toThrow(/refused/);
			expect(state.ran).toEqual([]);
		},
	);

	it("confirms remote writes in auto", async () => {
		let asked = 0;
		const state = operations("auto", async () => {
			asked += 1;
			return true;
		});
		await state.ops.exec("git push", "/repo", { onData() {} });
		expect(asked).toBe(1);
		expect(state.ran).toEqual(["git push"]);
	});

	it("refuses confirmation routes when nobody can ask", async () => {
		const state = operations("auto");
		await expect(
			state.ops.exec("git push", "/repo", { onData() {} }),
		).rejects.toThrow(/nobody to ask/);
	});

	it("retains a refusal reason helper", () => {
		const decision = gateBash({
			command: "touch marker",
			mode: mode("plan"),
			policy: DEFAULT_EXECUTION_POLICY,
		});
		expect(refusal(decision)).toMatch(/plan policy refuses/);
	});

	it("redirects to a dedicated tool only when that tool is currently active", async () => {
		const ran: string[] = [];
		const active = new Set<string>(["read", "delete"]);
		const ops = createGatedBashOperations({
			cwd: "/repo",
			mode: () => mode("auto"),
			policy: () => DEFAULT_EXECUTION_POLICY,
			availableTools: () => active,
			direct: {
				exec: async (command) => {
					ran.push(command);
					return { exitCode: 0 };
				},
			},
		});

		// `grep`, `ls`, and `find` are not active, so shell forms run without redirect.
		await ops.exec("rg needle src", "/repo", { onData() {} });
		await ops.exec("ls packages", "/repo", { onData() {} });
		await ops.exec("find src -name '*.ts'", "/repo", { onData() {} });
		expect(ran).toEqual([
			"rg needle src",
			"ls packages",
			"find src -name '*.ts'",
		]);

		// `read` and `delete` are active, so exact equivalents redirect.
		await expect(
			ops.exec("cat README.md", "/repo", { onData() {} }),
		).rejects.toThrow(/Use the read tool/);
		await expect(
			ops.exec("rm notes.txt", "/repo", { onData() {} }),
		).rejects.toThrow(/Use the delete tool/);

		// Activating `grep` dynamically causes `rg` to redirect on the next call.
		active.add("grep");
		await expect(
			ops.exec("rg needle src", "/repo", { onData() {} }),
		).rejects.toThrow(/Use the grep tool/);
	});
});

describe("registered bash tool", () => {
	it("extends Pi's schema with bounded intent and confirmed shell bypass", () => {
		const tool = createBashTool({
			cwd: "/repo",
			mode: () => mode("auto"),
			policy: () => DEFAULT_EXECUTION_POLICY,
		});
		const properties = (
			tool.parameters as { properties: Record<string, unknown> }
		).properties;
		expect(Object.keys(properties)).toEqual([
			"command",
			"timeout",
			"intent",
			"confirmBash",
		]);
	});

	it("binds confirmation to Pi's UI without forwarding intent", async () => {
		const ran: string[] = [];
		const asked: string[] = [];
		const tool = createBashTool({
			cwd: "/repo",
			mode: () => mode("auto"),
			policy: () => ({
				...DEFAULT_EXECUTION_POLICY,
				auditor: { ...DEFAULT_EXECUTION_POLICY.auditor, enabled: false },
			}),
			direct: {
				exec: async (command) => {
					ran.push(command);
					return { exitCode: 0 };
				},
			},
		});
		const ctx = {
			cwd: "/repo",
			sessionManager: {
				getSessionId: () => "test",
				getSessionFile: () => undefined,
			},
			ui: {
				confirm: async (_title: string, message: string) => {
					asked.push(message);
					return true;
				},
			},
		} as ExtensionToolContext;
		await tool.execute(
			"bash-1",
			{
				command: "git push",
				intent: "Publish the feature branch",
			},
			undefined,
			undefined,
			ctx,
		);
		expect(asked).toHaveLength(1);
		expect(ran).toEqual(["git push"]);
	});
});

describe("audited bash from a seat flow", () => {
	it("runs the tool with a context whose nested calls fail", async () => {
		let reads = 0;
		const ctx = {
			cwd: "/repo",
			get model() {
				reads += 1;
				return undefined;
			},
		} as unknown as ExtensionContext;
		let seen: ExtensionToolContext | undefined;
		const tool = {
			name: "bash",
			execute: async (
				_id: string,
				_params: unknown,
				_signal: AbortSignal | undefined,
				_onUpdate: unknown,
				toolCtx: ExtensionToolContext,
			) => {
				seen = toolCtx;
				return { content: [{ type: "text", text: "done" }], details: {} };
			},
		} as unknown as ToolDefinition;

		const outcome = await createAuditedBash(
			tool,
			ctx,
			"publish",
		)("git status", "Inspect the tree");

		expect(outcome).toEqual({ ok: true, output: "done" });
		expect(seen?.cwd).toBe("/repo");
		expect(seen?.tools).toEqual([]);
		expect(reads).toBe(0);
		seen?.model;
		expect(reads).toBe(1);
		const nested = await seen?.executeTool("read", { path: "x" });
		expect(nested?.isError).toBe(true);
		expect(nested?.toolCall.id).toBe("publish-1/0");
	});
});
