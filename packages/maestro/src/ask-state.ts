import type {
	AskResult,
	NormalizedOption,
	NormalizedQuestion,
	QuestionAnswer,
} from "./ask-schema.js";

export type AskUiMode =
	| "navigate"
	| "input-custom"
	| "input-note"
	| "input-discuss"
	| "preview-expanded";

export interface DraftAnswer {
	readonly selected: readonly string[];
	readonly customText?: string;
	readonly note?: string;
}

export interface AskState {
	readonly questions: readonly NormalizedQuestion[];
	/** `0..questions.length - 1` are questions; `questions.length` is Confirm. */
	readonly tabIndex: number;
	/** Per-tab cursor index (option index on question tabs; 0=Confirm, 1=Edit on Confirm tab). */
	readonly cursors: readonly number[];
	readonly mode: AskUiMode;
	/** Which option index is focused inside `preview-expanded`. */
	readonly previewOptionIndex: number;
	readonly previewScroll: number;
	readonly answers: Readonly<Record<string, DraftAnswer>>;
	readonly generalNote?: string;
	/** Terminal result once the user confirms, pushes back to discuss, or cancels. */
	readonly outcome?: AskResult;
}

export type AskAction =
	| { readonly type: "move"; readonly delta: -1 | 1 }
	| { readonly type: "switch-tab"; readonly delta: -1 | 1 }
	| { readonly type: "go-tab"; readonly index: number }
	| { readonly type: "quick-pick"; readonly ordinal: number }
	| { readonly type: "toggle" }
	| { readonly type: "activate" }
	| { readonly type: "open-note" }
	| { readonly type: "open-discuss" }
	| { readonly type: "toggle-preview-expanded" }
	| { readonly type: "preview-tab"; readonly delta: -1 | 1 }
	| { readonly type: "preview-select-tab"; readonly index: number }
	| {
			readonly type: "preview-scroll";
			readonly delta: number;
			readonly maxScroll: number;
	  }
	| { readonly type: "submit-text"; readonly text: string }
	| { readonly type: "back" }
	| { readonly type: "cancel"; readonly reason?: string };

export interface OptionRow {
	readonly label: string;
	readonly description?: string;
	readonly preview?: string;
	readonly recommended: boolean;
	readonly isCustom: boolean;
}

export function isConfirmTab(state: AskState): boolean {
	return state.tabIndex >= state.questions.length;
}

export function currentQuestion(
	state: AskState,
): NormalizedQuestion | undefined {
	return state.questions[state.tabIndex];
}

export function rowsForQuestion(
	question: NormalizedQuestion,
): readonly OptionRow[] {
	if (question.kind === "text") return [];
	return [
		...question.options.map((opt: NormalizedOption) => ({
			label: opt.label,
			...(opt.description ? { description: opt.description } : {}),
			...(opt.preview ? { preview: opt.preview } : {}),
			recommended: opt.recommended,
			isCustom: false,
		})),
		{
			label: "Type something…",
			description: "Enter a custom answer",
			recommended: false,
			isCustom: true,
		},
	];
}

export function isQuestionAnswered(
	question: NormalizedQuestion,
	draft: DraftAnswer | undefined,
): boolean {
	if (!draft) return false;
	if (question.kind === "text") {
		return Boolean(draft.customText && draft.customText.trim().length > 0);
	}
	return (
		draft.selected.length > 0 ||
		Boolean(draft.customText && draft.customText.trim().length > 0)
	);
}

export function allQuestionsAnswered(state: AskState): boolean {
	return state.questions.every((q) =>
		isQuestionAnswered(q, state.answers[q.id]),
	);
}

export function buildAnswers(state: AskState): readonly QuestionAnswer[] {
	const out: QuestionAnswer[] = [];
	for (const q of state.questions) {
		const draft = state.answers[q.id];
		if (!isQuestionAnswered(q, draft) || !draft) continue;
		out.push({
			id: q.id,
			header: q.header,
			question: q.question,
			kind: q.kind,
			selected: draft.selected,
			...(draft.customText ? { customText: draft.customText } : {}),
			...(draft.note ? { note: draft.note } : {}),
		});
	}
	return out;
}

export function createAskState(
	questions: readonly NormalizedQuestion[],
): AskState {
	const first = questions[0];
	const cursors = [...questions.map(() => 0), 0];
	return {
		questions,
		tabIndex: 0,
		cursors,
		// A standalone or leading pure free-text question opens directly in text input.
		mode: first?.kind === "text" ? "input-custom" : "navigate",
		previewOptionIndex: 0,
		previewScroll: 0,
		answers: {},
	};
}

function clamp(value: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, value));
}

function withCursor(
	state: AskState,
	tabIndex: number,
	cursor: number,
): readonly number[] {
	return state.cursors.map((current, index) =>
		index === tabIndex ? cursor : current,
	);
}

function defaultModeForTab(
	questions: readonly NormalizedQuestion[],
	tabIndex: number,
): AskUiMode {
	const q = questions[tabIndex];
	return q?.kind === "text" ? "input-custom" : "navigate";
}

function firstUnansweredTab(state: AskState): number {
	const found = state.questions.findIndex(
		(q) => !isQuestionAnswered(q, state.answers[q.id]),
	);
	return found >= 0 ? found : state.questions.length;
}

function advanceTab(state: AskState): AskState {
	const nextTab = Math.min(state.tabIndex + 1, state.questions.length);
	return {
		...state,
		tabIndex: nextTab,
		mode: defaultModeForTab(state.questions, nextTab),
		previewScroll: 0,
	};
}

function previewableOptionIndices(question: NormalizedQuestion): number[] {
	const indices: number[] = [];
	question.options.forEach((opt, index) => {
		if (opt.preview !== undefined) indices.push(index);
	});
	return indices;
}

function selectSingleOption(
	state: AskState,
	question: NormalizedQuestion,
	optionIndex: number,
): AskState {
	const option = question.options[optionIndex];
	if (!option) return state;
	const previous = state.answers[question.id];
	const nextDraft: DraftAnswer = {
		selected: [option.label],
		...(previous?.note ? { note: previous.note } : {}),
	};
	const updated: AskState = {
		...state,
		cursors: withCursor(state, state.tabIndex, optionIndex),
		answers: { ...state.answers, [question.id]: nextDraft },
	};
	return advanceTab(updated);
}

function toggleMultiOption(
	state: AskState,
	question: NormalizedQuestion,
	optionIndex: number,
): AskState {
	const option = question.options[optionIndex];
	if (!option) return state;
	const previous = state.answers[question.id];
	const set = new Set(previous?.selected ?? []);
	if (set.has(option.label)) set.delete(option.label);
	else set.add(option.label);
	// Preserve option authoring order.
	const selected = question.options
		.map((opt) => opt.label)
		.filter((label) => set.has(label));
	const nextDraft: DraftAnswer = {
		selected,
		...(previous?.customText ? { customText: previous.customText } : {}),
		...(previous?.note ? { note: previous.note } : {}),
	};
	return {
		...state,
		cursors: withCursor(state, state.tabIndex, optionIndex),
		answers: { ...state.answers, [question.id]: nextDraft },
	};
}

/** Pure reducer for every keyboard/UI action in the `ask` dialog. */
export function reduceAskState(state: AskState, action: AskAction): AskState {
	if (state.outcome) return state;

	if (action.type === "cancel") {
		return {
			...state,
			outcome: {
				status: "cancelled",
				partialAnswers: buildAnswers(state),
				...(action.reason ? { reason: action.reason } : {}),
			},
		};
	}

	if (action.type === "open-discuss") {
		return { ...state, mode: "input-discuss" };
	}

	// Text input modes (`input-custom`, `input-note`, `input-discuss`).
	if (
		state.mode === "input-custom" ||
		state.mode === "input-note" ||
		state.mode === "input-discuss"
	) {
		if (action.type === "back") {
			return { ...state, mode: "navigate" };
		}
		if (action.type === "switch-tab") {
			const total = state.questions.length + 1;
			const nextTab = (state.tabIndex + action.delta + total) % total;
			return {
				...state,
				tabIndex: nextTab,
				mode: defaultModeForTab(state.questions, nextTab),
				previewScroll: 0,
			};
		}
		if (action.type === "submit-text") {
			const trimmed = action.text.trim();
			if (state.mode === "input-discuss") {
				if (!trimmed) return { ...state, mode: "navigate" };
				return {
					...state,
					outcome: {
						status: "discuss",
						message: trimmed,
						partialAnswers: buildAnswers(state),
					},
				};
			}
			if (state.mode === "input-note") {
				if (isConfirmTab(state)) {
					return {
						...state,
						...(trimmed
							? { generalNote: trimmed }
							: { generalNote: undefined }),
						mode: "navigate",
					};
				}
				const q = currentQuestion(state);
				if (!q) return { ...state, mode: "navigate" };
				const previous = state.answers[q.id];
				const cursor = state.cursors[state.tabIndex] ?? 0;
				const highlighted = q.options[cursor];
				// Attaching a note on a single-select with nothing picked yet selects the highlighted option.
				const selected =
					previous && previous.selected.length > 0
						? previous.selected
						: q.kind === "single" && highlighted
							? [highlighted.label]
							: (previous?.selected ?? []);
				const nextDraft: DraftAnswer = {
					selected,
					...(previous?.customText ? { customText: previous.customText } : {}),
					...(trimmed ? { note: trimmed } : {}),
				};
				return {
					...state,
					answers: { ...state.answers, [q.id]: nextDraft },
					mode: "navigate",
				};
			}
			// `input-custom` (either pure free-text question or "Type something…").
			const q = currentQuestion(state);
			if (!q) return { ...state, mode: "navigate" };
			// Require non-empty text on pure free-text questions so stray Enter never advances.
			if (!trimmed) {
				return q.kind === "text" ? state : { ...state, mode: "navigate" };
			}
			const previous = state.answers[q.id];
			const nextDraft: DraftAnswer =
				q.kind === "multi"
					? {
							selected: previous?.selected ?? [],
							customText: trimmed,
							...(previous?.note ? { note: previous.note } : {}),
						}
					: {
							selected: [],
							customText: trimmed,
							...(previous?.note ? { note: previous.note } : {}),
						};
			const updated: AskState = {
				...state,
				answers: { ...state.answers, [q.id]: nextDraft },
				mode: "navigate",
			};
			return q.kind === "multi" ? updated : advanceTab(updated);
		}
		return state;
	}

	// Expanded fullscreen preview mode (options as tabs across top, 100% width for preview).
	if (state.mode === "preview-expanded") {
		const q = currentQuestion(state);
		if (!q?.hasPreviews) return { ...state, mode: "navigate" };
		const indices = previewableOptionIndices(q);
		if (action.type === "back" || action.type === "toggle-preview-expanded") {
			return { ...state, mode: "navigate", previewScroll: 0 };
		}
		if (action.type === "preview-tab") {
			const pos = Math.max(0, indices.indexOf(state.previewOptionIndex));
			const nextPos = (pos + action.delta + indices.length) % indices.length;
			const nextIdx = indices[nextPos] ?? indices[0] ?? 0;
			return {
				...state,
				previewOptionIndex: nextIdx,
				cursors: withCursor(state, state.tabIndex, nextIdx),
				previewScroll: 0,
			};
		}
		if (action.type === "preview-select-tab") {
			if (!indices.includes(action.index)) return state;
			return {
				...state,
				previewOptionIndex: action.index,
				cursors: withCursor(state, state.tabIndex, action.index),
				previewScroll: 0,
			};
		}
		if (action.type === "preview-scroll") {
			return {
				...state,
				previewScroll: clamp(
					state.previewScroll + action.delta,
					0,
					Math.max(0, action.maxScroll),
				),
			};
		}
		if (action.type === "activate") {
			if (q.kind === "multi") {
				return {
					...toggleMultiOption(state, q, state.previewOptionIndex),
					mode: "navigate",
					previewScroll: 0,
				};
			}
			return {
				...selectSingleOption(state, q, state.previewOptionIndex),
				previewScroll: 0,
			};
		}
		return state;
	}

	// Normal `"navigate"` mode.
	const totalTabs = state.questions.length + 1;
	if (action.type === "switch-tab") {
		const nextTab = (state.tabIndex + action.delta + totalTabs) % totalTabs;
		return {
			...state,
			tabIndex: nextTab,
			mode: defaultModeForTab(state.questions, nextTab),
			previewScroll: 0,
		};
	}
	if (action.type === "go-tab") {
		const nextTab = clamp(action.index, 0, totalTabs - 1);
		return {
			...state,
			tabIndex: nextTab,
			mode: defaultModeForTab(state.questions, nextTab),
			previewScroll: 0,
		};
	}

	// Confirm / Review tab.
	if (isConfirmTab(state)) {
		const cursor = state.cursors[state.tabIndex] ?? 0;
		if (action.type === "move") {
			return {
				...state,
				cursors: withCursor(
					state,
					state.tabIndex,
					clamp(cursor + action.delta, 0, 1),
				),
			};
		}
		if (action.type === "open-note") {
			return { ...state, mode: "input-note" };
		}
		if (action.type === "back") {
			const target = Math.max(0, state.questions.length - 1);
			return {
				...state,
				tabIndex: target,
				mode: defaultModeForTab(state.questions, target),
			};
		}
		if (action.type === "activate") {
			if (cursor === 0 && allQuestionsAnswered(state)) {
				return {
					...state,
					outcome: {
						status: "answered",
						answers: buildAnswers(state),
						...(state.generalNote ? { generalNote: state.generalNote } : {}),
					},
				};
			}
			// Either "Go back to edit" or missing answers -> jump to first unanswered (or Q1).
			const target = allQuestionsAnswered(state)
				? 0
				: firstUnansweredTab(state);
			const bounded = Math.min(target, state.questions.length - 1);
			return {
				...state,
				tabIndex: bounded,
				mode: defaultModeForTab(state.questions, bounded),
			};
		}
		return state;
	}

	// Question tab.
	const q = currentQuestion(state);
	if (!q) return state;

	// Free-text question when user escaped out of the editor into navigate mode.
	if (q.kind === "text") {
		if (action.type === "activate") {
			return { ...state, mode: "input-custom" };
		}
		if (action.type === "back") {
			return {
				...state,
				outcome: {
					status: "cancelled",
					partialAnswers: buildAnswers(state),
				},
			};
		}
		return state;
	}

	const rows = rowsForQuestion(q);
	const cursor = clamp(state.cursors[state.tabIndex] ?? 0, 0, rows.length - 1);

	if (action.type === "move") {
		const nextCursor = clamp(cursor + action.delta, 0, rows.length - 1);
		return {
			...state,
			cursors: withCursor(state, state.tabIndex, nextCursor),
			previewScroll: 0,
		};
	}

	if (action.type === "preview-scroll") {
		return {
			...state,
			previewScroll: clamp(
				state.previewScroll + action.delta,
				0,
				Math.max(0, action.maxScroll),
			),
		};
	}

	if (action.type === "toggle-preview-expanded") {
		if (!q.hasPreviews) return state;
		const indices = previewableOptionIndices(q);
		const initial = indices.includes(cursor) ? cursor : (indices[0] ?? 0);
		return {
			...state,
			mode: "preview-expanded",
			previewOptionIndex: initial,
			previewScroll: 0,
		};
	}

	if (action.type === "open-note") {
		return { ...state, mode: "input-note" };
	}

	if (action.type === "quick-pick") {
		const index = action.ordinal - 1;
		if (index < 0 || index >= rows.length) return state;
		const row = rows[index];
		if (!row) return state;
		if (row.isCustom) {
			return {
				...state,
				cursors: withCursor(state, state.tabIndex, index),
				mode: "input-custom",
			};
		}
		return q.kind === "multi"
			? toggleMultiOption(state, q, index)
			: selectSingleOption(state, q, index);
	}

	if (action.type === "toggle") {
		const row = rows[cursor];
		if (!row) return state;
		if (row.isCustom) {
			return { ...state, mode: "input-custom" };
		}
		if (q.kind === "multi") {
			return toggleMultiOption(state, q, cursor);
		}
		return selectSingleOption(state, q, cursor);
	}

	if (action.type === "activate") {
		const row = rows[cursor];
		if (!row) return state;
		if (row.isCustom) {
			return { ...state, mode: "input-custom" };
		}
		if (q.kind === "multi") {
			// If nothing selected yet on Enter, toggle the highlighted option before advancing.
			const existing = state.answers[q.id];
			const next =
				!existing || (existing.selected.length === 0 && !existing.customText)
					? toggleMultiOption(state, q, cursor)
					: state;
			return advanceTab(next);
		}
		return selectSingleOption(state, q, cursor);
	}

	if (action.type === "back") {
		return {
			...state,
			outcome: {
				status: "cancelled",
				partialAnswers: buildAnswers(state),
			},
		};
	}

	return state;
}
