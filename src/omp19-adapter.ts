import type { HostAdapter, HostMetrics } from "./core.ts";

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

const editorMotionActions = [
	"editor.cursorLeft", "editor.cursorRight",
	"editor.cursorWordLeft", "editor.cursorWordRight",
	"editor.cursorLineStart", "editor.cursorLineEnd",
	"editor.cursorUp", "editor.cursorDown", "editor.pageUp", "editor.pageDown",
] as const;

type EditorAction = (typeof editorEditActions | typeof editorMotionActions)[number] |
	"editor.selectAll" | "editor.newLine";

export function createOmp19Adapter(
	host: HostMetrics & Required<Pick<HostAdapter, "configDirName" | "getAgentDir" | "canonicalKeyId">>,
	widgetActionOf: (id: string, actions: readonly EditorAction[]) => EditorAction | undefined,
): HostAdapter {
	return {
		...host,
		isDeleteKey: (id, raw) => {
			const unshifted = id.replace(/(^|\+)shift\+(?=.)/, "$1");
			if (
				widgetActionOf(id, ["editor.selectAll"]) ||
				widgetActionOf(id, editorMotionActions) ||
				(unshifted !== id && id !== "shift+enter" && widgetActionOf(unshifted, editorMotionActions)) ||
				widgetActionOf(id, ["editor.newLine"]) ||
				id === "alt+enter" || id === "ctrl+enter" || (id === "enter" && raw === "\n")
			) return false;
			const exact = widgetActionOf(id, editorEditActions);
			const action = exact ?? (id === "shift+backspace" || id === "shift+delete"
				? widgetActionOf(id.slice(6), editorEditActions)
				: undefined);
			return action?.startsWith("editor.delete") ?? false;
		},
	};
}
