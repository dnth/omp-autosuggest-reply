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
	hasEditorAttachments(ui, incomingText) {
		const widgetUI = ui as unknown as {
			setWidget(
				key: string,
				content?: (tui: TUI) => { render(): string[]; invalidate(): void },
			): void;
		};
		const key = "next-prompt-attachment-check";
		let hasAttachments: boolean | undefined;
		widgetUI.setWidget(key, (tui) => {
			let editor = tui.getFocused();
			type Component = NonNullable<typeof editor>;
			const ownsFocus = (component: Component, target: Component | null) =>
				target !== null && (component === target ||
					(component as Component & { ownsOverlayFocusTarget?(target: Component): boolean })
						.ownsOverlayFocusTarget?.(target) === true);
			if (incomingText !== undefined) {
				for (let i = tui.overlayStack.length - 1; i >= 0; i--) {
					const { component, preFocus } = tui.overlayStack[i]!;
					if (ownsFocus(component, editor)) editor = preFocus;
				}
			}
			if (editor instanceof CustomEditor && editor.getText() === ui.getEditorText()) {
				const overlayOwnsFocus = tui.overlayStack.some(({ component }) => ownsFocus(component, editor));
				if (!overlayOwnsFocus) {
					const composer = editor as CustomEditor & {
						composerChips?(): readonly unknown[];
						readonly atoms?: ReadonlyMap<string, string>;
						pendingImages?: readonly unknown[];
					};
					if (incomingText === undefined) {
						const chips = composer.composerChips?.();
						if (chips !== undefined) hasAttachments = chips.length > 0;
					} else if (composer.atoms !== undefined) {
						const imageCount = composer.pendingImages?.length ?? 0;
						hasAttachments = /\[Paste #[1-9]\d*(?:, (?:\+\d+ lines|\d+ chars))?\]/.test(incomingText) ||
							[...incomingText.matchAll(/\[(?:Image|Video) #([1-9]\d*)(?:,[^\]\n]*)?\]/g)]
								.some((match) => Number(match[1]) <= imageCount) ||
							[...composer.atoms.keys()].some((label) => incomingText.includes(label));
					}
				}
			}
			return { render: () => [], invalidate: () => {} };
		});
		widgetUI.setWidget(key);
		return hasAttachments;
	},
};

const extension = createNextPromptExtension(adapter);

export default extension;
