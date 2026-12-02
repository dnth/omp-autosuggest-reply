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

type EditorEditAction = (typeof editorEditActions)[number];

export function createOmp19Adapter(
	host: HostMetrics & Required<Pick<HostAdapter, "configDirName" | "getAgentDir" | "canonicalKeyId">>,
	widgetActionOf: (id: string, actions: readonly EditorEditAction[]) => EditorEditAction | undefined,
): HostAdapter {
	return {
		...host,
		isDeleteKey: (id) => {
			const exact = widgetActionOf(id, editorEditActions);
			const action = exact ?? (id === "shift+backspace" || id === "shift+delete"
				? widgetActionOf(id.slice(6), editorEditActions)
				: undefined);
			return action?.startsWith("editor.delete") ?? false;
		},
	};
}
