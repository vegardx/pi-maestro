import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import smartCompact from "@vegardx/pi-smart-compact";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LIGHT, MODELS_BLOCK } from "./fake-routing.js";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

const MODEL = {
	type: "chat",
	provider: "anthropic",
	id: LIGHT.slice("anthropic/".length),
	name: "light",
	api: "test",
	input: ["text"],
	reasoning: false,
	maxTokens: 8192,
	contextWindow: 100_000,
};

let cwd: string;
let previousAgentDir: string | undefined;

beforeEach(() => {
	cwd = mkdtempSync(join(tmpdir(), "maestro-smart-compact-handler-"));
	previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	const agentDir = join(cwd, "agent");
	process.env.PI_CODING_AGENT_DIR = agentDir;
	mkdirSync(agentDir);
	writeFileSync(
		join(agentDir, "settings.json"),
		JSON.stringify({ models: MODELS_BLOCK }),
	);
});

afterEach(() => {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(cwd, { recursive: true, force: true });
});

async function compactWith(response: {
	stopReason: string;
	errorMessage?: string;
}) {
	const handlers = new Map<string, Handler>();
	await smartCompact({
		on: (name: string, handler: Handler) => handlers.set(name, handler),
		events: { on: () => () => {}, emit() {} },
	} as unknown as ExtensionAPI);
	const notices: string[] = [];
	let calls = 0;
	const ctx = {
		cwd,
		model: MODEL,
		isProjectTrusted: () => false,
		ui: { notify: (message: string) => notices.push(message) },
		modelRegistry: {
			find: () => MODEL,
			getProviderAuthStatus: () => ({ configured: true }),
			getRegisteredProviderIds: () => [MODEL.provider],
			getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test-key" }),
			complete: async () => {
				calls += 1;
				return {
					content: [{ type: "text", text: "Working on the parser; next st" }],
					...response,
				};
			},
		},
	} as unknown as ExtensionContext;
	const result = await handlers.get("session_before_compact")?.(
		{
			signal: new AbortController().signal,
			preparation: {
				messagesToSummarize: [
					{ role: "user", content: "fix the parser", timestamp: 1 },
				],
				turnPrefixMessages: [],
				tokensBefore: 1000,
				firstKeptEntryId: "entry",
				fileOps: { read: new Set(), written: new Set(), edited: new Set() },
			},
		},
		ctx,
	);
	return { result, notices, calls };
}

describe("smart-compact handler", () => {
	it("replaces history with a summary the model finished", async () => {
		const { result, calls } = await compactWith({ stopReason: "stop" });
		expect(calls).toBe(1);
		expect(result).toMatchObject({
			compaction: { firstKeptEntryId: "entry", tokensBefore: 1000 },
		});
	});

	it.each(["length", "error", "aborted"])(
		"leaves compaction to Pi when generation ended with %s",
		async (stopReason) => {
			const { result, notices, calls } = await compactWith({
				stopReason,
				errorMessage: "upstream closed",
			});
			expect(calls).toBe(1);
			expect(result).toBeUndefined();
			expect(notices).toEqual([
				expect.stringContaining(
					`summary did not finish (${stopReason}: upstream closed)`,
				),
			]);
		},
	);
});
