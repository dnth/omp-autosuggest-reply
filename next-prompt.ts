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
import { widgetActionOf } from "@oh-my-pi/pi-tui/term/keymap";
import { createNextPromptExtension, type HostAdapter } from "./src/core.ts";

export * from "./src/core.ts";

const editorEditActions = [
	"editor.deleteCharBackward",
	"editor.deleteCharForward",
	"editor.deleteWordBackward",
	"editor.deleteWordForward",
	"editor.deleteToLineStart",
	"editor.deleteToLineEnd",
	"editor.yank",
	"editor.yankPop",
	"editor.undo",
] as const;

const adapter: HostAdapter = {
	configDirName: CONFIG_DIR_NAME,
	getAgentDir,
	canonicalKeyId,
	isDeleteKey: (id) => {
		const exact = widgetActionOf(id, editorEditActions);
		const action = exact ?? (id === "shift+backspace" || id === "shift+delete"
			? widgetActionOf(id.slice(6), editorEditActions)
			: undefined);
		return action?.startsWith("editor.delete") ?? false;
	},
	visibleWidth,
	truncateToWidth: (text, maxWidth) => truncate(text, maxWidth, ""),
};

const extension = createNextPromptExtension(adapter);

export default extension;
