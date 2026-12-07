import { homedir } from "node:os";
import type {
	ExtensionAPI,
	ExtensionContext,
	ReadonlyFooterDataProvider,
	Theme,
	ThemeColor,
} from "@earendil-works/pi-coding-agent";
import {
	type TUI,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import type { ModeName } from "@vegardx/pi-contracts";

interface FooterCandidate {
	readonly visible: string;
	readonly styled: string;
}

function compactNumber(value: number): string {
	if (value < 1_000) return `${Math.round(value)}`;
	if (value < 1_000_000) return `${Math.round(value / 1_000)}k`;
	return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, "")}m`;
}

export function contextLabel(
	ctx: ExtensionContext,
): { readonly text: string; readonly color: ThemeColor } | undefined {
	const usage = ctx.getContextUsage?.();
	if (!usage?.contextWindow) return undefined;
	if (usage.tokens === null)
		return { text: `?/${compactNumber(usage.contextWindow)}`, color: "muted" };
	const percent = usage.percent ?? (usage.tokens / usage.contextWindow) * 100;
	return {
		text: `${compactNumber(usage.tokens)}/${compactNumber(usage.contextWindow)}`,
		color: percent > 90 ? "error" : percent > 70 ? "warning" : "muted",
	};
}

function modelLabel(
	ctx: ExtensionContext,
	pi: ExtensionAPI,
): string | undefined {
	if (!ctx.model) return undefined;
	let value = (ctx.model.name || ctx.model.id)
		.replace(/^claude\s+/i, "")
		.trim();
	if (!value) return undefined;
	const thinking = pi.getThinkingLevel();
	if (thinking && thinking !== "off") value += ` (${thinking})`;
	return value;
}

function compose(
	left: string,
	candidates: readonly FooterCandidate[],
	width: number,
): string {
	if (width <= 0) return "";
	const selected = candidates.find(
		(candidate) => visibleWidth(candidate.visible) + 1 <= width,
	) ?? { visible: "", styled: "" };
	const rightWidth = visibleWidth(selected.visible);
	const clippedLeft = truncateToWidth(
		left,
		Math.max(0, width - rightWidth - (rightWidth > 0 ? 1 : 0)),
	);
	const gap =
		rightWidth > 0
			? Math.max(1, width - visibleWidth(clippedLeft) - rightWidth)
			: 0;
	return truncateToWidth(
		`${clippedLeft}${" ".repeat(gap)}${selected.styled}`,
		width,
	);
}

const MODE_COLOR: Record<ModeName, ThemeColor> = {
	plan: "warning",
	ask: "accent",
	auto: "success",
	hack: "error",
};

export const MAESTRO_STATUS_WIDGET_KEY = "maestro-status";

const DOCK_FOOTER_ATTACH_CHANNEL = "pi-dock:v1:footer-attach";
const DOCK_HOST_READY_CHANNEL = "pi-dock:v1:host-ready";
const DOCK_PROTOCOL_VERSION = 1;

export type FooterPlacement = "below" | "above";

export function parseFooterPlacement(raw: unknown): FooterPlacement {
	return raw === "above" ? "above" : "below";
}

export function installMaestroFooter(options: {
	readonly pi: ExtensionAPI;
	readonly ctx: ExtensionContext;
	readonly mode: () => ModeName;
	readonly placement?: FooterPlacement;
}): (() => void) | undefined {
	const { pi, ctx, mode } = options;
	const placement: FooterPlacement = options.placement ?? "below";
	if (!ctx.hasUI || !ctx.ui.setFooter) return undefined;
	let widgetTui: TUI | undefined;
	let footerTui: TUI | undefined;
	let footerData: ReadonlyFooterDataProvider | undefined;
	const cwd = ctx.cwd ?? "";
	const home = homedir();

	function renderStatusLine(
		width: number,
		theme: Theme,
		data: ReadonlyFooterDataProvider | undefined,
	): string {
		const branch = data?.getGitBranch();
		const short = cwd.startsWith(home) ? `~${cwd.slice(home.length)}` : cwd;
		const left = theme.fg("muted", branch ? `${short} (${branch})` : short);
		const context = contextLabel(ctx);
		const model = modelLabel(ctx, pi);
		const currentMode = mode();
		type Segment = readonly [styled: string, visible: string];
		const segments: Array<Segment | undefined> = [
			context
				? [theme.fg(context.color, context.text), context.text]
				: undefined,
			model ? [theme.fg("muted", model), model] : undefined,
			[theme.bold(theme.fg(MODE_COLOR[currentMode], currentMode)), currentMode],
		];
		const present = segments.filter((value): value is Segment => !!value);
		const candidates: FooterCandidate[] = [];
		const push = (chosen: readonly Segment[]) => {
			candidates.push({
				styled: chosen.map(([styled]) => styled).join(theme.fg("muted", " | ")),
				visible: chosen.map(([, visible]) => visible).join(" | "),
			});
		};
		push(present);
		let reduced = present;
		if (context) {
			reduced = reduced.filter((segment) => segment[1] !== context.text);
			push(reduced);
		}
		if (model) {
			reduced = reduced.filter((segment) => segment[1] !== model);
			push(reduced);
		}
		return compose(left, candidates, width);
	}

	const renderAbove =
		placement === "above" && typeof ctx.ui.setWidget === "function";

	if (!renderAbove && typeof ctx.ui.setWidget === "function") {
		ctx.ui.setWidget(MAESTRO_STATUS_WIDGET_KEY, undefined);
	}

	ctx.ui.setFooter(
		(tuiHandle: TUI, theme: Theme, data: ReadonlyFooterDataProvider) => {
			footerTui = tuiHandle;
			footerData = data;
			const unsub =
				typeof data.onBranchChange === "function"
					? data.onBranchChange(() => {
							widgetTui?.requestRender();
							footerTui?.requestRender();
						})
					: undefined;
			if (renderAbove) {
				widgetTui?.requestRender();
				return {
					invalidate: () => widgetTui?.requestRender(),
					render: () => [],
					dispose: () => unsub?.(),
				};
			}

			// Optional zero-coupling composition with `@vegardx/pi-dock`: when the
			// dock is configured as `afterFooter` (default), render its live lines
			// cleanly below our status line so the status bar stays right under `> _`.
			let renderDockAfter:
				| ((width: number, activeTheme: Theme) => string[])
				| undefined;
			let detachDock: (() => void) | undefined;
			let disposed = false;

			const attachDock = () => {
				if (disposed || !pi.events) return;
				detachDock?.();
				detachDock = undefined;
				renderDockAfter = undefined;
				pi.events.emit(DOCK_FOOTER_ATTACH_CHANNEL, {
					version: DOCK_PROTOCOL_VERSION,
					requestRender: () => tuiHandle.requestRender(),
					onAttached(
						renderLines: (width: number, activeTheme: Theme) => string[],
						dispose: () => void,
					) {
						if (disposed) {
							dispose();
							return;
						}
						renderDockAfter = renderLines;
						detachDock = dispose;
						tuiHandle.requestRender();
					},
				});
			};
			attachDock();
			const unsubDockReady = pi.events?.on(DOCK_HOST_READY_CHANNEL, () => {
				attachDock();
			});

			return {
				invalidate: () => tuiHandle.requestRender(),
				render: (width: number) => {
					const statusLine = renderStatusLine(width, theme, data);
					const extra = renderDockAfter?.(width, theme) ?? [];
					return extra.length > 0 ? [statusLine, ...extra] : [statusLine];
				},
				dispose: () => {
					disposed = true;
					unsubDockReady?.();
					detachDock?.();
					detachDock = undefined;
					renderDockAfter = undefined;
					unsub?.();
				},
			};
		},
	);

	if (renderAbove) {
		ctx.ui.setWidget(
			MAESTRO_STATUS_WIDGET_KEY,
			(tuiHandle: TUI, theme: Theme) => {
				widgetTui = tuiHandle;
				return {
					invalidate: () => tuiHandle.requestRender(),
					render: (width: number) => [
						renderStatusLine(width, theme, footerData),
					],
				};
			},
			{ placement: "aboveEditor" },
		);
	}

	return () => {
		widgetTui?.requestRender();
		footerTui?.requestRender();
	};
}
