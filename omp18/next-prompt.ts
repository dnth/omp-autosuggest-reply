/**
 * next-prompt — OMP 18 entry (host-specific).
 *
 * Imports OMP 18's own packages natively: everything from the host-bundled
 * `@oh-my-pi/pi-tui` and the editor plus config locations from the legacy
 * `@earendil-works/pi-coding-agent` barrel. OMP's legacy import remapping
 * serves the bundled copies. The shared controller lives in `../src/core.ts`
 * and receives them as this entry's adapter.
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
	type TUI,
} from "@oh-my-pi/pi-tui";
import { createNextPromptExtension, type HostAdapter } from "../src/core.ts";

export * from "../src/core.ts";

const adapter: HostAdapter = {
	configDirName: CONFIG_DIR_NAME,
	getAgentDir,
	cursorMarker: CURSOR_MARKER,
	matchesKey: (data, keyId) => matchesKey(data, keyId as KeyId),
	visibleWidth,
	truncateToWidth: (text, maxWidth) => truncateToWidth(text, maxWidth, ""),
	CustomEditor,
	hasEditorAttachments(ui) {
		const widgetUI = ui as unknown as {
			setWidget(
				key: string,
				content?: (tui: TUI) => { render(): string[]; invalidate(): void },
			): void;
		};
		const key = "next-prompt-attachment-check";
		let hasAttachments = false;
		widgetUI.setWidget(key, (tui) => {
			const editor = tui.getFocused() as { composerChips?(): readonly unknown[] } | null;
			hasAttachments = (editor?.composerChips?.().length ?? 0) > 0;
			return { render: () => [], invalidate: () => {} };
		});
		widgetUI.setWidget(key);
		return hasAttachments;
	},
};

const extension = createNextPromptExtension(adapter);

export default extension;
