/**
 * next-prompt — OMP 19 entry (host-specific).
 *
 * Imports only host surfaces OMP 19.3 serves: the legacy Pi barrel for
 * config locations plus the host's `canonicalKeyId` normalizer, and the
 * host pi-tui text helpers for width. OMP 19 removed the custom-editor API
 * and its pi-tui root no longer exports the editor component, the key
 * matcher, or width helpers, so this entry has no CustomEditor and no raw
 * matcher: commands match the canonical ids from `ctx.ui.composer` key
 * events. The shared controller lives in `src/core.ts` and receives the
 * host surfaces as this entry's adapter.
 */
import {
	CONFIG_DIR_NAME,
	canonicalKeyId,
	getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import {
	CURSOR_MARKER,
	createNextPromptExtension,
	type HostAdapter,
} from "./src/core.ts";

export * from "./src/core.ts";

const adapter: HostAdapter = {
	kind: "omp19",
	configDirName: CONFIG_DIR_NAME,
	getAgentDir,
	cursorMarker: CURSOR_MARKER,
	canonicalKeyId,
	visibleWidth,
	truncateToWidth: (text, maxWidth) => truncate(text, maxWidth, ""),
};

const extension = createNextPromptExtension(adapter);

export default extension;
