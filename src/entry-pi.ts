/**
 * next-prompt — pi entry (host-specific).
 *
 * Imports pi's own packages natively: matchesKey/width/marker from
 * `@earendil-works/pi-tui` and the editor plus config locations from
 * `@earendil-works/pi-coding-agent`. The shared controller lives in
 * `core.ts` and receives them as this entry's adapter.
 */
import {
	CONFIG_DIR_NAME,
	CustomEditor,
	getAgentDir,
} from "@earendil-works/pi-coding-agent";
import {
	CURSOR_MARKER,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	type KeyId,
} from "@earendil-works/pi-tui";
import { createNextPromptExtension, type HostAdapter } from "./core.ts";

export * from "./core.ts";

const adapter: HostAdapter = {
	kind: "pi",
	configDirName: CONFIG_DIR_NAME,
	getAgentDir,
	cursorMarker: CURSOR_MARKER,
	matchesKey: (data, keyId) => matchesKey(data, keyId as KeyId),
	visibleWidth,
	truncateToWidth: (text, maxWidth) => truncateToWidth(text, maxWidth, ""),
	CustomEditor,
};

const extension = createNextPromptExtension(adapter);

export default extension;
