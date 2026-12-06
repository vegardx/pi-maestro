import { type Static, Type } from "typebox";

export const AskOptionSchema = Type.Object(
	{
		label: Type.String({
			minLength: 1,
			description: "Concise option label displayed to the user.",
		}),
		description: Type.Optional(
			Type.String({
				description:
					"Short explanation of what choosing this option means or its trade-offs.",
			}),
		),
		preview: Type.Optional(
			Type.String({
				description:
					"Optional markdown, code, or ASCII artifact shown alongside the option (and expandable to full width).",
			}),
		),
		recommended: Type.Optional(
			Type.Boolean({
				description: "Mark this option as the recommended default.",
			}),
		),
	},
	{ additionalProperties: false },
);

export const AskQuestionSchema = Type.Object(
	{
		id: Type.Optional(
			Type.String({
				minLength: 1,
				description:
					"Optional stable identifier for this question (defaults to q1..qN).",
			}),
		),
		header: Type.Optional(
			Type.String({
				description:
					"Optional short tab chip shown above the question (truncated gracefully in the UI).",
			}),
		),
		question: Type.String({
			minLength: 1,
			description: "Full question text shown to the user.",
		}),
		multiSelect: Type.Optional(
			Type.Boolean({
				description:
					"Set true when multiple options may be chosen together. Defaults to false.",
			}),
		),
		placeholder: Type.Optional(
			Type.String({
				description:
					"Optional hint shown inside free-text or custom answer input.",
			}),
		),
		options: Type.Optional(
			Type.Array(AskOptionSchema, {
				minItems: 1,
				maxItems: 6,
				description:
					"Choices to present. Omit for a pure free-text question. A 'Type something…' option is appended automatically.",
			}),
		),
	},
	{ additionalProperties: false },
);

export const AskParamsSchema = Type.Object(
	{
		questions: Type.Array(AskQuestionSchema, {
			minItems: 1,
			maxItems: 6,
			description: "One or more questions to ask the user in a single dialog.",
		}),
	},
	{ additionalProperties: false },
);

export type AskParams = Static<typeof AskParamsSchema>;
export type AskQuestionInput = Static<typeof AskQuestionSchema>;
export type AskOptionInput = Static<typeof AskOptionSchema>;

export type AskQuestionKind = "single" | "multi" | "text";

export interface NormalizedOption {
	readonly label: string;
	readonly description?: string;
	readonly preview?: string;
	readonly recommended: boolean;
}

export interface NormalizedQuestion {
	readonly id: string;
	readonly header: string;
	readonly question: string;
	readonly kind: AskQuestionKind;
	readonly placeholder?: string;
	readonly options: readonly NormalizedOption[];
	readonly hasPreviews: boolean;
}

export interface QuestionAnswer {
	readonly id: string;
	readonly header: string;
	readonly question: string;
	readonly kind: AskQuestionKind;
	readonly selected: readonly string[];
	readonly customText?: string;
	readonly note?: string;
}

export type AskResult =
	| {
			readonly status: "answered";
			readonly answers: readonly QuestionAnswer[];
			readonly generalNote?: string;
	  }
	| {
			readonly status: "discuss";
			readonly message: string;
			readonly partialAnswers: readonly QuestionAnswer[];
	  }
	| {
			readonly status: "cancelled";
			readonly partialAnswers: readonly QuestionAnswer[];
			readonly reason?: string;
	  };

/**
 * Normalize raw tool parameters into deterministic, UI-safe questions without
 * fragile length rejections. Duplicate ids are disambiguated rather than failing.
 */
export function normalizeQuestions(
	inputs: readonly AskQuestionInput[],
): readonly NormalizedQuestion[] {
	const usedIds = new Set<string>();
	return inputs.map((raw, index) => {
		const baseId = raw.id?.trim() || `q${index + 1}`;
		let id = baseId;
		let suffix = 2;
		while (usedIds.has(id)) {
			id = `${baseId}-${suffix}`;
			suffix += 1;
		}
		usedIds.add(id);

		const options: NormalizedOption[] = (raw.options ?? []).map((opt) => ({
			label: opt.label.trim(),
			...(opt.description?.trim()
				? { description: opt.description.trim() }
				: {}),
			...(opt.preview !== undefined && opt.preview.length > 0
				? { preview: opt.preview }
				: {}),
			recommended: opt.recommended === true,
		}));

		const kind: AskQuestionKind =
			options.length === 0 ? "text" : raw.multiSelect ? "multi" : "single";

		const header = raw.header?.trim() || `Q${index + 1}`;
		return {
			id,
			header,
			question: raw.question.trim(),
			kind,
			...(raw.placeholder?.trim()
				? { placeholder: raw.placeholder.trim() }
				: {}),
			options,
			hasPreviews: options.some((opt) => opt.preview !== undefined),
		};
	});
}

function formatSingleAnswer(answer: QuestionAnswer): string {
	const parts: string[] = [];
	if (answer.selected.length > 0) {
		parts.push(
			answer.selected.length === 1
				? JSON.stringify(answer.selected[0])
				: answer.selected.map((item) => JSON.stringify(item)).join(", "),
		);
	}
	if (answer.customText) {
		parts.push(`custom: ${JSON.stringify(answer.customText)}`);
	}
	const base = `${answer.header} (${answer.question}): ${parts.join(" + ") || "(no answer)"}`;
	return answer.note ? `${base} — note: ${JSON.stringify(answer.note)}` : base;
}

/** Concise, unambiguous text handed back to the LLM as the tool content. */
export function formatAskResultText(result: AskResult): string {
	if (result.status === "discuss") {
		const lines = [
			`User chose to discuss instead of completing the questions: ${result.message}`,
		];
		if (result.partialAnswers.length > 0) {
			lines.push("Partial answers before switching to discussion:");
			for (const answer of result.partialAnswers) {
				lines.push(`- ${formatSingleAnswer(answer)}`);
			}
		}
		return lines.join("\n");
	}
	if (result.status === "cancelled") {
		return result.reason
			? `Question cancelled: ${result.reason}`
			: "User cancelled the questions without submitting.";
	}
	const lines = [
		"User answered:",
		...result.answers.map((answer) => `- ${formatSingleAnswer(answer)}`),
	];
	if (result.generalNote) {
		lines.push(`General note: ${result.generalNote}`);
	}
	return lines.join("\n");
}

export function summarizeAskCall(params: AskParams): string {
	const count = params.questions.length;
	const first = params.questions[0];
	if (!first) return "0 questions";
	if (count === 1) {
		return first.header?.trim() || first.question.trim();
	}
	const headers = params.questions
		.map((q, i) => q.header?.trim() || `Q${i + 1}`)
		.join(", ");
	return `${count} questions (${headers})`;
}

export function summarizeAskResult(result: AskResult): string {
	if (result.status === "discuss") {
		return `discuss: ${result.message}`;
	}
	if (result.status === "cancelled") {
		return result.reason ? `cancelled (${result.reason})` : "cancelled";
	}
	return result.answers
		.map((answer) => {
			const picked = [
				...answer.selected,
				...(answer.customText ? [answer.customText] : []),
			].join(", ");
			const noteSuffix = answer.note ? ` (+note)` : "";
			return `${answer.header}: ${picked}${noteSuffix}`;
		})
		.join(" · ");
}
