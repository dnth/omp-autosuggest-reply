/**
 * next-prompt — OMP 19 entry (host-specific).
 *
 * OMP 19 removed the custom-editor API, and its pi-tui root no longer
 * exports the key or width helpers. The adapter uses the host's dedicated
 * width and keymap subpaths. Key matching uses canonical IDs from the
 * composer, with a raw fallback for host-preempted Left and Escape.
 */
import {
	CONFIG_DIR_NAME,
	canonicalKeyId,
	getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { widgetActionOf } from "@oh-my-pi/pi-tui/term/keymap";
import { createNextPromptExtension } from "./src/core.ts";
import { createOmp19Adapter } from "./src/omp19-adapter.ts";

export * from "./src/core.ts";

const adapter = createOmp19Adapter({
	configDirName: CONFIG_DIR_NAME,
	getAgentDir,
	canonicalKeyId,
	visibleWidth,
	truncateToWidth: (text, maxWidth) => truncate(text, maxWidth, ""),
}, widgetActionOf);

const extension = createNextPromptExtension(adapter);

export default extension;
