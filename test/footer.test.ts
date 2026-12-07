import type {
	ExtensionAPI,
	ExtensionContext,
	ReadonlyFooterDataProvider,
	Theme,
} from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import {
	contextLabel,
	installMaestroFooter,
	MAESTRO_STATUS_WIDGET_KEY,
	parseFooterPlacement,
} from "../packages/maestro/src/footer.js";

describe("Maestro footer", () => {
	it("shows current context occupancy rather than cumulative token usage", () => {
		const ctx = {
			getContextUsage: () => ({
				tokens: 341_000,
				contextWindow: 1_100_000,
				percent: 31,
			}),
		} as unknown as ExtensionContext;
		expect(contextLabel(ctx)).toEqual({ text: "341k/1.1m", color: "muted" });
	});

	it("defaults footer placement to below and validates settings strictly", () => {
		expect(parseFooterPlacement(undefined)).toBe("below");
		expect(parseFooterPlacement("below")).toBe("below");
		expect(parseFooterPlacement("above")).toBe("above");
		expect(parseFooterPlacement("invalid")).toBe("below");
	});

	it("renders in the bottom footer by default and moves above editor when placement is above", () => {
		let footerFactory:
			| ((
					tui: TUI,
					theme: Theme,
					data: ReadonlyFooterDataProvider,
			  ) => { render(w: number): string[] })
			| undefined;
		let widgetFactory:
			| ((tui: TUI, theme: Theme) => { render(w: number): string[] })
			| undefined;
		let widgetPlacement: string | undefined;

		const pi = {
			getThinkingLevel: () => "medium",
		} as unknown as ExtensionAPI;

		const ctx = {
			hasUI: true,
			cwd: "/tmp/demo-repo",
			model: { id: "gpt-6.2-sol", name: "GPT 6.2 Sol" },
			getContextUsage: () => ({
				tokens: 42_000,
				contextWindow: 200_000,
				percent: 21,
			}),
			ui: {
				setFooter: vi.fn((factory: typeof footerFactory) => {
					footerFactory = factory;
				}),
				setWidget: vi.fn(
					(
						key: string,
						factory: typeof widgetFactory,
						opts?: { placement?: string },
					) => {
						if (key === MAESTRO_STATUS_WIDGET_KEY) {
							widgetFactory = factory;
							widgetPlacement = opts?.placement;
						}
					},
				),
			},
		} as unknown as ExtensionContext;

		const fakeTui = { requestRender: vi.fn() } as unknown as TUI;
		const plainTheme = {
			fg: (_c: string, text: string) => text,
			bold: (text: string) => text,
		} as unknown as Theme;
		const footerData = {
			getGitBranch: () => "main",
			onBranchChange: () => () => {},
		} as unknown as ReadonlyFooterDataProvider;

		// Default: below editor in normal footer.
		installMaestroFooter({ pi, ctx, mode: () => "auto" });
		const defaultBottom = footerFactory?.(fakeTui, plainTheme, footerData);
		const defaultLines = defaultBottom?.render(100) ?? [];
		expect(defaultLines).toHaveLength(1);
		expect(defaultLines[0]).toContain("/tmp/demo-repo (main)");
		expect(widgetFactory).toBeUndefined();

		// When pi-dock attaches in afterFooter mode, dock lines render below status line.
		const handlers = new Map<string, Set<(raw: unknown) => void>>();
		const piWithEvents = {
			getThinkingLevel: () => "medium",
			events: {
				emit(channel: string, payload: unknown) {
					for (const fn of handlers.get(channel) ?? []) fn(payload);
				},
				on(channel: string, fn: (raw: unknown) => void) {
					const set = handlers.get(channel) ?? new Set();
					set.add(fn);
					handlers.set(channel, set);
					return () => set.delete(fn);
				},
			},
		} as unknown as ExtensionAPI;
		handlers.set(
			"pi-dock:v1:footer-attach",
			new Set([
				(raw: unknown) => {
					const payload = raw as {
						onAttached: (
							fn: (w: number, t: Theme) => string[],
							dispose: () => void,
						) => void;
					};
					payload.onAttached(
						() => ["  ● main", "  ○ reviewer  running"],
						() => {},
					);
				},
			]),
		);
		installMaestroFooter({ pi: piWithEvents, ctx, mode: () => "auto" });
		const composed = footerFactory?.(fakeTui, plainTheme, footerData);
		const composedLines = composed?.render(100) ?? [];
		expect(composedLines).toHaveLength(3);
		expect(composedLines[0]).toContain("/tmp/demo-repo (main)");
		expect(composedLines[1]).toContain("● main");
		expect(composedLines[2]).toContain("○ reviewer");

		// Configured: above editor widget + empty bottom footer.
		installMaestroFooter({ pi, ctx, mode: () => "auto", placement: "above" });
		expect(widgetPlacement).toBe("aboveEditor");
		const emptyBottom = footerFactory?.(fakeTui, plainTheme, footerData);
		expect(emptyBottom?.render(100)).toEqual([]);

		const aboveComponent = widgetFactory?.(fakeTui, plainTheme);
		const aboveLines = aboveComponent?.render(100) ?? [];
		expect(aboveLines).toHaveLength(1);
		expect(aboveLines[0]).toContain("/tmp/demo-repo (main)");
		expect(aboveLines[0]).toContain("42k/200k");
		expect(aboveLines[0]).toContain("GPT 6.2 Sol (medium)");
		expect(aboveLines[0]).toContain("auto");
	});
});
