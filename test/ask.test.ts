import type {
	ExtensionAPI,
	ExtensionToolContext,
	Theme,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import askExtension, {
	createAskTool,
} from "../packages/maestro/src/ask-extension.js";
import {
	type AskResult,
	formatAskResultText,
	normalizeQuestions,
	summarizeAskCall,
	summarizeAskResult,
} from "../packages/maestro/src/ask-schema.js";
import {
	allQuestionsAnswered,
	createAskState,
	isConfirmTab,
	reduceAskState,
} from "../packages/maestro/src/ask-state.js";
import { createAskView } from "../packages/maestro/src/ask-view.js";

function fakeTheme(): Theme {
	return {
		fg: (_color: string, text: string) => text,
		bg: (_color: string, text: string) => text,
		bold: (text: string) => text,
		italic: (text: string) => text,
		underline: (text: string) => text,
		strikethrough: (text: string) => text,
		inverse: (text: string) => text,
		dim: (text: string) => text,
	} as unknown as Theme;
}

function fakeTui(rows = 30): TUI {
	return {
		terminal: { rows, columns: 120 },
		requestRender: vi.fn(),
	} as unknown as TUI;
}

describe("ask schema normalization and formatting", () => {
	it("accepts long headers, disambiguates duplicate ids, and infers single/multi/text kinds", () => {
		const normalized = normalizeQuestions([
			{
				id: "dup",
				header: "A deliberately long header chip that never crashes validation",
				question: "Pick one?",
				options: [
					{
						label: "Alpha",
						recommended: true,
						preview: "```ts\nconst a = 1;\n```",
					},
					{ label: "Beta", description: "Second choice" },
				],
			},
			{
				id: "dup",
				question: "Pick many?",
				multiSelect: true,
				options: [{ label: "One" }, { label: "Two" }],
			},
			{
				question: "Branch name?",
				placeholder: "feat/ask",
			},
		]);

		expect(normalized.map((q) => [q.id, q.kind, q.hasPreviews])).toEqual([
			["dup", "single", true],
			["dup-2", "multi", false],
			["q3", "text", false],
		]);
		expect(normalized[0]?.options[0]?.recommended).toBe(true);
		expect(normalized[2]?.header).toBe("Q3");
	});

	it("formats answered, discuss, and cancelled results clearly", () => {
		const answered: AskResult = {
			status: "answered",
			answers: [
				{
					id: "q1",
					header: "Roster",
					question: "How should I update settings?",
					kind: "single",
					selected: ["Upgrade roster"],
					note: "Carbon is frontier",
				},
			],
			generalNote: "Re-test after",
		};
		const text = formatAskResultText(answered);
		expect(text).toContain("Upgrade roster");
		expect(text).toContain("Carbon is frontier");
		expect(text).toContain("Re-test after");
		expect(summarizeAskResult(answered)).toContain("(+note)");

		const discuss: AskResult = {
			status: "discuss",
			message: "The premise is wrong — let's rethink modes first",
			partialAnswers: [],
		};
		expect(formatAskResultText(discuss)).toContain("discuss instead");
		expect(summarizeAskResult(discuss)).toContain("discuss:");
		expect(
			summarizeAskCall({
				questions: [{ header: "Scope", question: "Pick?" }],
			}),
		).toBe("Scope");
	});
});

describe("ask state machine", () => {
	const choiceQuestions = normalizeQuestions([
		{
			id: "scope",
			header: "Scope",
			question: "Which scope?",
			options: [
				{
					label: "Option A",
					preview: "Line 1\nLine 2\nLine 3",
					recommended: true,
				},
				{
					label: "Option B",
					preview: "Alt 1\nAlt 2",
				},
			],
		},
	]);

	it("always requires a Confirm step even on a single question (prevents stray-Enter misclicks)", () => {
		let s = createAskState(choiceQuestions);
		expect(isConfirmTab(s)).toBe(false);

		// First Enter selects Option A and moves to Confirm — does NOT submit!
		s = reduceAskState(s, { type: "activate" });
		expect(s.outcome).toBeUndefined();
		expect(isConfirmTab(s)).toBe(true);
		expect(allQuestionsAnswered(s)).toBe(true);

		// Going back lets the user change their mind.
		s = reduceAskState(s, { type: "back" });
		expect(isConfirmTab(s)).toBe(false);
		s = reduceAskState(s, { type: "move", delta: 1 });
		s = reduceAskState(s, { type: "activate" });
		expect(isConfirmTab(s)).toBe(true);

		// Second Enter on Confirm actually submits.
		s = reduceAskState(s, { type: "activate" });
		expect(s.outcome).toMatchObject({
			status: "answered",
			answers: [{ id: "scope", selected: ["Option B"] }],
		});
	});

	it("supports per-option notes (n) and custom answers (Type something…)", () => {
		let s = createAskState(choiceQuestions);
		// Press `n` on Option A before picking -> attaches note and selects Option A.
		s = reduceAskState(s, { type: "open-note" });
		expect(s.mode).toBe("input-note");
		s = reduceAskState(s, { type: "submit-text", text: "Carbon is frontier" });
		expect(s.mode).toBe("navigate");
		expect(s.answers.scope).toEqual({
			selected: ["Option A"],
			note: "Carbon is frontier",
		});

		// Advance to Confirm and add overall note, then submit.
		s = reduceAskState(s, { type: "go-tab", index: 1 });
		s = reduceAskState(s, { type: "open-note" });
		s = reduceAskState(s, { type: "submit-text", text: "Keep it small" });
		s = reduceAskState(s, { type: "activate" });
		expect(s.outcome).toMatchObject({
			status: "answered",
			generalNote: "Keep it small",
			answers: [
				{ id: "scope", selected: ["Option A"], note: "Carbon is frontier" },
			],
		});
	});

	it("provides a discuss-instead (d) escape hatch from any tab of a multi-question set", () => {
		const multi = normalizeQuestions([
			{
				id: "q1",
				header: "Q1",
				question: "First?",
				options: [{ label: "Yes" }, { label: "No" }],
			},
			{
				id: "q2",
				header: "Q2",
				question: "Second?",
				options: [{ label: "Fast" }, { label: "Slow" }],
			},
		]);
		let s = createAskState(multi);
		// Answer Q1, land on Q2, realize premise is wrong -> press `d`.
		s = reduceAskState(s, { type: "activate" });
		expect(s.tabIndex).toBe(1);
		s = reduceAskState(s, { type: "open-discuss" });
		expect(s.mode).toBe("input-discuss");

		// Escaping out of discuss returns to Q2 with Q1 preserved.
		s = reduceAskState(s, { type: "back" });
		expect(s.mode).toBe("navigate");
		expect(s.answers.q1?.selected).toEqual(["Yes"]);

		// Pressing `d` again and submitting ends immediately with status: "discuss".
		s = reduceAskState(s, { type: "open-discuss" });
		s = reduceAskState(s, {
			type: "submit-text",
			text: "Hold on, let's rethink the whole approach first.",
		});
		expect(s.outcome).toEqual({
			status: "discuss",
			message: "Hold on, let's rethink the whole approach first.",
			partialAnswers: [
				{
					id: "q1",
					header: "Q1",
					question: "First?",
					kind: "single",
					selected: ["Yes"],
				},
			],
		});
	});

	it("supports full-width option-tabbed expanded previews with scroll and selection", () => {
		let s = createAskState(choiceQuestions);
		s = reduceAskState(s, { type: "toggle-preview-expanded" });
		expect(s.mode).toBe("preview-expanded");
		expect(s.previewOptionIndex).toBe(0);

		// Switch option tab inside expanded preview and scroll.
		s = reduceAskState(s, { type: "preview-tab", delta: 1 });
		expect(s.previewOptionIndex).toBe(1);
		s = reduceAskState(s, { type: "preview-scroll", delta: 5, maxScroll: 10 });
		expect(s.previewScroll).toBe(5);

		// Enter inside expanded preview selects Option B and moves to Confirm.
		s = reduceAskState(s, { type: "activate" });
		expect(isConfirmTab(s)).toBe(true);
		expect(s.answers.scope?.selected).toEqual(["Option B"]);
	});

	it("opens pure free-text questions in input mode and refuses empty Enter", () => {
		const textQ = normalizeQuestions([
			{ id: "branch", header: "Branch", question: "Branch name?" },
		]);
		let s = createAskState(textQ);
		expect(s.mode).toBe("input-custom");

		// Empty Enter stays on the text question (stray-Enter safe).
		s = reduceAskState(s, { type: "submit-text", text: "   " });
		expect(s.tabIndex).toBe(0);
		expect(s.outcome).toBeUndefined();

		// Non-empty text moves to Confirm, then Enter submits.
		s = reduceAskState(s, { type: "submit-text", text: "feat/ask" });
		expect(isConfirmTab(s)).toBe(true);
		s = reduceAskState(s, { type: "activate" });
		expect(s.outcome).toMatchObject({
			status: "answered",
			answers: [{ id: "branch", customText: "feat/ask", selected: [] }],
		});
	});
});

describe("ask TUI view", () => {
	it("renders within terminal width in narrow, side-by-side, expanded preview, and discuss modes", () => {
		const questions = normalizeQuestions([
			{
				id: "layout",
				header: "Layout",
				question: "Pick layout?",
				options: [
					{
						label: "Side-by-side",
						description: "Options left, preview right",
						preview: "# Preview A\n\n```ts\nconst x = 1;\n```",
						recommended: true,
					},
					{
						label: "Stacked",
						description: "Preview below",
						preview: "# Preview B\n\nDetails here.",
					},
				],
			},
		]);
		const done = vi.fn();
		const view = createAskView(fakeTui(24), fakeTheme(), questions, done);
		view.focused = true;

		for (const width of [60, 110]) {
			const lines = view.render(width);
			expect(lines.length).toBeGreaterThan(4);
			expect(lines[0]).toContain("[Layout]");
			expect(lines[0]).toContain("[Confirm]");
			expect(lines[0]).not.toContain("ASK");
			expect(lines[0]).not.toContain("●");
			expect(lines[0]).not.toContain("✓");
			for (const line of lines) {
				expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			}
		}
		// Question hint reflects the exact row count (2 options + Type something… = 1-3).
		expect(view.render(110).join("\n")).toContain("1-3/enter select");
		expect(view.render(110).join("\n")).not.toContain("1-6/enter select");

		// Normal mode lets Pi's transcript handle PgUp/PgDn; fullscreen preview captures them.
		expect(view.capturesViewportInput).toBe(false);

		// Expand preview (`f`) -> renders option tabs across top at 100% width with dynamic range (1-2).
		view.handleInput?.("f");
		expect(view.state().mode).toBe("preview-expanded");
		expect(view.capturesViewportInput).toBe(true);
		const expanded1 = view.render(100);
		expect(expanded1[0]).toContain("[1. Side-by-side]");
		expect(expanded1[0]).toContain("[2. Stacked]");
		expect(expanded1[0]).not.toContain("ASK");
		expect(expanded1[0]).not.toContain("●");
		expect(expanded1.join("\n")).toContain("h/l/←→/1-2 switch");
		expect(expanded1.join("\n")).not.toContain("1-6 switch");
		for (const line of expanded1) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(100);
		}

		// Switching to Option 2 (shorter preview) preserves the EXACT same height (no vertical jitter).
		view.handleInput?.("l");
		const expanded2 = view.render(100);
		expect(expanded2).toHaveLength(expanded1.length);

		// Collapse (`f`), open discuss (`d`), verify full-width editor view.
		view.handleInput?.("f");
		view.handleInput?.("d");
		expect(view.state().mode).toBe("input-discuss");
		const discussLines = view.render(90);
		expect(discussLines[0]).toContain("Discuss instead");
		for (const line of discussLines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(90);
		}
	});

	it("keeps a rock-steady height across options, tabs, free-text editor, confirm, and discuss", () => {
		const questions = normalizeQuestions([
			{
				id: "layout",
				header: "Layout",
				question: "Pick layout?",
				options: [
					{
						label: "Long preview",
						description: "Options left, long preview right",
						preview: Array.from(
							{ length: 24 },
							(_, i) => `- Line ${i + 1}`,
						).join("\n"),
						recommended: true,
					},
					{
						label: "Short preview",
						description: "Short 2-line preview",
						preview: "# Short\n\nTwo lines.",
					},
				],
			},
			{
				id: "notes",
				header: "Notes",
				question: "Any tweaks?",
				placeholder: "Type freely",
			},
		]);
		const view = createAskView(fakeTui(30), fakeTheme(), questions, vi.fn());
		view.focused = true;

		// Option 1 (long preview) -> 16 body rows + 4 frame lines = 20 rows.
		const opt1 = view.render(110);
		expect(opt1).toHaveLength(20);
		expect(opt1.join("\n")).toContain("j/k scroll preview");

		// In normal preview mode, `j`/`J` scrolls the preview directly without moving option cursor.
		view.handleInput?.("j");
		expect(view.state().cursors[0]).toBe(0);
		expect(view.state().previewScroll).toBe(1);
		view.handleInput?.("J");
		expect(view.state().previewScroll).toBe(7);
		view.handleInput?.("k");
		expect(view.state().previewScroll).toBe(6);

		// Down arrow moves to Option 2 (short preview) -> EXACT same height (zero vertical jump).
		view.handleInput?.("\x1b[B");
		expect(view.state().cursors[0]).toBe(1);
		const opt2 = view.render(110);
		expect(opt2).toHaveLength(opt1.length);

		// Down arrow moves to Option 3 (Type something…, no preview) -> EXACT same height.
		view.handleInput?.("\x1b[B");
		expect(view.state().cursors[0]).toBe(2);
		const opt3 = view.render(110);
		expect(opt3).toHaveLength(opt1.length);

		// Tab to free-text editor -> EXACT same height AND spacious editor canvas.
		view.handleInput?.("\t");
		expect(view.state().mode).toBe("input-custom");
		const freeText = view.render(110);
		expect(freeText).toHaveLength(opt1.length);
		expect(freeText.join("\n")).toContain("Hint: Type freely");

		// Tab to Confirm -> EXACT same height.
		view.handleInput?.("\t");
		expect(isConfirmTab(view.state())).toBe(true);
		const confirmLines = view.render(110);
		expect(confirmLines).toHaveLength(opt1.length);

		// Press `d` (Discuss instead) -> EXACT same height.
		view.handleInput?.("d");
		expect(view.state().mode).toBe("input-discuss");
		const discussLines = view.render(110);
		expect(discussLines).toHaveLength(opt1.length);
	});
});

describe("ask extension and fallback execution", () => {
	it("registers the `ask` tool and respects PI_EXT_ASK=off", async () => {
		const tools: ToolDefinition[] = [];
		const pi = {
			on: () => {},
			registerTool: (tool: ToolDefinition) => tools.push(tool),
		} as unknown as ExtensionAPI;

		await askExtension(pi);
		expect(tools.map((t) => t.name)).toEqual(["ask"]);

		const prev = process.env.PI_EXT_ASK;
		process.env.PI_EXT_ASK = "off";
		try {
			const killed: ToolDefinition[] = [];
			await askExtension({
				on: () => {},
				registerTool: (tool: ToolDefinition) => killed.push(tool),
			} as unknown as ExtensionAPI);
			expect(killed).toEqual([]);
		} finally {
			if (prev === undefined) delete process.env.PI_EXT_ASK;
			else process.env.PI_EXT_ASK = prev;
		}
	});

	it("handles non-TUI UI fallback and headless refusal cleanly", async () => {
		const tool = createAskTool();

		const headless = await tool.execute(
			"call-1",
			{ questions: [{ question: "Name?" }] },
			undefined,
			undefined,
			{ mode: "print", hasUI: false } as unknown as ExtensionToolContext,
		);
		expect(headless.details).toMatchObject({ status: "cancelled" });

		const rpcCtx = {
			mode: "rpc",
			hasUI: true,
			ui: {
				select: vi.fn(async () => "Alpha (Recommended)"),
				input: vi.fn(async () => "feat/ask"),
				confirm: vi.fn(async () => true),
			},
		} as unknown as ExtensionToolContext;
		const rpc = await tool.execute(
			"call-2",
			{
				questions: [
					{
						header: "Choice",
						question: "Pick one?",
						options: [{ label: "Alpha", recommended: true }, { label: "Beta" }],
					},
					{ header: "Branch", question: "Branch name?" },
				],
			},
			undefined,
			undefined,
			rpcCtx,
		);
		expect(rpc.details).toMatchObject({
			status: "answered",
			answers: [
				{ header: "Choice", selected: ["Alpha"] },
				{ header: "Branch", customText: "feat/ask" },
			],
		});
	});
});
