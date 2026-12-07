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

	it("renders the status line above the editor and empties the bottom footer", () => {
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

		installMaestroFooter({ pi, ctx, mode: () => "auto" });

		const fakeTui = { requestRender: vi.fn() } as unknown as TUI;
		const plainTheme = {
			fg: (_c: string, text: string) => text,
			bold: (text: string) => text,
		} as unknown as Theme;
		const footerData = {
			getGitBranch: () => "main",
			onBranchChange: () => () => {},
		} as unknown as ReadonlyFooterDataProvider;

		expect(widgetPlacement).toBe("aboveEditor");
		const bottomComponent = footerFactory?.(fakeTui, plainTheme, footerData);
		expect(bottomComponent?.render(100)).toEqual([]);

		const aboveComponent = widgetFactory?.(fakeTui, plainTheme);
		const lines = aboveComponent?.render(100) ?? [];
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("/tmp/demo-repo (main)");
		expect(lines[0]).toContain("42k/200k");
		expect(lines[0]).toContain("GPT 6.2 Sol (medium)");
		expect(lines[0]).toContain("auto");
	});
});
