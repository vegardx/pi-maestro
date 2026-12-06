import type {
	ExtensionContext,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { defineExtension } from "@vegardx/pi-core";
import {
	AskParamsSchema,
	type AskResult,
	formatAskResultText,
	type NormalizedQuestion,
	normalizeQuestions,
	type QuestionAnswer,
	summarizeAskCall,
	summarizeAskResult,
} from "./ask-schema.js";
import { runAskDialog } from "./ask-view.js";

const DISCUSS_CHOICE = "Discuss instead (push back on premise)";
const CUSTOM_CHOICE = "Type something…";

async function runFallbackDialog(
	ctx: ExtensionContext,
	questions: readonly NormalizedQuestion[],
	signal?: AbortSignal,
): Promise<AskResult> {
	const answers: QuestionAnswer[] = [];
	for (const q of questions) {
		if (signal?.aborted) {
			return {
				status: "cancelled",
				partialAnswers: answers,
				reason: "aborted",
			};
		}
		if (q.kind === "text") {
			const typed = await ctx.ui.input(q.question, q.placeholder, {
				...(signal ? { signal } : {}),
			});
			if (typed === undefined) {
				return { status: "cancelled", partialAnswers: answers };
			}
			answers.push({
				id: q.id,
				header: q.header,
				question: q.question,
				kind: q.kind,
				selected: [],
				customText: typed.trim(),
			});
			continue;
		}
		const choices = [
			...q.options.map((opt) =>
				opt.recommended ? `${opt.label} (Recommended)` : opt.label,
			),
			CUSTOM_CHOICE,
			DISCUSS_CHOICE,
		];
		const picked = await ctx.ui.select(q.question, choices, {
			...(signal ? { signal } : {}),
		});
		if (picked === undefined) {
			return { status: "cancelled", partialAnswers: answers };
		}
		if (picked === DISCUSS_CHOICE) {
			const message = await ctx.ui.input(
				"What should we discuss or rethink?",
				undefined,
				{ ...(signal ? { signal } : {}) },
			);
			if (!message?.trim()) {
				return { status: "cancelled", partialAnswers: answers };
			}
			return {
				status: "discuss",
				message: message.trim(),
				partialAnswers: answers,
			};
		}
		if (picked === CUSTOM_CHOICE) {
			const custom = await ctx.ui.input(q.question, q.placeholder, {
				...(signal ? { signal } : {}),
			});
			if (custom === undefined) {
				return { status: "cancelled", partialAnswers: answers };
			}
			answers.push({
				id: q.id,
				header: q.header,
				question: q.question,
				kind: q.kind,
				selected: [],
				customText: custom.trim(),
			});
			continue;
		}
		const index = choices.indexOf(picked);
		const matched = q.options[index];
		answers.push({
			id: q.id,
			header: q.header,
			question: q.question,
			kind: q.kind,
			selected: [matched?.label ?? picked],
		});
	}

	const summary = answers
		.map(
			(a) =>
				`${a.header}: ${[...a.selected, ...(a.customText ? [a.customText] : [])].join(", ")}`,
		)
		.join("\n");
	const confirmed = await ctx.ui.confirm("Confirm your answers?", summary, {
		...(signal ? { signal } : {}),
	});
	if (!confirmed) {
		return { status: "cancelled", partialAnswers: answers };
	}
	return { status: "answered", answers };
}

export function createAskTool(): ToolDefinition<
	typeof AskParamsSchema,
	AskResult
> {
	return {
		name: "ask",
		label: "Ask",
		description:
			"Ask the user one or more structured questions when requirements, scope, or design choices are ambiguous. Supports single-select, multi-select, pure free-text (omit options), per-option markdown/ASCII previews (expandable to full width), optional user notes, a Review/Confirm step preventing accidental submission, and a 'discuss instead' escape hatch.",
		promptSnippet:
			"ask the user structured questions (choices, previews, or free-text) with review/confirm and a discuss escape hatch.",
		promptGuidelines: [
			"Use ask whenever requirements or design choices are ambiguous instead of guessing; group related questions (up to 6) into one call.",
			"Do not author an 'Other' or 'Type something' option — custom input, notes, and a 'discuss instead' escape hatch are built in.",
			"Set recommended: true on your preferred option instead of encoding '(Recommended)' in the label; omit options for a pure free-text question.",
			"Provide options[].preview with markdown, code, or ASCII diagrams when comparing concrete artifacts.",
			"If the user returns status 'discuss', address their pushback in conversation before asking further questions.",
		],
		parameters: AskParamsSchema,
		renderCall(args, theme) {
			return new Text(
				`${theme.fg("toolTitle", theme.bold("ask"))} ${theme.fg("muted", summarizeAskCall(args))}`,
				0,
				0,
			);
		},
		renderResult(result, { expanded }, theme) {
			const details = result.details as AskResult | undefined;
			const textPart = result.content.find((part) => part.type === "text");
			const fullText =
				textPart && textPart.type === "text" ? textPart.text : "";
			if (expanded || !details) {
				return new Text(fullText, 0, 0);
			}
			const color =
				details.status === "answered"
					? "success"
					: details.status === "discuss"
						? "warning"
						: "dim";
			return new Text(theme.fg(color, summarizeAskResult(details)), 0, 0);
		},
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const normalized = normalizeQuestions(params.questions);
			let result: AskResult;
			if (ctx.mode === "tui") {
				result = await runAskDialog(ctx, normalized, signal);
			} else if (ctx.hasUI) {
				result = await runFallbackDialog(ctx, normalized, signal);
			} else {
				result = {
					status: "cancelled",
					partialAnswers: [],
					reason: "Interactive UI is unavailable.",
				};
			}
			return {
				content: [{ type: "text", text: formatAskResultText(result) }],
				details: result,
			};
		},
	};
}

export default defineExtension(
	{
		name: "ask",
		path: "packages/maestro/src/ask-extension.ts",
		doc: "Structured interactive questions (choices, previews, free-text) with confirm step and discuss escape hatch.",
	},
	(pi) => {
		pi.registerTool(createAskTool());
	},
);
