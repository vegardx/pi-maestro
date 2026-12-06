import {
	type ExtensionContext,
	getMarkdownTheme,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	type Component,
	Editor,
	type EditorTheme,
	type Focusable,
	Key,
	Markdown,
	type MarkdownTheme,
	matchesKey,
	type TUI,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { AskResult, NormalizedQuestion } from "./ask-schema.js";
import {
	type AskAction,
	type AskState,
	allQuestionsAnswered,
	createAskState,
	currentQuestion,
	isConfirmTab,
	isQuestionAnswered,
	reduceAskState,
	rowsForQuestion,
} from "./ask-state.js";

const SIDE_BY_SIDE_MIN_WIDTH = 88;
const FIXED_BODY_ROWS = 16;
const MIN_EDITOR_CANVAS_ROWS = 6;

function padRight(line: string, width: number): string {
	const clipped = truncateToWidth(line, width);
	const gap = Math.max(0, width - visibleWidth(clipped));
	return gap > 0 ? `${clipped}${" ".repeat(gap)}` : clipped;
}

function markdownThemeFor(theme: Theme): MarkdownTheme {
	try {
		const live = getMarkdownTheme();
		// Probe one method to verify Pi's global theme singleton is initialized.
		live.bold("x");
		return live;
	} catch {
		return {
			heading: (text) => theme.fg("accent", theme.bold(text)),
			link: (text) => theme.fg("accent", text),
			linkUrl: (text) => theme.fg("dim", text),
			code: (text) => theme.fg("accent", text),
			codeBlock: (text) => text,
			codeBlockBorder: (text) => theme.fg("borderMuted", text),
			quote: (text) => theme.fg("muted", text),
			quoteBorder: (text) => theme.fg("borderMuted", text),
			hr: (text) => theme.fg("borderMuted", text),
			listBullet: (text) => theme.fg("accent", text),
			bold: (text) => theme.bold(text),
			italic: (text) => theme.italic(text),
			strikethrough: (text) => theme.strikethrough(text),
			underline: (text) => theme.underline(text),
		};
	}
}

function renderMarkdownLines(
	content: string,
	width: number,
	theme: Theme,
): readonly string[] {
	const safeWidth = Math.max(10, width);
	const md = new Markdown(content, 0, 0, markdownThemeFor(theme));
	return [...md.render(safeWidth)];
}

function frameBorder(ch: string, theme: Theme): string {
	return theme.fg("borderAccent", ch);
}

function askBadge(theme: Theme, label = "ASK"): string {
	return theme.inverse(theme.fg("accent", theme.bold(` ${label} `)));
}

function boxLine(inner: string, innerWidth: number, theme: Theme): string {
	const bar = frameBorder("│", theme);
	return `${bar} ${padRight(inner, innerWidth)} ${bar}`;
}

function dividerLine(width: number, theme: Theme): string {
	const left = frameBorder("├", theme);
	const right = frameBorder("┤", theme);
	const fill = theme.fg("borderMuted", "─".repeat(Math.max(0, width - 2)));
	return `${left}${fill}${right}`;
}

function topBorder(
	title: string,
	width: number,
	theme: Theme,
	badgeLabel = "ASK",
): string {
	const badge = askBadge(theme, badgeLabel);
	const prefix = `${frameBorder("╭─", theme)} ${badge} ${frameBorder("─", theme)}`;
	const prefixWidth = visibleWidth(prefix);
	const maxTitle = Math.max(0, width - prefixWidth - 4);
	const clipped = maxTitle > 0 ? truncateToWidth(title, maxTitle) : "";
	const titleBlock = clipped ? ` ${clipped} ` : "";
	const fillLen = Math.max(
		0,
		width - prefixWidth - visibleWidth(titleBlock) - 1,
	);
	return `${prefix}${titleBlock}${frameBorder(`${"─".repeat(fillLen)}╮`, theme)}`;
}

function bottomBorder(width: number, theme: Theme): string {
	return frameBorder(`╰${"─".repeat(Math.max(0, width - 2))}╯`, theme);
}

function formatOrdinalRange(ordinals: readonly number[]): string {
	if (ordinals.length === 0) return "";
	if (ordinals.length === 1) return String(ordinals[0]);
	const contiguous = ordinals.every(
		(value, index) => index === 0 || value === (ordinals[index - 1] ?? 0) + 1,
	);
	return contiguous ? `${ordinals[0]}-${ordinals.at(-1)}` : ordinals.join("/");
}

function renderTabStrip(state: AskState, theme: Theme): string {
	const tabs: string[] = state.questions.map((q, index) => {
		const active = index === state.tabIndex;
		const answered = isQuestionAnswered(q, state.answers[q.id]);
		const icon = answered ? "✓" : active ? "●" : " ";
		const chip = `[${icon} ${truncateToWidth(q.header, 18)}]`;
		if (active) return theme.fg("accent", theme.bold(chip));
		if (answered) return theme.fg("success", chip);
		return theme.fg("dim", chip);
	});
	const confirmActive = isConfirmTab(state);
	const ready = allQuestionsAnswered(state);
	const confirmChip = `[${confirmActive ? "●" : ready ? "✓" : " "} Confirm]`;
	tabs.push(
		confirmActive
			? theme.fg("accent", theme.bold(confirmChip))
			: ready
				? theme.fg("success", confirmChip)
				: theme.fg("dim", confirmChip),
	);
	return tabs.join("  ");
}

function renderPreviewTabs(
	question: NormalizedQuestion,
	activeOptionIndex: number,
	theme: Theme,
): string {
	const chips: string[] = [];
	question.options.forEach((opt, index) => {
		if (opt.preview === undefined) return;
		const active = index === activeOptionIndex;
		const label = `[${active ? "●" : " "} ${index + 1}. ${truncateToWidth(opt.label, 24)}]`;
		chips.push(
			active ? theme.fg("accent", theme.bold(label)) : theme.fg("dim", label),
		);
	});
	return chips.join("  ");
}

function makeEditorTheme(theme: Theme): EditorTheme {
	return {
		borderColor: (text) => theme.fg("accent", text),
		selectList: {
			selectedPrefix: (text) => theme.fg("accent", text),
			selectedText: (text) => theme.fg("accent", text),
			description: (text) => theme.fg("muted", text),
			scrollInfo: (text) => theme.fg("dim", text),
			noMatch: (text) => theme.fg("warning", text),
		},
	};
}

export interface AskViewComponent extends Component, Focusable {
	readonly state: () => AskState;
}

/**
 * Pure TUI component factory for `ask`. Exported separately from `ctx.ui.custom`
 * so unit tests can exercise rendering at narrow/wide widths and input routing.
 */
export function createAskView(
	tui: TUI,
	theme: Theme,
	questions: readonly NormalizedQuestion[],
	done: (result: AskResult) => void,
): AskViewComponent {
	let state = createAskState(questions);
	let isFocused = false;
	let cachedWidth: number | undefined;
	let cachedLines: string[] | undefined;
	let lastMaxPreviewScroll = 0;

	const editor = new Editor(tui, makeEditorTheme(theme));

	function isTextMode(mode: AskState["mode"]): boolean {
		return (
			mode === "input-custom" ||
			mode === "input-note" ||
			mode === "input-discuss"
		);
	}

	function seedEditorForState(next: AskState): void {
		if (next.mode === "input-discuss") {
			editor.setText("");
			return;
		}
		if (next.mode === "input-note") {
			if (isConfirmTab(next)) {
				editor.setText(next.generalNote ?? "");
				return;
			}
			const q = currentQuestion(next);
			editor.setText(q ? (next.answers[q.id]?.note ?? "") : "");
			return;
		}
		if (next.mode === "input-custom") {
			const q = currentQuestion(next);
			editor.setText(q ? (next.answers[q.id]?.customText ?? "") : "");
		}
	}

	function syncEditorFocus(): void {
		editor.focused = isFocused && isTextMode(state.mode);
	}

	function invalidate(): void {
		cachedWidth = undefined;
		cachedLines = undefined;
	}

	function dispatch(action: AskAction): void {
		const previousMode = state.mode;
		const previousTab = state.tabIndex;
		const next = reduceAskState(state, action);
		state = next;
		if (next.outcome) {
			done(next.outcome);
			return;
		}
		if (
			isTextMode(next.mode) &&
			(previousMode !== next.mode || previousTab !== next.tabIndex)
		) {
			seedEditorForState(next);
		}
		syncEditorFocus();
		invalidate();
		tui.requestRender();
	}

	// Seed editor immediately if Q1 is a pure free-text question.
	if (isTextMode(state.mode)) {
		seedEditorForState(state);
	}

	editor.onSubmit = (value) => {
		dispatch({ type: "submit-text", text: value });
	};

	function normalBodyRows(): number {
		const termRows = tui.terminal?.rows ?? 24;
		return Math.min(FIXED_BODY_ROWS, Math.max(8, termRows - 6));
	}

	/**
	 * Frame every normal-mode screen to an identical total height (`bodyRows + 4`)
	 * so switching options, tabs, notes, free-text, discuss, or confirm never
	 * shifts the dialog vertically.
	 */
	function frameNormalView(
		title: string,
		bodyLines: readonly string[],
		footer: string,
		width: number,
		badgeLabel = "ASK",
	): string[] {
		const innerWidth = Math.max(20, width - 4);
		const bodyRows = normalBodyRows();
		const out: string[] = [topBorder(title, width, theme, badgeLabel)];
		for (let row = 0; row < bodyRows; row += 1) {
			out.push(boxLine(bodyLines[row] ?? "", innerWidth, theme));
		}
		out.push(dividerLine(width, theme));
		out.push(boxLine(theme.fg("dim", footer), innerWidth, theme));
		out.push(bottomBorder(width, theme));
		return out;
	}

	function sliceAroundFocus(
		lines: readonly string[],
		focusStart: number,
		focusEnd: number,
		maxRows: number,
	): string[] {
		if (lines.length <= maxRows) return [...lines];
		let start = 0;
		if (focusEnd >= maxRows) {
			start = Math.min(focusEnd - maxRows + 1, lines.length - maxRows);
		}
		if (focusStart < start) {
			start = focusStart;
		}
		return lines.slice(start, start + maxRows);
	}

	function renderOptionsList(
		question: NormalizedQuestion,
		width: number,
	): { lines: string[]; focusStart: number; focusEnd: number } {
		const rows = rowsForQuestion(question);
		const cursor = state.cursors[state.tabIndex] ?? 0;
		const draft = state.answers[question.id];
		const lines: string[] = [];
		let focusStart = 0;
		let focusEnd = 0;

		rows.forEach((row, index) => {
			const highlighted = index === cursor;
			if (highlighted) focusStart = lines.length;
			const pointer = highlighted ? theme.fg("accent", "❯") : " ";
			const ordinal = `${index + 1}.`;
			let prefix = `${pointer} ${ordinal} `;
			if (question.kind === "multi") {
				const checked = row.isCustom
					? Boolean(draft?.customText)
					: Boolean(draft?.selected.includes(row.label));
				const box = checked
					? theme.fg("success", "[x]")
					: theme.fg("dim", "[ ]");
				prefix = `${pointer} ${box} ${ordinal} `;
			} else if (!row.isCustom && draft?.selected.includes(row.label)) {
				prefix = `${pointer} ${theme.fg("success", "✓")} ${ordinal} `;
			} else if (row.isCustom && draft?.customText) {
				prefix = `${pointer} ${theme.fg("success", "✓")} ${ordinal} `;
			}

			const badge = row.recommended
				? ` ${theme.fg("success", "[recommended]")}`
				: "";
			const labelText = highlighted
				? theme.fg("accent", theme.bold(row.label))
				: row.isCustom
					? theme.fg("muted", row.label)
					: row.label;
			const rowLine = truncateToWidth(`${prefix}${labelText}${badge}`, width);
			lines.push(
				highlighted
					? theme.bg("selectedBg", padRight(rowLine, width))
					: rowLine,
			);

			const detail =
				row.isCustom && draft?.customText
					? `Current: ${draft.customText}`
					: row.description;
			if (detail) {
				for (const wrapped of wrapTextWithAnsi(
					theme.fg("dim", detail),
					Math.max(10, width - 6),
				)) {
					lines.push(truncateToWidth(`      ${wrapped}`, width));
				}
			}
			if (highlighted) focusEnd = Math.max(focusStart, lines.length - 1);
		});

		if (draft?.note) {
			lines.push("");
			for (const wrapped of wrapTextWithAnsi(
				`${theme.fg("accent", "Note:")} ${draft.note}`,
				Math.max(10, width - 2),
			)) {
				lines.push(truncateToWidth(wrapped, width));
			}
		}

		return { lines, focusStart, focusEnd };
	}

	function renderPreviewBox(
		previewText: string,
		width: number,
		maxLines: number,
	): { lines: string[]; maxScroll: number; totalLines: number } {
		const rendered = renderMarkdownLines(previewText, width, theme);
		const totalLines = rendered.length;
		const maxScroll = Math.max(0, totalLines - maxLines);
		const offset = Math.min(state.previewScroll, maxScroll);
		const slice = rendered.slice(offset, offset + maxLines);
		const lines = slice.map((line) => truncateToWidth(line, width));
		if (totalLines > maxLines) {
			const start = offset + 1;
			const end = Math.min(totalLines, offset + slice.length);
			lines.push(
				theme.fg(
					"dim",
					truncateToWidth(`lines ${start}–${end}/${totalLines}`, width),
				),
			);
		}
		return { lines, maxScroll, totalLines };
	}

	function renderExpandedPreview(width: number): string[] {
		const q = currentQuestion(state);
		if (!q) return [];
		const innerWidth = Math.max(20, width - 4);
		const opt = q.options[state.previewOptionIndex];
		const termRows = tui.terminal?.rows ?? 24;
		// Fixed viewport height so switching between options never shifts frame height.
		const viewportRows = Math.max(10, termRows - 9);
		const rendered = renderMarkdownLines(
			opt?.preview ?? "(no preview)",
			innerWidth,
			theme,
		);
		const totalLines = rendered.length;
		const maxScroll = Math.max(0, totalLines - viewportRows);
		const offset = Math.min(state.previewScroll, maxScroll);
		const slice = rendered
			.slice(offset, offset + viewportRows)
			.map((line) => truncateToWidth(line, innerWidth));
		lastMaxPreviewScroll = maxScroll;

		const previewOrdinals = q.options
			.map((candidate, index) =>
				candidate.preview !== undefined ? index + 1 : 0,
			)
			.filter((n) => n > 0);
		const switchHint =
			previewOrdinals.length > 1
				? `h/l/←→/${formatOrdinalRange(previewOrdinals)} switch`
				: undefined;
		const hints = [
			"j/k/↑↓/PgUp/PgDn scroll",
			...(switchHint ? [switchHint] : []),
			"enter select",
			"f/esc collapse",
		].join(" · ");
		const scrollLabel =
			totalLines > viewportRows
				? `lines ${offset + 1}–${Math.min(totalLines, offset + slice.length)}/${totalLines}`
				: `${totalLines} ${totalLines === 1 ? "line" : "lines"}`;
		const leftFooterWidth = Math.max(
			10,
			innerWidth - visibleWidth(scrollLabel) - 2,
		);
		const footerLine = `${padRight(theme.fg("dim", truncateToWidth(hints, leftFooterWidth)), leftFooterWidth)}  ${theme.fg("muted", scrollLabel)}`;

		const subtitle = opt?.description
			? theme.fg("muted", truncateToWidth(opt.description, innerWidth))
			: theme.fg(
					"muted",
					truncateToWidth(
						`Option ${state.previewOptionIndex + 1}: ${opt?.label ?? ""}`,
						innerWidth,
					),
				);

		const out: string[] = [
			topBorder(
				renderPreviewTabs(q, state.previewOptionIndex, theme),
				width,
				theme,
				"ASK · PREVIEW",
			),
			boxLine(subtitle, innerWidth, theme),
			dividerLine(width, theme),
		];
		for (let row = 0; row < viewportRows; row += 1) {
			out.push(boxLine(slice[row] ?? "", innerWidth, theme));
		}
		out.push(dividerLine(width, theme));
		out.push(boxLine(footerLine, innerWidth, theme));
		out.push(bottomBorder(width, theme));
		return out;
	}

	function renderEditorView(width: number): string[] {
		const innerWidth = Math.max(20, width - 4);
		const bodyRows = normalBodyRows();
		const q = currentQuestion(state);
		let heading: string;
		let promptLine: string;
		let hint: string;
		let footer: string;

		if (state.mode === "input-discuss") {
			heading = theme.fg("warning", theme.bold("Discuss instead"));
			promptLine =
				"Tell the assistant what to rethink (skips remaining questions):";
			hint = "Explain why the premise or options need discussion";
			footer = "enter send · shift+enter newline · esc back to questions";
		} else if (state.mode === "input-note") {
			heading = renderTabStrip(state, theme);
			promptLine = isConfirmTab(state)
				? "Add or edit an overall note (submit empty to clear):"
				: `Add or edit a note for ${q?.header ?? "this question"} (submit empty to clear):`;
			hint = "Optional context sent alongside your selected answer";
			footer = "enter save note · shift+enter newline · esc cancel";
		} else {
			heading = renderTabStrip(state, theme);
			promptLine = q?.question ?? "Enter your answer:";
			hint = q?.placeholder
				? `Hint: ${q.placeholder}`
				: "Type your answer below";
			footer =
				q?.kind === "text"
					? "enter next · shift+enter newline · tab switch tab · esc exit editor"
					: "enter save · shift+enter newline · esc back";
		}

		const body: string[] = [];
		for (const wrapped of wrapTextWithAnsi(
			theme.bold(promptLine),
			innerWidth,
		)) {
			body.push(wrapped);
		}
		for (const wrapped of wrapTextWithAnsi(theme.fg("dim", hint), innerWidth)) {
			body.push(wrapped);
		}
		body.push("");

		// Expand Pi's Editor to a roomy multi-line canvas inside the fixed frame.
		const rawEditor = [...editor.render(innerWidth)];
		const availableForEditor = Math.max(3, bodyRows - body.length);
		if (rawEditor.length >= 3) {
			const topRule = rawEditor[0] ?? "";
			const bottomRule = rawEditor.at(-1) ?? "";
			const innerContent = rawEditor.slice(1, -1);
			const maxInner = Math.max(1, availableForEditor - 2);
			const targetInner = Math.min(
				maxInner,
				Math.max(MIN_EDITOR_CANVAS_ROWS, innerContent.length),
			);
			const visibleInner =
				innerContent.length > maxInner
					? innerContent.slice(innerContent.length - maxInner)
					: innerContent;
			body.push(topRule);
			for (let row = 0; row < targetInner; row += 1) {
				body.push(visibleInner[row] ?? "");
			}
			body.push(bottomRule);
		} else {
			body.push(...rawEditor);
		}

		return frameNormalView(heading, body, footer, width);
	}

	function renderConfirmView(width: number): string[] {
		const innerWidth = Math.max(20, width - 4);
		const ready = allQuestionsAnswered(state);
		const cursor = state.cursors[state.tabIndex] ?? 0;
		const body: string[] = [
			theme.bold(
				ready
					? "Review & confirm before sending:"
					: "Some questions still need an answer:",
			),
			"",
		];

		for (const q of state.questions) {
			const draft = state.answers[q.id];
			const answered = isQuestionAnswered(q, draft);
			const icon = answered
				? theme.fg("success", "✓")
				: theme.fg("warning", "○");
			const valueParts = [
				...(draft?.selected ?? []),
				...(draft?.customText ? [draft.customText] : []),
			];
			const summary =
				valueParts.length > 0
					? valueParts.join(", ")
					: theme.fg("warning", "(unanswered)");
			const line = `${icon} ${theme.bold(q.header)}: ${summary}`;
			for (const wrapped of wrapTextWithAnsi(line, innerWidth)) {
				body.push(wrapped);
			}
			if (draft?.note) {
				for (const wrapped of wrapTextWithAnsi(
					theme.fg("dim", `    note: ${draft.note}`),
					innerWidth,
				)) {
					body.push(wrapped);
				}
			}
		}

		body.push("");
		if (state.generalNote) {
			for (const wrapped of wrapTextWithAnsi(
				`${theme.fg("accent", "Overall note:")} ${state.generalNote}`,
				innerWidth,
			)) {
				body.push(wrapped);
			}
			body.push("");
		}

		const confirmLabel = ready
			? "[Confirm & send]"
			: "[Answer remaining questions]";
		const editLabel = "[Go back to edit]";
		const row0Raw = `${cursor === 0 ? theme.fg("accent", "❯") : " "} ${cursor === 0 ? theme.fg("accent", theme.bold(confirmLabel)) : confirmLabel}`;
		const row1Raw = `${cursor === 1 ? theme.fg("accent", "❯") : " "} ${cursor === 1 ? theme.fg("accent", theme.bold(editLabel)) : editLabel}`;
		const actionStart = body.length;
		body.push(
			cursor === 0
				? theme.bg("selectedBg", padRight(row0Raw, innerWidth))
				: row0Raw,
		);
		body.push(
			cursor === 1
				? theme.bg("selectedBg", padRight(row1Raw, innerWidth))
				: row1Raw,
		);
		const visibleBody = sliceAroundFocus(
			body,
			actionStart,
			body.length - 1,
			normalBodyRows(),
		);

		return frameNormalView(
			renderTabStrip(state, theme),
			visibleBody,
			"enter confirm · ↑↓ move · n overall note · d discuss · ← back · esc cancel",
			width,
		);
	}

	function renderQuestionView(width: number): string[] {
		const q = currentQuestion(state);
		if (!q) return renderConfirmView(width);
		const innerWidth = Math.max(20, width - 4);
		const bodyRows = normalBodyRows();
		const body: string[] = [];
		for (const wrapped of wrapTextWithAnsi(
			theme.bold(q.question),
			innerWidth,
		)) {
			body.push(wrapped);
		}
		body.push("");

		if (q.kind === "text") {
			const draft = state.answers[q.id];
			const currentText = draft?.customText
				? draft.customText
				: theme.fg("dim", "(empty — press enter to type)");
			body.push(`Answer: ${currentText}`);
			return frameNormalView(
				renderTabStrip(state, theme),
				body,
				"enter type answer · tab switch · d discuss · esc cancel",
				width,
			);
		}

		const cursor = state.cursors[state.tabIndex] ?? 0;
		const activeOption = q.options[cursor];
		const activePreview = activeOption?.preview;
		const contentRows = Math.max(4, bodyRows - body.length);
		lastMaxPreviewScroll = 0;

		if (q.hasPreviews && width >= SIDE_BY_SIDE_MIN_WIDTH) {
			const leftWidth = Math.max(28, Math.floor((innerWidth - 3) * 0.42));
			const rightWidth = Math.max(28, innerWidth - 3 - leftWidth);
			const renderedLeft = renderOptionsList(q, leftWidth);
			const leftLines = sliceAroundFocus(
				renderedLeft.lines,
				renderedLeft.focusStart,
				renderedLeft.focusEnd,
				contentRows,
			);
			const previewMaxLines = Math.max(2, contentRows - 2);
			const rightLines: string[] = [theme.fg("muted", theme.bold("Preview"))];
			if (activePreview) {
				const preview = renderPreviewBox(
					activePreview,
					rightWidth,
					previewMaxLines,
				);
				lastMaxPreviewScroll = preview.maxScroll;
				rightLines.push(...preview.lines);
			} else {
				rightLines.push(theme.fg("dim", "(no preview for this option)"));
			}
			const sep = theme.fg("borderMuted", "│");
			for (let row = 0; row < contentRows; row += 1) {
				const left = padRight(leftLines[row] ?? "", leftWidth);
				const right = padRight(rightLines[row] ?? "", rightWidth);
				body.push(`${left} ${sep} ${right}`);
			}
		} else if (q.hasPreviews) {
			const optionBudget = Math.max(3, Math.floor(contentRows * 0.45));
			const renderedLeft = renderOptionsList(q, innerWidth);
			const leftLines = sliceAroundFocus(
				renderedLeft.lines,
				renderedLeft.focusStart,
				renderedLeft.focusEnd,
				optionBudget,
			);
			for (let row = 0; row < optionBudget; row += 1) {
				body.push(leftLines[row] ?? "");
			}
			body.push(theme.fg("muted", theme.bold("Preview")));
			const previewBudget = Math.max(1, contentRows - optionBudget - 2);
			if (activePreview) {
				const preview = renderPreviewBox(
					activePreview,
					innerWidth,
					previewBudget,
				);
				lastMaxPreviewScroll = preview.maxScroll;
				body.push(...preview.lines);
			} else {
				body.push(theme.fg("dim", "(no preview for this option)"));
			}
		} else {
			const renderedLeft = renderOptionsList(q, innerWidth);
			const visibleOptions = sliceAroundFocus(
				renderedLeft.lines,
				renderedLeft.focusStart,
				renderedLeft.focusEnd,
				contentRows,
			);
			body.push(...visibleOptions);
		}

		const rowCount = rowsForQuestion(q).length;
		const pickHint =
			q.kind === "multi"
				? `space/1-${rowCount} toggle · enter next`
				: `1-${rowCount}/enter select`;
		const hints = q.hasPreviews
			? [
					"↑↓ options",
					"j/k scroll preview",
					pickHint,
					"f fullscreen",
					"n note",
					"d discuss",
					"tab",
					"esc",
				]
			: [
					"↑↓/j/k move",
					pickHint,
					"n note",
					"d discuss",
					"tab switch",
					"esc cancel",
				];
		return frameNormalView(
			renderTabStrip(state, theme),
			body,
			hints.join(" · "),
			width,
		);
	}

	return {
		get focused(): boolean {
			return isFocused;
		},
		set focused(value: boolean) {
			isFocused = value;
			syncEditorFocus();
		},
		// Let PgUp/PgDn/Ctrl+U/Ctrl+D scroll the fullscreen preview instead of
		// Pi's alt-screen transcript, while leaving normal mode free to scroll
		// the session transcript above.
		get capturesViewportInput(): boolean {
			return state.mode === "preview-expanded";
		},
		state: () => state,
		invalidate,
		render(width: number): string[] {
			if (cachedLines && cachedWidth === width) return cachedLines;
			const safeWidth = Math.max(24, width);
			let lines: string[];
			if (state.mode === "preview-expanded") {
				lines = renderExpandedPreview(safeWidth);
			} else if (isTextMode(state.mode)) {
				lines = renderEditorView(safeWidth);
			} else if (isConfirmTab(state)) {
				lines = renderConfirmView(safeWidth);
			} else {
				lines = renderQuestionView(safeWidth);
			}
			cachedWidth = width;
			cachedLines = lines.map((line) => truncateToWidth(line, safeWidth));
			return cachedLines;
		},
		handleInput(data: string): void {
			if (isTextMode(state.mode)) {
				if (matchesKey(data, Key.escape)) {
					dispatch({ type: "back" });
					return;
				}
				if (matchesKey(data, Key.tab)) {
					dispatch({ type: "switch-tab", delta: 1 });
					return;
				}
				if (matchesKey(data, Key.shift("tab"))) {
					dispatch({ type: "switch-tab", delta: -1 });
					return;
				}
				editor.handleInput(data);
				invalidate();
				tui.requestRender();
				return;
			}

			if (state.mode === "preview-expanded") {
				if (matchesKey(data, Key.escape) || data === "f" || data === "F") {
					dispatch({ type: "back" });
					return;
				}
				if (
					matchesKey(data, Key.left) ||
					matchesKey(data, Key.shift("tab")) ||
					data === "h"
				) {
					dispatch({ type: "preview-tab", delta: -1 });
					return;
				}
				if (
					matchesKey(data, Key.right) ||
					matchesKey(data, Key.tab) ||
					data === "l"
				) {
					dispatch({ type: "preview-tab", delta: 1 });
					return;
				}
				if (/^[1-6]$/u.test(data)) {
					dispatch({
						type: "preview-select-tab",
						index: Number.parseInt(data, 10) - 1,
					});
					return;
				}
				if (matchesKey(data, Key.up) || data === "k") {
					dispatch({
						type: "preview-scroll",
						delta: -1,
						maxScroll: lastMaxPreviewScroll,
					});
					return;
				}
				if (matchesKey(data, Key.down) || data === "j") {
					dispatch({
						type: "preview-scroll",
						delta: 1,
						maxScroll: lastMaxPreviewScroll,
					});
					return;
				}
				if (
					matchesKey(data, Key.pageUp) ||
					matchesKey(data, Key.ctrl("u")) ||
					data === "K"
				) {
					dispatch({
						type: "preview-scroll",
						delta: -8,
						maxScroll: lastMaxPreviewScroll,
					});
					return;
				}
				if (
					matchesKey(data, Key.pageDown) ||
					matchesKey(data, Key.ctrl("d")) ||
					data === "J"
				) {
					dispatch({
						type: "preview-scroll",
						delta: 8,
						maxScroll: lastMaxPreviewScroll,
					});
					return;
				}
				if (matchesKey(data, Key.enter)) {
					dispatch({ type: "activate" });
					return;
				}
				return;
			}

			// Normal navigate mode.
			if (matchesKey(data, Key.escape)) {
				dispatch({ type: "cancel" });
				return;
			}
			if (data === "d" || data === "D") {
				dispatch({ type: "open-discuss" });
				return;
			}
			if (data === "n" || data === "N") {
				dispatch({ type: "open-note" });
				return;
			}
			if (data === "f" || data === "F") {
				dispatch({ type: "toggle-preview-expanded" });
				return;
			}
			if (
				matchesKey(data, Key.tab) ||
				matchesKey(data, Key.right) ||
				data === "l"
			) {
				dispatch({ type: "switch-tab", delta: 1 });
				return;
			}
			if (
				matchesKey(data, Key.shift("tab")) ||
				matchesKey(data, Key.left) ||
				data === "h"
			) {
				dispatch({ type: "switch-tab", delta: -1 });
				return;
			}
			if (matchesKey(data, Key.backspace) && isConfirmTab(state)) {
				dispatch({ type: "back" });
				return;
			}
			const activeQuestion = currentQuestion(state);
			const previewScrollable = Boolean(
				!isConfirmTab(state) && activeQuestion?.hasPreviews,
			);
			if (matchesKey(data, Key.up)) {
				dispatch({ type: "move", delta: -1 });
				return;
			}
			if (matchesKey(data, Key.down)) {
				dispatch({ type: "move", delta: 1 });
				return;
			}
			if (data === "k") {
				dispatch(
					previewScrollable
						? {
								type: "preview-scroll",
								delta: -1,
								maxScroll: lastMaxPreviewScroll,
							}
						: { type: "move", delta: -1 },
				);
				return;
			}
			if (data === "j") {
				dispatch(
					previewScrollable
						? {
								type: "preview-scroll",
								delta: 1,
								maxScroll: lastMaxPreviewScroll,
							}
						: { type: "move", delta: 1 },
				);
				return;
			}
			if (data === "K" && previewScrollable) {
				dispatch({
					type: "preview-scroll",
					delta: -6,
					maxScroll: lastMaxPreviewScroll,
				});
				return;
			}
			if (data === "J" && previewScrollable) {
				dispatch({
					type: "preview-scroll",
					delta: 6,
					maxScroll: lastMaxPreviewScroll,
				});
				return;
			}
			if (matchesKey(data, Key.pageUp) || matchesKey(data, Key.ctrl("u"))) {
				dispatch({
					type: "preview-scroll",
					delta: -6,
					maxScroll: lastMaxPreviewScroll,
				});
				return;
			}
			if (matchesKey(data, Key.pageDown) || matchesKey(data, Key.ctrl("d"))) {
				dispatch({
					type: "preview-scroll",
					delta: 6,
					maxScroll: lastMaxPreviewScroll,
				});
				return;
			}
			if (data === " ") {
				dispatch({ type: "toggle" });
				return;
			}
			if (matchesKey(data, Key.enter)) {
				dispatch({ type: "activate" });
				return;
			}
			if (/^[1-9]$/u.test(data)) {
				dispatch({ type: "quick-pick", ordinal: Number.parseInt(data, 10) });
			}
		},
	};
}

/** Run the interactive TUI dialog using Pi 1.8.0's `ctx.ui.custom()`. */
export async function runAskDialog(
	ctx: ExtensionContext,
	questions: readonly NormalizedQuestion[],
	signal?: AbortSignal,
): Promise<AskResult> {
	if (signal?.aborted) {
		return { status: "cancelled", partialAnswers: [], reason: "aborted" };
	}
	const message =
		questions.length === 1
			? (questions[0]?.question ?? "Answer question")
			: `Answer ${questions.length} questions`;

	return ctx.ui.custom<AskResult>(
		(tui, theme, _keybindings, done) => {
			let settled = false;
			const finish = (result: AskResult) => {
				if (settled) return;
				settled = true;
				signal?.removeEventListener("abort", onAbort);
				done(result);
			};
			const view = createAskView(tui, theme, questions, finish);
			const onAbort = () => {
				finish({
					status: "cancelled",
					partialAnswers: [],
					reason: "aborted",
				});
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			return view;
		},
		{
			blocked: { kind: "question", message },
		},
	);
}
