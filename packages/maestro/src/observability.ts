import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ModeName } from "@vegardx/pi-contracts";
import {
	getConfigString,
	readLayeredExtensionConfig,
} from "@vegardx/pi-settings";
import { installMaestroFooter, parseFooterPlacement } from "./footer.js";

export function installMaestroObservability(
	pi: ExtensionAPI,
	mode: () => ModeName,
): void {
	pi.on("session_start", (_event, ctx) => {
		const { merged } = readLayeredExtensionConfig(ctx.cwd, undefined, {
			projectTrusted: ctx.isProjectTrusted(),
		});
		const placement = parseFooterPlacement(
			getConfigString(merged, "maestro", "footer.placement", "below"),
		);
		installMaestroFooter({ pi, ctx, mode, placement });
	});
}
