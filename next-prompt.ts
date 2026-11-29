/**
 * next-prompt — next-prompt suggestion extension for pi and Oh My Pi (OMP).
 *
 * Interactive-only (see F-03): when the input editor is empty after an agent
 * turn has fully settled, computes up to three distinct next instructions
 * the user might type and shows the first (config `autoSuggest`, default
 * true). With `autoSuggest: false` nothing computes on settle — press the
 * suggest key (default `ctrl+down`) or run `/autosuggest-reply suggest` to
 * compute one batch on demand. Three render modes (config
 * `renderMode`, default "widget"):
 *   - "widget": a colored below-editor line `↳ next: <suggestion>  (Enter · 1/3 ←→)`.
 *   - "ghost":  inline greyed ghost text in the input box after the caret.
 *   - "both":   inline ghost AND the below-editor line.
 * All three render modes run on Pi and OMP 18. OMP 19 removed the custom-editor
 * API, so `ghost`/`both` start as `widget` there with a one-time warning. On Pi
 * a ghost failure restores the captured prior owner; OMP 18 restores the default
 * editor, and another custom-editor extension installed first in the same OMP
 * session is not detected (last installer wins).
 *
 * The accept key (default `enter`, configurable) is handled editor-independently:
 * OMP 19 reports canonical key ids through `ctx.ui.composer.addKeyHandler`; Pi
 * and OMP 18 register a global `ctx.ui.onTerminalInput` listener fed by the key
 * matcher below. Both swallow the accept key and fill the editor via
 * `ctx.ui.setEditorText`. Enter on an empty editor
 * with a visible suggestion fills the box and does not submit. While a
 * suggestion is showing and the editor is empty, left/right (or Alt+< / Alt+>)
 * wrap through that turn's batch (one model call, no extra fetches). A new
 * settle discards the previous batch.
 * Any other key dismisses the suggestion immediately; deleting back to empty
 * re-arms the last suggestion after `rearmDelayMs` (default 2000, no new
 * model call). No suggestion while streaming.
 *
 * Config (all optional), merged global + project. Project config is only
 * honored when the project is trusted, and global privacy settings
 * (`allowCrossProvider`, `maxTranscriptChars`) act as policy floors that
 * project config can tighten but never loosen. The config root comes from the
 * host-provided CONFIG_DIR_NAME:
 *   Pi global:  ~/.pi/agent/next-prompt.json        OMP global:  ~/.omp/agent/next-prompt.json
 *   Pi project: <cwd>/.pi/next-prompt.json          OMP project: <cwd>/.omp/next-prompt.json
 *
 * Cross-destination disclosure (configured suggestion model on a different
 * provider, endpoint, or model route than the active model) is controlled by
 * `allowCrossProvider`. It defaults to false. Setting it to true is explicit
 * global consent: the configured model is used without another prompt.
 *
 * Host differences (see the compatibility boundary section):
 *   - interactive check: Pi `ctx.mode === "tui"` vs OMP `ctx.hasUI === true`;
 *   - completion lifecycle: Pi `agent_settled` vs OMP terminal `agent_end`
 *     (skipped when `event.willContinue === true`);
 *   - completion transport: Pi `modelRegistry.complete` vs OMP
 *     `completeSimple` from the remapped legacy pi-ai module + the registry's
 *     auth resolver;
 *   - editor ownership: Pi can capture/restore `getEditorComponent()`; OMP 18
 *     has no such API, and OMP 19 removed custom editors entirely, hence the
 *     widget fallback there;
 *   - input surface: Pi and OMP 18 deliver raw terminal bytes
 *     (`ctx.ui.onTerminalInput`); OMP 19 delivers decoded key ids
 *     (`ctx.ui.composer.addKeyHandler`);
 *   - project trust: Pi gates project config on `isProjectTrusted()`; OMP has
 *     no project-trust API and follows the configuration loader default.
 *
 * @module next-prompt
 */

import {
	existsSync,
	readFileSync,
	writeFileSync,
	mkdirSync,
	lstatSync,
	renameSync,
	chmodSync,
	rmSync,
} from "node:fs";
import { dirname, join } from "node:path";

// Namespace access, not named imports: OMP 19 still serves the legacy Pi module
// (so CONFIG_DIR_NAME/getAgentDir resolve) but dropped the pi-tui component
// re-exports, and a named import of a missing export fails Bun's static export
// check at load time. Everything this extension uses beyond the two values is
// type-only or feature-detected at runtime.
import * as piCodingAgent from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type {
	Api,
	AssistantMessage,
	Context,
	Message,
	Model,
	UserMessage,
} from "@earendil-works/pi-ai";

const { CONFIG_DIR_NAME, getAgentDir } = piCodingAgent;

/**
 * OMP 19 dropped the pi-tui component exports from its legacy Pi module, so the
 * custom editor this extension subclasses may be absent. It is only needed for
 * `ghost`/`both`; widget mode needs nothing from pi-tui. `undefined` on OMP 19+.
 */
// Unchecked cast: OMP 19 serves the same module without this export, and the
// namespace's static type (Pi/18) cannot express "present on some hosts".
const legacyCodingAgentExports = piCodingAgent as { CustomEditor?: unknown };
const HostCustomEditor: unknown = legacyCodingAgentExports.CustomEditor;

/**
 * Cursor marker pi-tui emits in an editor's rendered lines. Copied value
 * (pi-tui 0.84 `tui.ts`); the package itself can no longer be imported because
 * OMP 19 rejects every pi-tui specifier at extension load time.
 */
export const CURSOR_MARKER = "\x1b_pi:c\x07";

// ---------------------------------------------------------------------------
// Terminal width (host-independent)
// ---------------------------------------------------------------------------
// Pi-tui's visibleWidth/truncateToWidth cannot be imported on OMP 19. These
// cover the same job for our inputs, which are terminal-sanitized text (no
// escape sequences) after sanitizeTerminalText().

const graphemeSegmenter = new Intl.Segmenter(undefined, {
	granularity: "grapheme",
});

/** Graphemes rendered in two terminal cells: CJK, Hangul, fullwidth, emoji. */
const WIDE_GRAPHEME =
	/[\u1100-\u115f\u2e80-\u303e\u3041-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]|[\p{Emoji_Presentation}]|[\u{20000}-\u{3fffd}]/u;

/** A grapheme made only of combining marks, joiners, or variation selectors. */
const ZERO_WIDTH_GRAPHEME =
	/^[\p{M}\u200b-\u200f\u2060-\u2064\u206a-\u206f\ufe00-\ufe0f\u{e0100}-\u{e01ef}]+$/u;

function graphemeWidth(grapheme: string): number {
	if (ZERO_WIDTH_GRAPHEME.test(grapheme)) return 0;
	return WIDE_GRAPHEME.test(grapheme) ? 2 : 1;
}

/** Display width of sanitized text; tabs count as three columns (pi-tui). */
export function visibleWidth(text: string): number {
	if (text.length === 0) return 0;
	let width = 0;
	for (const { segment } of graphemeSegmenter.segment(
		stripAnsi(text).replace(/\t/g, "   "),
	)) {
		width += graphemeWidth(segment);
	}
	return width;
}

/**
 * Cut sanitized text to `maxWidth` columns at a grapheme boundary. `ellipsis`
 * is appended when a cut happens and is itself included in the budget.
 */
export function truncateToWidth(
	text: string,
	maxWidth: number,
	ellipsis = "",
): string {
	if (maxWidth <= 0) return "";
	if (visibleWidth(text) <= maxWidth) return text;
	const ellipsisWidth = visibleWidth(ellipsis);
	if (ellipsisWidth >= maxWidth) {
		return truncateToWidth(ellipsis, maxWidth);
	}
	let width = 0;
	let out = "";
	for (const { segment } of graphemeSegmenter.segment(text)) {
		const next = graphemeWidth(segment);
		if (width + next + ellipsisWidth > maxWidth) break;
		out += segment;
		width += next;
	}
	return `${out}${ellipsis}`;
}

// ---------------------------------------------------------------------------
// Terminal key matching (host-independent)
// ---------------------------------------------------------------------------
// OMP 19 replaced raw terminal-input matching with the composer key hook
// (`ctx.ui.composer.addKeyHandler`, which reports a canonical key id); hosts
// without that hook (Pi 0.84, OMP 18) only deliver raw bytes. Since no pi-tui
// import survives on OMP 19, the matcher those hosts need lives here: the
// subset of pi-tui 0.84's `matchesKey` (MIT) this extension's config ids use.
// `kittyProtocolActive` is assumed false, keeping the legacy escape forms a
// terminal without the kitty protocol sends; protocol sequences always match.

const KEY_MODIFIER = { shift: 1, alt: 2, ctrl: 4, super: 8 } as const;
/** Caps Lock + Num Lock bits, present in kitty modifier values. */
const KEY_LOCK_MASK = 64 + 128;
const kittyProtocolActive = false;

const KEY_CODEPOINTS = {
	escape: 27,
	tab: 9,
	enter: 13,
	space: 32,
	backspace: 127,
	kpEnter: 57414,
} as const;

const ARROW_CODEPOINTS = { up: -1, down: -2, right: -3, left: -4 } as const;

const FUNCTIONAL_CODEPOINTS = {
	delete: -10,
	insert: -11,
	pageUp: -12,
	pageDown: -13,
	home: -14,
	end: -15,
} as const;

/** Kitty private-use codepoints → the equivalent functional key. */
const KITTY_FUNCTIONAL_EQUIVALENTS = new Map<number, number>([
	[57399, 48],
	[57400, 49],
	[57401, 50],
	[57402, 51],
	[57403, 52],
	[57404, 53],
	[57405, 54],
	[57406, 55],
	[57407, 56],
	[57408, 57],
	[57409, 46],
	[57410, 47],
	[57411, 42],
	[57412, 45],
	[57413, 43],
	[57415, 61],
	[57416, 44],
	[57417, ARROW_CODEPOINTS.left],
	[57418, ARROW_CODEPOINTS.right],
	[57419, ARROW_CODEPOINTS.up],
	[57420, ARROW_CODEPOINTS.down],
	[57421, FUNCTIONAL_CODEPOINTS.pageUp],
	[57422, FUNCTIONAL_CODEPOINTS.pageDown],
	[57423, FUNCTIONAL_CODEPOINTS.home],
	[57424, FUNCTIONAL_CODEPOINTS.end],
	[57425, FUNCTIONAL_CODEPOINTS.insert],
	[57426, FUNCTIONAL_CODEPOINTS.delete],
]);

/** Punctuation a key id may name directly (US layout). */
const SYMBOL_KEYS: Record<string, true> = {
	"`": true,
	"-": true,
	"=": true,
	"[": true,
	"]": true,
	"\\": true,
	";": true,
	"'": true,
	",": true,
	".": true,
	"/": true,
	"!": true,
	"@": true,
	"#": true,
	"$": true,
	"%": true,
	"^": true,
	"&": true,
	"*": true,
	"(": true,
	")": true,
	"_": true,
	"+": true,
	"|": true,
	"~": true,
	"{": true,
	"}": true,
	":": true,
	"<": true,
	">": true,
	"?": true,
};

const LEGACY_KEY_SEQUENCES: Record<string, readonly string[]> = {
	up: ["\x1b[A", "\x1bOA"],
	down: ["\x1b[B", "\x1bOB"],
	right: ["\x1b[C", "\x1bOC"],
	left: ["\x1b[D", "\x1bOD"],
	home: ["\x1b[H", "\x1bOH", "\x1b[1~", "\x1b[7~"],
	end: ["\x1b[F", "\x1bOF", "\x1b[4~", "\x1b[8~"],
	insert: ["\x1b[2~"],
	delete: ["\x1b[3~"],
	pageUp: ["\x1b[5~", "\x1b[[5~"],
	pageDown: ["\x1b[6~", "\x1b[[6~"],
	clear: ["\x1b[E", "\x1bOE"],
	f1: ["\x1bOP", "\x1b[11~", "\x1b[[A"],
	f2: ["\x1bOQ", "\x1b[12~", "\x1b[[B"],
	f3: ["\x1bOR", "\x1b[13~", "\x1b[[C"],
	f4: ["\x1bOS", "\x1b[14~", "\x1b[[D"],
	f5: ["\x1b[15~", "\x1b[[E"],
	f6: ["\x1b[17~"],
	f7: ["\x1b[18~"],
	f8: ["\x1b[19~"],
	f9: ["\x1b[20~"],
	f10: ["\x1b[21~"],
	f11: ["\x1b[23~"],
	f12: ["\x1b[24~"],
};

const LEGACY_SHIFT_SEQUENCES: Record<string, readonly string[]> = {
	up: ["\x1b[a"],
	down: ["\x1b[b"],
	right: ["\x1b[c"],
	left: ["\x1b[d"],
	clear: ["\x1b[e"],
	insert: ["\x1b[2$"],
	delete: ["\x1b[3$"],
	pageUp: ["\x1b[5$"],
	pageDown: ["\x1b[6$"],
	home: ["\x1b[7$"],
	end: ["\x1b[8$"],
};

const LEGACY_CTRL_SEQUENCES: Record<string, readonly string[]> = {
	up: ["\x1bOa"],
	down: ["\x1bOb"],
	right: ["\x1bOc"],
	left: ["\x1bOd"],
	clear: ["\x1bOe"],
	insert: ["\x1b[2^"],
	delete: ["\x1b[3^"],
	pageUp: ["\x1b[5^"],
	pageDown: ["\x1b[6^"],
	home: ["\x1b[7^"],
	end: ["\x1b[8^"],
};

interface ParsedKeyId {
	key: string;
	ctrl: boolean;
	shift: boolean;
	alt: boolean;
	super: boolean;
}

interface ParsedKittySequence {
	codepoint: number;
	baseLayoutKey?: number;
	modifier: number;
}

function parseKeyId(keyId: string): ParsedKeyId | null {
	const parts = keyId.toLowerCase().split("+");
	const key = parts[parts.length - 1];
	if (!key) return null;
	return {
		key,
		ctrl: parts.includes("ctrl"),
		shift: parts.includes("shift"),
		alt: parts.includes("alt"),
		super: parts.includes("super"),
	};
}

function normalizeKittyFunctionalCodepoint(codepoint: number): number {
	return KITTY_FUNCTIONAL_EQUIVALENTS.get(codepoint) ?? codepoint;
}

function normalizeShiftedLetterIdentityCodepoint(
	codepoint: number,
	modifier: number,
): number {
	const effectiveModifier = modifier & ~KEY_LOCK_MASK;
	if (
		(effectiveModifier & KEY_MODIFIER.shift) !== 0 &&
		codepoint >= 65 &&
		codepoint <= 90
	) {
		return codepoint + 32;
	}
	return codepoint;
}

function parseKittySequence(data: string): ParsedKittySequence | null {
	// CSI-u: ESC [ codepoint(:shifted)?(:base)? (;modifier)? (:event)? u
	const csiU = /^\x1b\[(\d+)(?::(\d*))?(?::(\d+))?(?:;(\d+))?(?::(\d+))?u$/.exec(
		data,
	);
	if (csiU) {
		return {
			codepoint: Number.parseInt(csiU[1]!, 10),
			baseLayoutKey: csiU[3] ? Number.parseInt(csiU[3], 10) : undefined,
			modifier:
				(csiU[4] ? Number.parseInt(csiU[4], 10) : 1) - 1,
		};
	}
	// Modified arrows: ESC [ 1 ; modifier (:event) ? A/B/C/D
	const arrow = /^\x1b\[1;(\d+)(?::\d+)?([ABCD])$/.exec(data);
	if (arrow) {
		const arrowCodes: Record<string, number> = {
			A: ARROW_CODEPOINTS.up,
			B: ARROW_CODEPOINTS.down,
			C: ARROW_CODEPOINTS.right,
			D: ARROW_CODEPOINTS.left,
		};
		return {
			codepoint: arrowCodes[arrow[2]!]!,
			modifier: Number.parseInt(arrow[1]!, 10) - 1,
		};
	}
	// Functional keys: ESC [ num (; modifier)? (:event)? ~
	const functional = /^\x1b\[(\d+)(?:;(\d+))?(?::\d+)?~$/.exec(data);
	if (functional) {
		const functionalCodes: Record<number, number> = {
			2: FUNCTIONAL_CODEPOINTS.insert,
			3: FUNCTIONAL_CODEPOINTS.delete,
			5: FUNCTIONAL_CODEPOINTS.pageUp,
			6: FUNCTIONAL_CODEPOINTS.pageDown,
			7: FUNCTIONAL_CODEPOINTS.home,
			8: FUNCTIONAL_CODEPOINTS.end,
		};
		const codepoint = functionalCodes[Number.parseInt(functional[1]!, 10)];
		if (codepoint !== undefined) {
			return {
				codepoint,
				modifier: (functional[2]
					? Number.parseInt(functional[2], 10)
					: 1) - 1,
			};
		}
	}
	// Modified home/end: ESC [ 1 ; modifier (:event) ? H/F
	const homeEnd = /^\x1b\[1;(\d+)(?::\d+)?([HF])$/.exec(data);
	if (homeEnd) {
		return {
			codepoint:
				homeEnd[2] === "H"
					? FUNCTIONAL_CODEPOINTS.home
					: FUNCTIONAL_CODEPOINTS.end,
			modifier: Number.parseInt(homeEnd[1]!, 10) - 1,
		};
	}
	return null;
}

function matchesKittySequence(
	data: string,
	expectedCodepoint: number,
	expectedModifier: number,
): boolean {
	const parsed = parseKittySequence(data);
	if (!parsed) return false;
	const actualMod = parsed.modifier & ~KEY_LOCK_MASK;
	const expectedMod = expectedModifier & ~KEY_LOCK_MASK;
	if (actualMod !== expectedMod) return false;
	const normalizedCodepoint = normalizeShiftedLetterIdentityCodepoint(
		normalizeKittyFunctionalCodepoint(parsed.codepoint),
		parsed.modifier,
	);
	const normalizedExpectedCodepoint = normalizeShiftedLetterIdentityCodepoint(
		normalizeKittyFunctionalCodepoint(expectedCodepoint),
		expectedModifier,
	);
	if (normalizedCodepoint === normalizedExpectedCodepoint) return true;
	// Non-Latin layouts may report the PC-101 base key as well; trust it only
	// when the reported codepoint is not itself a known letter or symbol.
	if (parsed.baseLayoutKey === expectedCodepoint) {
		const isLatinLetter =
			normalizedCodepoint >= 97 && normalizedCodepoint <= 122;
		const isKnownSymbol = Object.hasOwn(
			SYMBOL_KEYS,
			String.fromCharCode(normalizedCodepoint),
		);
		if (!isLatinLetter && !isKnownSymbol) return true;
	}
	return false;
}

function parseModifyOtherKeysSequence(
	data: string,
): { codepoint: number; modifier: number } | null {
	const match = /^\x1b\[27;(\d+);(\d+)~$/.exec(data);
	if (!match) return null;
	return {
		codepoint: Number.parseInt(match[2]!, 10),
		modifier: Number.parseInt(match[1]!, 10) - 1,
	};
}

function matchesModifyOtherKeys(
	data: string,
	expectedKeycode: number,
	expectedModifier: number,
): boolean {
	const parsed = parseModifyOtherKeysSequence(data);
	if (!parsed) return false;
	return (
		parsed.codepoint === expectedKeycode &&
		parsed.modifier === expectedModifier
	);
}

/** Raw 0x08 is Ctrl+Backspace on Windows Terminal and plain Backspace elsewhere. */
function matchesRawBackspace(data: string, expectedModifier: number): boolean {
	if (data === "\x7f") return expectedModifier === 0;
	if (data !== "\x08") return false;
	const windowsTerminal =
		Boolean(process.env.WT_SESSION) &&
		!process.env.SSH_CONNECTION &&
		!process.env.SSH_CLIENT &&
		!process.env.SSH_TTY;
	return windowsTerminal
		? expectedModifier === KEY_MODIFIER.ctrl
		: expectedModifier === 0;
}

function rawCtrlChar(key: string): string | null {
	const char = key.toLowerCase();
	const code = char.charCodeAt(0);
	if (
		(code >= 97 && code <= 122) ||
		char === "[" ||
		char === "\\" ||
		char === "]" ||
		char === "_"
	) {
		return String.fromCharCode(code & 0x1f);
	}
	if (char === "-") return String.fromCharCode(31);
	return null;
}

function isDigitKey(key: string): boolean {
	return key >= "0" && key <= "9";
}

function matchesPrintableModifyOtherKeys(
	data: string,
	expectedKeycode: number,
	expectedModifier: number,
): boolean {
	if (expectedModifier === 0) return false;
	const parsed = parseModifyOtherKeysSequence(data);
	if (!parsed || parsed.modifier !== expectedModifier) return false;
	return (
		normalizeShiftedLetterIdentityCodepoint(
			parsed.codepoint,
			parsed.modifier,
		) ===
		normalizeShiftedLetterIdentityCodepoint(
			expectedKeycode,
			expectedModifier,
		)
	);
}

function matchesLegacySequence(data: string, key: string): boolean {
	return (LEGACY_KEY_SEQUENCES[key] ?? []).includes(data);
}

function matchesLegacyModifierSequence(
	data: string,
	key: string,
	modifier: number,
): boolean {
	if (modifier === KEY_MODIFIER.shift) {
		return (LEGACY_SHIFT_SEQUENCES[key] ?? []).includes(data);
	}
	if (modifier === KEY_MODIFIER.ctrl) {
		return (LEGACY_CTRL_SEQUENCES[key] ?? []).includes(data);
	}
	return false;
}

/** Match raw terminal input against a pi-tui-style key id ("ctrl+up"). */
export function matchesKey(data: string, keyId: string): boolean {
	const parsed = parseKeyId(keyId);
	if (!parsed) return false;
	const { key, ctrl, shift, alt, super: superModifier } = parsed;
	let modifier = 0;
	if (shift) modifier |= KEY_MODIFIER.shift;
	if (alt) modifier |= KEY_MODIFIER.alt;
	if (ctrl) modifier |= KEY_MODIFIER.ctrl;
	if (superModifier) modifier |= KEY_MODIFIER.super;

	switch (key) {
		case "escape":
		case "esc":
			if (modifier !== 0) return false;
			return (
				data === "\x1b" ||
				matchesKittySequence(data, KEY_CODEPOINTS.escape, 0) ||
				matchesModifyOtherKeys(data, KEY_CODEPOINTS.escape, 0)
			);
		case "space":
			if (!kittyProtocolActive) {
				if (modifier === KEY_MODIFIER.ctrl && data === "\x00") return true;
				if (modifier === KEY_MODIFIER.alt && data === "\x1b ") return true;
			}
			if (modifier === 0) {
				return (
					data === " " ||
					matchesKittySequence(data, KEY_CODEPOINTS.space, 0) ||
					matchesModifyOtherKeys(data, KEY_CODEPOINTS.space, 0)
				);
			}
			return (
				matchesKittySequence(data, KEY_CODEPOINTS.space, modifier) ||
				matchesModifyOtherKeys(data, KEY_CODEPOINTS.space, modifier)
			);
		case "tab":
			if (modifier === KEY_MODIFIER.shift) {
				return (
					data === "\x1b[Z" ||
					matchesKittySequence(
						data,
						KEY_CODEPOINTS.tab,
						KEY_MODIFIER.shift,
					) ||
					matchesModifyOtherKeys(
						data,
						KEY_CODEPOINTS.tab,
						KEY_MODIFIER.shift,
					)
				);
			}
			if (modifier === 0) {
				return (
					data === "\t" ||
					matchesKittySequence(data, KEY_CODEPOINTS.tab, 0)
				);
			}
			return (
				matchesKittySequence(data, KEY_CODEPOINTS.tab, modifier) ||
				matchesModifyOtherKeys(data, KEY_CODEPOINTS.tab, modifier)
			);
		case "enter":
		case "return":
			if (modifier === KEY_MODIFIER.shift) {
				if (
					matchesKittySequence(
						data,
						KEY_CODEPOINTS.enter,
						KEY_MODIFIER.shift,
					) ||
					matchesKittySequence(
						data,
						KEY_CODEPOINTS.kpEnter,
						KEY_MODIFIER.shift,
					)
				) {
					return true;
				}
				if (
					matchesModifyOtherKeys(
						data,
						KEY_CODEPOINTS.enter,
						KEY_MODIFIER.shift,
					)
				) {
					return true;
				}
				if (kittyProtocolActive) {
					return data === "\x1b\r" || data === "\n";
				}
				return false;
			}
			if (modifier === KEY_MODIFIER.alt) {
				if (
					matchesKittySequence(
						data,
						KEY_CODEPOINTS.enter,
						KEY_MODIFIER.alt,
					) ||
					matchesKittySequence(
						data,
						KEY_CODEPOINTS.kpEnter,
						KEY_MODIFIER.alt,
					)
				) {
					return true;
				}
				if (
					matchesModifyOtherKeys(
						data,
						KEY_CODEPOINTS.enter,
						KEY_MODIFIER.alt,
					)
				) {
					return true;
				}
				if (!kittyProtocolActive) return data === "\x1b\r";
				return false;
			}
			if (modifier === 0) {
				return (
					data === "\r" ||
					(!kittyProtocolActive && data === "\n") ||
					data === "\x1bOM" ||
					matchesKittySequence(data, KEY_CODEPOINTS.enter, 0) ||
					matchesKittySequence(data, KEY_CODEPOINTS.kpEnter, 0)
				);
			}
			return (
				matchesKittySequence(data, KEY_CODEPOINTS.enter, modifier) ||
				matchesKittySequence(data, KEY_CODEPOINTS.kpEnter, modifier) ||
				matchesModifyOtherKeys(data, KEY_CODEPOINTS.enter, modifier)
			);
		case "backspace":
			if (modifier === KEY_MODIFIER.alt) {
				if (data === "\x1b\x7f" || data === "\x1b\b") return true;
				return (
					matchesKittySequence(
						data,
						KEY_CODEPOINTS.backspace,
						KEY_MODIFIER.alt,
					) ||
					matchesModifyOtherKeys(
						data,
						KEY_CODEPOINTS.backspace,
						KEY_MODIFIER.alt,
					)
				);
			}
			if (modifier === KEY_MODIFIER.ctrl) {
				if (matchesRawBackspace(data, KEY_MODIFIER.ctrl)) return true;
				return (
					matchesKittySequence(
						data,
						KEY_CODEPOINTS.backspace,
						KEY_MODIFIER.ctrl,
					) ||
					matchesModifyOtherKeys(
						data,
						KEY_CODEPOINTS.backspace,
						KEY_MODIFIER.ctrl,
					)
				);
			}
			if (modifier === 0) {
				return (
					matchesRawBackspace(data, 0) ||
					matchesKittySequence(data, KEY_CODEPOINTS.backspace, 0) ||
					matchesModifyOtherKeys(data, KEY_CODEPOINTS.backspace, 0)
				);
			}
			return (
				matchesKittySequence(
					data,
					KEY_CODEPOINTS.backspace,
					modifier,
				) ||
				matchesModifyOtherKeys(
					data,
					KEY_CODEPOINTS.backspace,
					modifier,
				)
			);
		case "insert":
		case "delete":
		case "home":
		case "end":
		case "pageup":
		case "pagedown": {
			const functionalKey =
				key === "pageup"
					? "pageUp"
					: key === "pagedown"
						? "pageDown"
						: key;
			const codepoint = FUNCTIONAL_CODEPOINTS[
				functionalKey as keyof typeof FUNCTIONAL_CODEPOINTS
			];
			if (modifier === 0) {
				return (
					matchesLegacySequence(data, functionalKey) ||
					matchesKittySequence(data, codepoint, 0)
				);
			}
			if (matchesLegacyModifierSequence(data, functionalKey, modifier)) {
				return true;
			}
			return matchesKittySequence(data, codepoint, modifier);
		}
		case "clear":
			if (modifier === 0) return matchesLegacySequence(data, "clear");
			return matchesLegacyModifierSequence(data, "clear", modifier);
		case "up":
		case "down":
		case "left":
		case "right": {
			const codepoint = ARROW_CODEPOINTS[key];
			const legacyName = key;
			if (modifier === KEY_MODIFIER.alt) {
				if (key === "up" && data === "\x1bp") return true;
				if (key === "down" && data === "\x1bn") return true;
				if (key === "left") {
					return (
						data === "\x1b[1;3D" ||
						(!kittyProtocolActive && data === "\x1bB") ||
						data === "\x1bb" ||
						matchesKittySequence(data, codepoint, KEY_MODIFIER.alt)
					);
				}
				if (key === "right") {
					return (
						data === "\x1b[1;3C" ||
						(!kittyProtocolActive && data === "\x1bF") ||
						data === "\x1bf" ||
						matchesKittySequence(data, codepoint, KEY_MODIFIER.alt)
					);
				}
				return matchesKittySequence(data, codepoint, KEY_MODIFIER.alt);
			}
			if (key === "left" && modifier === KEY_MODIFIER.ctrl) {
				return (
					data === "\x1b[1;5D" ||
					matchesLegacyModifierSequence(data, legacyName, modifier) ||
					matchesKittySequence(data, codepoint, modifier)
				);
			}
			if (key === "right" && modifier === KEY_MODIFIER.ctrl) {
				return (
					data === "\x1b[1;5C" ||
					matchesLegacyModifierSequence(data, legacyName, modifier) ||
					matchesKittySequence(data, codepoint, modifier)
				);
			}
			if (modifier === 0) {
				return (
					matchesLegacySequence(data, legacyName) ||
					matchesKittySequence(data, codepoint, 0)
				);
			}
			if (matchesLegacyModifierSequence(data, legacyName, modifier)) {
				return true;
			}
			return matchesKittySequence(data, codepoint, modifier);
		}
		case "f1":
		case "f2":
		case "f3":
		case "f4":
		case "f5":
		case "f6":
		case "f7":
		case "f8":
		case "f9":
		case "f10":
		case "f11":
		case "f12":
			return modifier === 0 && matchesLegacySequence(data, key);
		default:
			break;
	}
	// Single letters, digits, and symbols.
	if (
		key.length === 1 &&
		((key >= "a" && key <= "z") ||
			isDigitKey(key) ||
			Object.hasOwn(SYMBOL_KEYS, key))
	) {
		const codepoint = key.charCodeAt(0);
		const rawCtrl = rawCtrlChar(key);
		const isLetter = key >= "a" && key <= "z";
		const isDigit = isDigitKey(key);
		if (
			modifier === KEY_MODIFIER.ctrl + KEY_MODIFIER.alt &&
			!kittyProtocolActive &&
			rawCtrl
		) {
			if (data === `\x1b${rawCtrl}`) return true;
		}
		if (
			modifier === KEY_MODIFIER.alt &&
			!kittyProtocolActive &&
			(isLetter || isDigit || Object.hasOwn(SYMBOL_KEYS, key))
		) {
			if (data === `\x1b${key}`) return true;
		}
		if (modifier === KEY_MODIFIER.ctrl) {
			if (rawCtrl && data === rawCtrl) return true;
			return (
				matchesKittySequence(data, codepoint, KEY_MODIFIER.ctrl) ||
				matchesPrintableModifyOtherKeys(
					data,
					codepoint,
					KEY_MODIFIER.ctrl,
				)
			);
		}
		if (modifier === KEY_MODIFIER.shift + KEY_MODIFIER.ctrl) {
			return (
				matchesKittySequence(
					data,
					codepoint,
					KEY_MODIFIER.shift + KEY_MODIFIER.ctrl,
				) ||
				matchesPrintableModifyOtherKeys(
					data,
					codepoint,
					KEY_MODIFIER.shift + KEY_MODIFIER.ctrl,
				)
			);
		}
		if (modifier === KEY_MODIFIER.shift) {
			if (isLetter && data === key.toUpperCase()) return true;
			return (
				matchesKittySequence(data, codepoint, KEY_MODIFIER.shift) ||
				matchesPrintableModifyOtherKeys(
					data,
					codepoint,
					KEY_MODIFIER.shift,
				)
			);
		}
		if (modifier !== 0) {
			return (
				matchesKittySequence(data, codepoint, modifier) ||
				matchesPrintableModifyOtherKeys(data, codepoint, modifier)
			);
		}
		return data === key || matchesKittySequence(data, codepoint, 0);
	}
	return false;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface NextPromptModelConfig {
	provider: string;
	model: string;
}

export type RenderMode = "widget" | "ghost" | "both";

/**
 * Reasoning/thinking level for the suggestion model. Defined locally (not
 * imported from a host package) because Pi exports `ThinkingLevel` from
 * `@earendil-works/pi-ai` while OMP's remapped pi-ai does not; the string
 * values are identical on both hosts.
 */
export type ThinkingLevel =
	| "minimal"
	| "low"
	| "medium"
	| "high"
	| "xhigh"
	| "max";

export interface NextPromptConfig {
	/**
	 * Per-session starting state. Defaults to false: the extension is opt-in, so
	 * no suggestion/enhance input listeners are installed and no background model
	 * calls happen until the session is enabled here or with
	 * `/autosuggest-reply on`. Project config overrides global.
	 */
	enabled?: boolean;
	model?: NextPromptModelConfig;
	/** Reasoning/thinking level for the suggestion model ("minimal".."max"). */
	thinking?: ThinkingLevel;
	/** Key id that accepts the suggestion (any pi-tui KeyId). Defaults to "enter". */
	acceptKey?: string;
	/** How the suggestion is shown. "widget" (default) = below-editor line; "ghost" = inline overlay in the input box. */
	renderMode?: RenderMode;
	systemPrompt?: string;
	maxTranscriptChars?: number;
	maxSuggestionChars?: number;
	/**
	 * Only the last N user/assistant message entries are sent in the
	 * transcript (tool results are never sent). Defaults to ALL entries.
	 * Smaller values minimize disclosure; invalid values fail closed.
	 */
	maxRecentTurns?: number;
	/**
	 * Whether a configured suggestion model on a different destination
	 * (provider + endpoint origin + model route) may receive text. Defaults to
	 * false. When true, this is global consent and no per-project prompt is
	 * shown. When false, suggestions fall back to the active model.
	 */
	allowCrossProvider?: boolean;
	/** Delay (ms) before re-arming the last suggestion after the user deletes back to empty. Default 2000. */
	rearmDelayMs?: number;
	/**
	 * Whether the enhance-prompt keybinding is active. When enabled, pressing
	 * `enhanceKey` on a non-empty editor rewrites the typed text in place even
	 * while the agent is active (revert with the same key or Escape). Applies
	 * while the extension is on for the session. Default true.
	 */
	enhanceEnabled?: boolean;
	/**
	 * Key id (any pi-tui KeyId) that enhances the current editor text. Defaults
	 * to "ctrl+up". Must differ from `acceptKey`; "enter"/"tab" are rejected.
	 */
	enhanceKey?: string;
	/**
	 * Whether a settled turn automatically computes suggestions. Defaults to
	 * true (current behavior). Set to false for manual-only mode: no model
	 * call happens on settle — suggestions compute only when you press
	 * `suggestKey` or run `/autosuggest-reply suggest`. Applies while the
	 * extension is on for the session.
	 */
	autoSuggest?: boolean;
	/**
	 * Key id (any pi-tui KeyId) that manually triggers suggestion compute on
	 * an empty editor. Defaults to "ctrl+down". Fires only while idle with an
	 * empty editor; "enter"/"tab" are rejected (submit/autocomplete conflicts).
	 */
	suggestKey?: string;
	/** System-prompt override resolved by `buildEnhanceRequest`. */
	enhanceSystemPrompt?: string;
}

/**
 * Effective configuration after validation, policy floors, and trust gating.
 * The controller never reads raw files; it always uses this shape.
 */
export interface EffectiveConfig extends NextPromptConfig {
	/** Resolved effective boolean (never undefined). */
	allowCrossProvider: boolean;
	/** Whether project config was trusted and therefore applied. */
	projectTrusted: boolean;
	/** True when invalid privacy-bearing fields caused compute to be disabled. */
	computeDisabled: boolean;
	/** Resolved starting state for each session (never undefined). */
	enabled: boolean;
}

export interface DestinationIdentity {
	provider: string;
	origin: string;
	/** Routing identity of the resolved model (its registry id) on that endpoint. */
	model: string;
}


export const DEFAULT_ALLOW_CROSS_PROVIDER = false;

export type TriggerDecision = "compute" | "skip";

/** Minimal shape of a session-branch entry we read. */
export interface BranchEntry {
	type: string;
	message?: { role?: string; content?: unknown; stopReason?: string };
}

/** Minimal shape of ctx used by resolveSuggestionModel / buildTranscript. */
export interface SuggestionCtx {
	model: Model<Api> | undefined;
	modelRegistry: {
		find(provider: string, modelId: string): Model<Api> | undefined;
	};
	ui: { notify(message: string, type?: "info" | "warning" | "error"): void };
	sessionManager: { getBranch(): BranchEntry[] };
}

// ---------------------------------------------------------------------------
// Config loading
// ---------------------------------------------------------------------------

const DEFAULT_MAX_TRANSCRIPT = 12000;
const DEFAULT_MAX_SUGGESTION = 120;
export const DEFAULT_ACCEPT_KEY = "enter";
export const DEFAULT_REARM_MS = 2000;
/** Distinct next-prompts requested and cached per settled turn. */
export const SUGGESTION_BATCH_SIZE = 3;

/** Default keybinding that rewrites the current editor text in place. */
export const DEFAULT_ENHANCE_KEY = "ctrl+up";
/** Whether the enhance-prompt keybinding is active when unset in config. */
export const DEFAULT_ENHANCE_ENABLED = true;
/** Starting state when `enabled` is unset (opt-in, default off). */
export const DEFAULT_ENABLED = false;
/** Whether settled turns auto-compute suggestions when unset in config. */
export const DEFAULT_AUTO_SUGGEST = true;
/** Default keybinding that manually triggers suggestion compute. */
export const DEFAULT_SUGGEST_KEY = "ctrl+down";
/** Hard cap (code points) on a sanitized model rewrite. */
const ENHANCE_MAX_CHARS = 4000;

const MIN_REARM_DELAY = 50;
const MIN_TRANSCRIPT_CHARS = 500;
const MIN_SUGGESTION_CHARS = 1;
const MAX_TRANSCRIPT_CHARS = 500_000;
const MAX_SUGGESTION_CHARS = 10_000;
const MIN_RECENT_TURNS = 1;
const MAX_RECENT_TURNS = 200;

/**
 * Keys that change where/whether transcript text is sent. Invalid values here
 * are fail-closed: they disable suggestion computation entirely.
 */
const RENDER_MODES: readonly string[] = ["widget", "ghost", "both"];
const THINKING_LEVELS: readonly string[] = [
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
];

// ANSI styling for the below-editor widget. Cyan accent for the ↳/next: prefix and
// the shortcut hint; the suggestion itself is plain (high-contrast default text).
const ACCENT = "\x1b[36m";
const DIM = "\x1b[2m";
const RESET = "\x1b[0m";

/** Humanize a KeyId for display, e.g. "ctrl+tab" → "Ctrl-Tab". */
export function humanizeKey(key: string): string {
	return key
		.split("+")
		.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
		.join("-");
}

/** Left / Alt+< / Alt+, — previous item in the current suggestion batch. */
export function isLeftArrow(data: string): boolean {
	return (
		data === "\x1b[D" ||
		data === "\x1bOD" ||
		// Alt+< (and unshifted Alt+, on the same key).
		data === "\x1b<" ||
		data === "\x1b," ||
		data === "\x1bO<" ||
		data === "\x1bO,"
	);
}

export function isRightArrow(data: string): boolean {
	return (
		data === "\x1b[C" ||
		data === "\x1bOC" ||
		// Alt+> (and unshifted Alt+. on the same key).
		data === "\x1b>" ||
		data === "\x1b." ||
		data === "\x1bO>" ||
		data === "\x1bO."
	);
}

/**
 * Raw-byte fallback for accept-key detection, covering the LEGACY escape forms
 * that pi-tui's matchesKey() does not recognize on its own. Modern CSI-u (kitty)
 * and xterm modifyOtherKeys encodings are matched by matchesKey(); this only
 * adds the pre-protocol forms:
 *   enter      → "\r" / "\n"
 *   alt+<char> → "\x1b<char>" (or SS3 "\x1bO<char>")
 *   ctrl+space → "\x00"
 * Only the last modifier+key segment is considered. Returns true if `data`
 * matches any candidate byte form for the configured key.
 *
 * NOTE: a shift-bearing symbol keyid (e.g. "alt+?") cannot match under the
 * enhanced keyboard protocols — the terminal reports modifier shift|alt while
 * the keyid carries only alt, and matchesKey() requires exact modifier
 * equality. Keep DEFAULT_ENHANCE_KEY on a non-shift key such as "ctrl+up".
 */
export function matchesAcceptKeyRaw(data: string, acceptKey: string): boolean {
	const parts = acceptKey.split("+");
	if (parts.length === 0) return false;
	const keyPart = parts[parts.length - 1]!;
	const modifiers = parts.slice(0, -1);
	const hasAlt = modifiers.includes("alt");
	const hasCtrl = modifiers.includes("ctrl");

	// Bare Enter (no modifiers): CR or LF. Shift/Ctrl/Alt+Enter must not match.
	if (modifiers.length === 0 && keyPart === "enter") {
		return data === "\r" || data === "\n";
	}

	// ctrl+space special-case: legacy terminals send NUL.
	if (hasCtrl && !hasAlt && keyPart === "space" && data === "\x00") return true;

	// alt + single printable char: legacy form is ESC + char (both cases).
	if (hasAlt && !hasCtrl && keyPart.length === 1) {
		const cp = keyPart.codePointAt(0) ?? 0;
		const printable = cp >= 0x20 && cp <= 0x7e;
		if (printable) {
			if (data === `\x1b${keyPart}`) return true;
			if (data === `\x1b${keyPart.toUpperCase()}`) return true;
			// Some terminals prefix with SS3 ('O') for numpad/symbol variants.
			if (data === `\x1bO${keyPart}`) return true;
		}
	}
	return false;
}

/**
 * Kitty keyboard protocol key-release (event type 3), e.g. CSI `47;3:3u`.
 * OMP delivers these to `onTerminalInput` before the editor filters them.
 * They must not be treated as a real edit: after the enhance key press starts
 * enhance, the matching release would abort the in-flight rewrite (OMP's
 * matchesKey does not classify release as the same keyid).
 */
export function isKittyKeyRelease(data: string): boolean {
	return /^\x1b\[[\d:;]*:3[u~ABCDHF]$/.test(data);
}

export function loadConfig(
	cwd: string,
	opts: { projectTrusted?: boolean } = {},
): NextPromptConfig {
	return loadConfigDetailed(cwd, opts).cfg;
}

/**
 * Config load with status: returns the merged (floors-applied) config plus a
 * fail-closed flag raised when a privacy-bearing field was invalid.
 */
export function loadConfigDetailed(
	cwd: string,
	opts: { projectTrusted?: boolean } = {},
): { cfg: NextPromptConfig; computeDisabled: boolean } {
	const globalPath = join(getAgentDir(), "next-prompt.json");
	const projectPath = join(cwd, CONFIG_DIR_NAME, "next-prompt.json");
	const projectTrusted = opts.projectTrusted ?? true;

	let globalCfg: NextPromptConfig = {};
	let projectCfg: NextPromptConfig = {};
	let globalInvalid = false;
	let projectInvalid = false;

	// F-07: an EXISTING but unreadable, syntactically invalid, or root-invalid
	// config file is privacy-invalid — the controller must not fall back to
	// defaults (which could silently change where/whether the transcript is
	// sent). Any parse/read failure sets the fail-closed flag.
	if (existsSync(globalPath)) {
		try {
			const parsed = parseConfig(readFileSync(globalPath, "utf-8"));
			globalCfg = parsed.cfg;
			if (parsed.privacyInvalid) globalInvalid = true;
		} catch (err) {
			console.warn(
				`next-prompt: failed to read global config ${globalPath}: ${err}; suggestions disabled`,
			);
			globalInvalid = true;
		}
	}
	if (projectTrusted && existsSync(projectPath)) {
		try {
			const parsed = parseConfig(readFileSync(projectPath, "utf-8"));
			projectCfg = parsed.cfg;
			if (parsed.privacyInvalid) projectInvalid = true;
		} catch (err) {
			console.warn(
				`next-prompt: failed to read project config ${projectPath}: ${err}; suggestions disabled`,
			);
			projectInvalid = true;
		}
	}

	// Merge, then apply policy floors so repository content can never loosen
	// a user-level privacy setting (F-02):
	//  - allowCrossProvider: project may tighten to false, never loosen a global false.
	//  - maxTranscriptChars: project may reduce, never increase a global cap.
	const merged: NextPromptConfig = { ...globalCfg, ...projectCfg };
	if (globalCfg.allowCrossProvider === false) {
		merged.allowCrossProvider = false;
	}
	if (typeof globalCfg.maxTranscriptChars === "number") {
		merged.maxTranscriptChars = Math.min(
			globalCfg.maxTranscriptChars,
			typeof projectCfg.maxTranscriptChars === "number"
				? projectCfg.maxTranscriptChars
				: globalCfg.maxTranscriptChars,
		);
	}
	return { cfg: merged, computeDisabled: globalInvalid || projectInvalid };
}

function parseConfig(text: string): {
	cfg: NextPromptConfig;
	privacyInvalid: boolean;
} {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (err) {
		// Deliberate rethrow: callers surface a path-specific warning.
		throw new Error(`invalid JSON: ${(err as Error).message}`);
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
		throw new Error("config is not an object");
	const raw = parsed as Record<string, unknown>;
	const cfg: NextPromptConfig = {};
	let privacyInvalid = false;

	for (const key of Object.keys(raw)) {
		const value = raw[key];
		const failPrivacy = (why: string) => {
			privacyInvalid = true;
			console.warn(
				`next-prompt: invalid ${key} in config (${why}); disabling suggestions`,
			);
		};
		switch (key) {
			case "model": {
				const m = value;
				if (
					m === null ||
					typeof m !== "object" ||
					Array.isArray(m) ||
					typeof (m as NextPromptModelConfig).provider !== "string" ||
					((m as NextPromptModelConfig).provider as string).length === 0 ||
					typeof (m as NextPromptModelConfig).model !== "string" ||
					((m as NextPromptModelConfig).model as string).length === 0
				) {
					failPrivacy("must be { provider, model }");
				} else {
					cfg.model = {
						provider: (m as NextPromptModelConfig).provider,
						model: (m as NextPromptModelConfig).model,
					};
				}
				break;
			}
			case "systemPrompt":
				if (typeof value !== "string") failPrivacy("must be a string");
				else cfg.systemPrompt = value;
				break;
			case "allowCrossProvider":
				if (typeof value !== "boolean") failPrivacy("must be a boolean");
				else cfg.allowCrossProvider = value;
				break;
			case "maxTranscriptChars":
				if (
					typeof value !== "number" ||
					!Number.isInteger(value) ||
					value < MIN_TRANSCRIPT_CHARS ||
					value > MAX_TRANSCRIPT_CHARS
				)
					failPrivacy("must be an integer within bounds");
				else cfg.maxTranscriptChars = value;
				break;
			case "maxSuggestionChars":
				if (
					typeof value !== "number" ||
					!Number.isInteger(value) ||
					value < MIN_SUGGESTION_CHARS ||
					value > MAX_SUGGESTION_CHARS
				)
					console.warn(
						`next-prompt: invalid maxSuggestionChars in config; ignoring`,
					);
				else cfg.maxSuggestionChars = value;
				break;
			case "maxRecentTurns":
				if (
					typeof value !== "number" ||
					!Number.isInteger(value) ||
					value < MIN_RECENT_TURNS ||
					value > MAX_RECENT_TURNS
				)
					failPrivacy("must be an integer within bounds");
				else cfg.maxRecentTurns = value;
				break;
			case "rearmDelayMs":
				if (
					typeof value !== "number" ||
					!Number.isInteger(value) ||
					value < MIN_REARM_DELAY ||
					value > 60_000
				)
					console.warn(`next-prompt: invalid rearmDelayMs in config; ignoring`);
				else cfg.rearmDelayMs = value;
				break;
			case "thinking":
				if (typeof value !== "string" || !THINKING_LEVELS.includes(value))
					console.warn(`next-prompt: invalid thinking in config; ignoring`);
				else cfg.thinking = value as ThinkingLevel;
				break;
			case "renderMode":
				if (typeof value !== "string" || !RENDER_MODES.includes(value))
					console.warn(
						`next-prompt: invalid renderMode in config; using widget`,
					);
				else cfg.renderMode = value as RenderMode;
				break;
			case "acceptKey":
				if (typeof value !== "string" || value.trim().length === 0)
					console.warn(`next-prompt: invalid acceptKey in config; ignoring`);
				else if (value.trim().toLowerCase() === "tab")
					console.warn(
						`next-prompt: acceptKey "tab" conflicts with autocomplete; ignoring`,
					);
				else cfg.acceptKey = value;
				break;
			case "enhanceEnabled":
				if (typeof value !== "boolean")
					console.warn(`next-prompt: invalid enhanceEnabled in config; ignoring`);
				else cfg.enhanceEnabled = value;
				break;
			case "enabled":
				if (typeof value !== "boolean")
					console.warn(`next-prompt: invalid enabled in config; ignoring`);
				else cfg.enabled = value;
				break;
			case "enhanceKey":
				if (typeof value !== "string" || value.trim().length === 0)
					console.warn(`next-prompt: invalid enhanceKey in config; ignoring`);
				else if (value.trim().toLowerCase() === "tab")
					console.warn(
						`next-prompt: enhanceKey "tab" conflicts with autocomplete; ignoring`,
					);
				else if (value.trim().toLowerCase() === "enter")
					console.warn(
						`next-prompt: enhanceKey "enter" conflicts with submit/accept; ignoring`,
					);
				else cfg.enhanceKey = value;
				break;
			case "autoSuggest":
				if (typeof value !== "boolean")
					console.warn(`next-prompt: invalid autoSuggest in config; ignoring`);
				else cfg.autoSuggest = value;
				break;
			case "suggestKey":
				if (typeof value !== "string" || value.trim().length === 0)
					console.warn(`next-prompt: invalid suggestKey in config; ignoring`);
				else if (value.trim().toLowerCase() === "tab")
					console.warn(
						`next-prompt: suggestKey "tab" conflicts with autocomplete; ignoring`,
					);
				else if (value.trim().toLowerCase() === "enter")
					console.warn(
						`next-prompt: suggestKey "enter" conflicts with submit/accept; ignoring`,
					);
				else cfg.suggestKey = value;
				break;
			case "enhanceSystemPrompt":
				if (typeof value !== "string")
					console.warn(`next-prompt: invalid enhanceSystemPrompt in config; ignoring`);
				else cfg.enhanceSystemPrompt = value;
				break;
			default:
				console.warn(`next-prompt: unknown config key "${key}" ignored`);
		}
	}
	return { cfg, privacyInvalid };
}

/**
 * Effective config for the controller: validated, floors applied, trust gated,
 * with the resolved boolean / privacy state materialized.
 */
export function loadEffectiveConfig(
	cwd: string,
	opts: { projectTrusted?: boolean } = {},
): EffectiveConfig {
	const projectTrusted = opts.projectTrusted ?? true;
	const { cfg, computeDisabled } = loadConfigDetailed(cwd, { projectTrusted });
	return {
		...cfg,
		allowCrossProvider: cfg.allowCrossProvider ?? DEFAULT_ALLOW_CROSS_PROVIDER,
		enabled: cfg.enabled ?? DEFAULT_ENABLED,
		projectTrusted,
		computeDisabled,
	};
}

/**
 * Merge a partial config update into the existing global config file, preserving
 * unspecified keys. Returns the merged config plus a `saved` flag: false when
 * the destination was refused (symlink/non-regular) or the write failed.
 */
export function saveConfig(
	update: Partial<NextPromptConfig>,
): NextPromptConfig & { saved: boolean } {
	const path = join(getAgentDir(), "next-prompt.json");
	let existing: NextPromptConfig = {};
	if (existsSync(path)) {
		try {
			existing = parseConfig(readFileSync(path, "utf-8")).cfg;
		} catch {
			existing = {};
		}
	}
	const merged: NextPromptConfig = { ...existing, ...update };
	// Drop undefined values so the file stays clean.
	const clean: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(merged))
		if (v !== undefined) clean[k] = v;

	const dir = dirname(path);
	mkdirSync(dir, { recursive: true });

	// F-14: refuse symlink / non-regular destinations so a hostile or accidental
	// link cannot redirect config writes.
	if (existsSync(path)) {
		const st = lstatSync(path);
		if (!st.isFile() || st.isSymbolicLink()) {
			console.warn(
				`next-prompt: refusing to overwrite non-regular config ${path}`,
			);
			return { ...merged, saved: false };
		}
	}

	// Atomic write: same-directory temp file with restrictive mode, then rename.
	const tmp = join(dir, `.next-prompt.json.${process.pid}.${Date.now()}.tmp`);
	try {
		writeFileSync(tmp, `${JSON.stringify(clean, null, 2)}\n`, {
			mode: 0o600,
		});
		renameSync(tmp, path);
		// Enforce the final mode even when the destination already existed.
		try {
			chmodSync(path, 0o600);
		} catch {
			/* best effort */
		}
	} catch (err) {
		console.warn(`next-prompt: failed to save config ${path}: ${err}`);
		try {
			rmSync(tmp, { force: true });
		} catch {
			/* best effort */
		}
		return { ...merged, saved: false };
	}
	return { ...merged, saved: true };
}

// ---------------------------------------------------------------------------
// Destination identity (F-02 / F-10)
// ---------------------------------------------------------------------------

/**
 * Normalized destination identity for a model: provider plus endpoint origin
 * when a baseUrl is available, plus the resolved model's routing id (F-02/F-10).
 * Two models on the same provider label and endpoint but different routing ids
 * (e.g. two downstream models behind one gateway) are distinct destinations.
 */
export function destinationOf(
	model: { provider: string; baseUrl?: string; id?: string } | undefined,
): DestinationIdentity | undefined {
	if (!model) return undefined;
	const provider = model.provider.toLowerCase();
	const identity: DestinationIdentity = {
		provider,
		origin: "",
		model: model.id ?? "",
	};
	if (model.baseUrl) {
		try {
			const origin = new URL(model.baseUrl).origin.toLowerCase();
			if (origin && origin !== "null") identity.origin = origin;
		} catch {
			/* fall through to provider-only identity */
		}
	}
	return identity;
}

export function sameDestination(
	a: DestinationIdentity | undefined,
	b: DestinationIdentity | undefined,
): boolean {
	if (!a || !b) return false;
	return (
		a.provider === b.provider && a.origin === b.origin && a.model === b.model
	);
}


/** Format a model for the config-command picker: "provider/model — name". */
export function formatModelOption(model: {
	provider: string;
	id: string;
	name?: string;
}): string {
	return `${model.provider}/${model.id} — ${model.name ?? model.id}`;
}

/** Parse a picked option (from formatModelOption) back into {provider, model}. */
export function parseModelOption(
	picked: string,
): NextPromptModelConfig | undefined {
	const m = picked.match(/^(.+?)\/(.+?) — /);
	if (!m || !m[1] || !m[2]) return undefined;
	return { provider: m[1], model: m[2] };
}

/** All selectable thinking levels plus an explicit "off/unset" entry. */
export const THINKING_OPTIONS = [
	"(unset — model default)",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
] as const;

// ---------------------------------------------------------------------------
// Model resolution (destination-aware; F-02 / F-10)
// ---------------------------------------------------------------------------

/**
 * Result of model resolution. `crossDestination` identifies when the selected
 * configured model differs from the active destination.
 */
export interface ResolvedModel {
	model: Model<Api> | undefined;
	crossDestination: boolean;
}

/**
 * Resolve the suggestion model against the active model by destination
 * identity (provider + endpoint origin + model route), not label:
 *  - configured model on the same destination as active → use it
 *  - different destination and `allowCrossProvider` false → active model
 *  - different destination and `allowCrossProvider` true → configured model
 *  - configured model missing from registry → warn once, use active model
 *  - no active model and cross-provider use disabled → no model
 */
export function resolveSuggestionModel(
	ctx: SuggestionCtx,
	config: NextPromptConfig,
	notifiedRef: { value: boolean },
): ResolvedModel {
	const active = ctx.model;
	if (!config.model?.provider || !config.model.model) {
		return { model: active, crossDestination: false };
	}

	const found = ctx.modelRegistry.find(
		config.model.provider,
		config.model.model,
	);
	if (!found) {
		if (!notifiedRef.value) {
			notifiedRef.value = true;
			ctx.ui.notify(
				`next-prompt: configured model ${config.model.provider}/${config.model.model} not found, using current model`,
				"warning",
			);
		}
		return { model: active, crossDestination: false };
	}

	const activeDest = destinationOf(active);
	const foundDest = destinationOf(found);
	if (sameDestination(activeDest, foundDest)) {
		return { model: found, crossDestination: false };
	}

	// Different destination than the active model.
	const crossAllowed = config.allowCrossProvider === true;
	if (!crossAllowed) {
		// Fail closed: no active model to fall back to and no permission → no call.
		if (!active) {
			if (!notifiedRef.value) {
				notifiedRef.value = true;
				ctx.ui.notify(
					`next-prompt: configured model ${config.model.provider}/${config.model.model} is on a different destination than the active model; suggestions disabled`,
					"warning",
				);
			}
			return { model: undefined, crossDestination: false };
		}
		return { model: active, crossDestination: false };
	}

	return { model: found, crossDestination: true };
}

// ---------------------------------------------------------------------------
// Secret redaction (defense-in-depth for cross-provider suggestion models)
// ---------------------------------------------------------------------------

const SECRET_PATTERNS: RegExp[] = [
	/AKIA[0-9A-Z]{16}/g, // AWS access key id
	/sk-[a-zA-Z0-9]{20,}/g, // OpenAI-style secret
	/sk-proj-[A-Za-z0-9_-]{20,}/g, // OpenAI project-scoped key
	/sk-ant-[A-Za-z0-9_-]{20,}/g, // Anthropic key
	/ghp_[A-Za-z0-9]{36,}/g, // GitHub personal access token (classic PATs are 40 chars; 36+ avoids short false positives like ghp_test)
	/github_pat_[A-Za-z0-9_]{20,}/g, // GitHub fine-grained PAT
	/glpat-[A-Za-z0-9_-]{20,}/g, // GitLab PAT
	/AIza[0-9A-Za-z_-]{30,}/g, // Google API key
	/xoxb-[0-9a-zA-Z-]{10,}-[0-9a-zA-Z-]{10,}/g, // Slack bot token (xoxb-<10+>-<10+>)
	/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, // JWT
	/-----BEGIN [A-Z ]+PRIVATE KEY-----\s*[\s\S]*?-----END [A-Z ]+PRIVATE KEY-----/g, // PEM
	/\b(?:password|passwd|secret|token|api[_-]?key|client[_-]?secret|access[_-]?key)\b\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s"',;]+)/gi, // assignment forms
];

export function redactSecrets(text: string): string {
	let out = text;
	for (const re of SECRET_PATTERNS) out = out.replace(re, "[redacted]");
	return out;
}

// ---------------------------------------------------------------------------
// Transcript building
// ---------------------------------------------------------------------------

function extractText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (block && typeof block === "object" && "type" in block) {
			const b = block as { type: string; text?: string };
			if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
			else if (b.type === "image") parts.push("[image]");
		}
	}
	return parts.join(" ");
}

function joinUserText(content: unknown): string {
	return extractText(content);
}

function joinAssistantText(content: unknown): string {
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (block && typeof block === "object" && "type" in block) {
			const b = block as { type: string; text?: string };
			// Skip thinking + toolCall blocks — low signal for "next prompt" prediction.
			if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
		}
	}
	return parts.join("");
}

export function buildTranscript(
	branch: BranchEntry[],
	config: NextPromptConfig = {},
): string {
	const max = config.maxTranscriptChars ?? DEFAULT_MAX_TRANSCRIPT;
	const lines: string[] = [];

	// F-11: user-configurable recent-turn selection. Only the last N user/
	// assistant entries are counted; tool results between them stay in the
	// kept slice but remain excluded from the output.
	let entries: BranchEntry[] = branch;
	if (typeof config.maxRecentTurns === "number") {
		const n = Math.max(1, Math.floor(config.maxRecentTurns));
		const messages = branch.filter(
			(entry) =>
				entry.type === "message" &&
				(entry.message?.role === "user" || entry.message?.role === "assistant"),
		);
		if (messages.length > n) {
			const startEntry = messages[messages.length - n];
			if (startEntry) {
				const startIdx = branch.indexOf(startEntry);
				entries = startIdx > 0 ? branch.slice(startIdx) : branch;
			}
		}
	}

	for (const entry of entries) {
		if (entry.type !== "message" || !entry.message) continue;
		const msg = entry.message;
		const role = msg.role;
		if (role === "user") {
			const t = joinUserText(msg.content);
			if (t) lines.push(`User: ${t}`);
		} else if (role === "assistant") {
			const t = joinAssistantText(msg.content);
			if (t) lines.push(`Assistant: ${t}`);
		}
		// toolResult skipped — verbose, low signal, may leak file contents.
	}

	let joined = redactSecrets(lines.join("\n"));
	if (joined.length > max) joined = joined.slice(joined.length - max);
	return joined;
}

/** Case-insensitive collapsed-whitespace key for alternative de-duplication. */
export function suggestionKey(text: string): string {
	return text.trim().toLowerCase().replace(/\s+/g, " ");
}

export function buildMessages(transcript: string): Message[] {
	const userMessage: UserMessage = {
		role: "user",
		content: [{ type: "text", text: transcript }],
		timestamp: Date.now(),
	};
	return [userMessage];
}

// ---------------------------------------------------------------------------
// Suggestion sanitization
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Terminal-control sanitizer (F-01)
// ---------------------------------------------------------------------------

const BIDI_CONTROL = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/; // no /g: stateful lastIndex would skip every other control

/**
 * Remove terminal control sequences (OSC/CSI/DCS/APC/PM/SOS, both ESC-prefixed
 * and 8-bit C1 introducers), C0/C1 controls, DEL, carriage returns, bidi
 * override/isolate characters, and unpaired surrogates from model output so
 * untrusted text can never execute terminal commands, move the cursor,
 * overwrite the clipboard (OSC 52), or spoof the UI. Safe printable Unicode is
 * preserved.
 */
const CONTROL_STRING_CAP = 4096;

/**
 * Consume a control string (OSC/DCS/APC/PM/SOS) starting at `i` (the byte after
 * the introducer) until its terminator: BEL (0x07), ST (ESC \\), or C1 ST
 * (0x9C). Runaway sequences without a terminator within CONTROL_STRING_CAP
 * bytes consume the remainder of the string so no tail is re-emitted as text.
 * Returns the index just past the sequence end (or n when un-terminated).
 */
function consumeControlString(text: string, i: number, n: number): number {
	let j = i;
	const end = Math.min(n, i + CONTROL_STRING_CAP);
	while (j < end) {
		const c = text[j];
		if (c === "\x07") {
			j += 1;
			return j;
		}
		if (c === "\x1b" && text[j + 1] === "\\") {
			j += 2;
			return j;
		}
		if (c !== undefined && c.charCodeAt(0) === 0x9c) {
			j += 1;
			return j;
		}
		j += 1;
	}
	return n; // cap hit without a visible terminator: consume to end
}

/**
 * Consume a CSI sequence starting at `i` (the byte after the introducer) until
 * a final byte in 0x40..0x7E. Returns the index just past the final byte.
 */
function consumeCsi(text: string, i: number, n: number): number {
	let j = i;
	while (j < n) {
		const c = text.charCodeAt(j);
		if (c >= 0x40 && c <= 0x7e) break;
		j += 1;
	}
	return Math.min(j + 1, n);
}

export function sanitizeTerminalText(
	text: string,
	opts: { preserveNewlines?: boolean } = {},
): string {
	let out = "";
	let i = 0;
	const n = text.length;
	const isFinal = (cp: number) => cp >= 0x40 && cp <= 0x7e;
	const isC1 = (cp: number) => cp >= 0x80 && cp <= 0x9f;
	const isC0 = (cp: number) => cp < 0x20 || cp === 0x7f;
	const isLoneSurrogate = (cp: number) => cp >= 0xd800 && cp <= 0xdfff;

	while (i < n) {
		const ch = text[i]!;
		const cp = ch.charCodeAt(0);

		if (ch === "\x1b") {
			// ESC introduces a control sequence. Consume it fully.
			const next = text[i + 1];
			if (next === "[") {
				i = consumeCsi(text, i + 2, n);
			} else if (
				next === "]" ||
				next === "P" ||
				next === "_" ||
				next === "^" ||
				next === "X"
			) {
				// OSC / DCS / APC / PM / SOS: consume until ST, BEL, or C1 ST.
				i = consumeControlString(text, i + 2, n);
			} else if (next !== undefined && isFinal(next.charCodeAt(0))) {
				// ESC + single final byte (e.g. ESC 7, ESC c): consume both.
				i += 2;
			} else {
				i += 1; // dangling ESC: drop it
			}
			continue;
		}

		if (isC1(cp)) {
			// 8-bit control-string introducers: consume the whole sequence, not
			// just the one byte, so their payload never leaks as text (F-01).
			if (cp === 0x9b) {
				// CSI
				i = consumeCsi(text, i + 1, n);
			} else if (
				cp === 0x9d || // OSC
				cp === 0x90 || // DCS
				cp === 0x9e || // PM
				cp === 0x9f || // APC
				cp === 0x98 // SOS
			) {
				i = consumeControlString(text, i + 1, n);
			} else {
				i += 1; // other C1 (e.g. bare ST 0x9C): drop
			}
			continue;
		}

		if (isC0(cp)) {
			if (ch === "\n") out += opts.preserveNewlines ? "\n" : " ";
			else if (ch === "\t") out += " ";
			i += 1;
			continue;
		}
		if (BIDI_CONTROL.test(ch)) {
			i += 1;
			continue;
		}
		if (isLoneSurrogate(cp)) {
			// Unpaired surrogate (no low partner): drop it. A valid pair is
			// emitted as two units by the charCodeAt loop, so a high surrogate
			// followed by its low partner is preserved below.
			const nextCp = text.charCodeAt(i + 1);
			const isHigh = cp >= 0xd800 && cp <= 0xdbff;
			const isLow = cp >= 0xdc00 && cp <= 0xdfff;
			if (isHigh && nextCp >= 0xdc00 && nextCp <= 0xdfff) {
				out += ch + text[i + 1]!;
				i += 2;
			} else if (isLow) {
				i += 1; // lone low surrogate
			} else {
				i += 1; // lone high surrogate
			}
			continue;
		}
		out += ch;
		i += 1;
	}
	return out;
}

/**
 * Upper bound on UTF-16 code units (≈ code points for well-formed text) for a
 * suggestion, computed from the visible-width cap. Zero-width characters have
 * zero display width and can therefore bypass a width-only cap; this bound
 * guarantees a hard storage/size limit after terminal filtering (F-01).
 * 4× the width cap is generous enough that CJK (2 columns) and emoji ZWJ
 * families never hit it before the width truncation does.
 */
export function suggestionCodePointCap(maxWidthChars: number): number {
	return Math.max(1, Math.floor(maxWidthChars * 4));
}

/**
 * Strip trailing zero-width / joining / variation / combining characters after
 * a code-point truncation so a dangling ZWJ or combining mark is not left
 * behind (F-01).
 */
function stripTrailingZeroWidth(s: string): string {
	return s.replace(/(?:[\u200B-\u200D\u2060\uFE0F\u034F\u180E]|\p{M})+$/u, "");
}

export function sanitizeSuggestion(
	raw: string,
	config: NextPromptConfig = {},
): string {
	const max = config.maxSuggestionChars ?? DEFAULT_MAX_SUGGESTION;
	// F-01: strip terminal control sequences before any other handling so the
	// suggestion can never carry escapes into the editor or the terminal.
	let s = sanitizeTerminalText(raw).trim();

	// First strip a leading+trailing fenced code block (``` ... ``` with optional language tag),
	// before quote handling, so the outer backticks aren't mistaken for paired backtick quotes.
	const fence = /^```[a-zA-Z0-9]*\n?([\s\S]*?)\n?```$/;
	const fenceMatch = s.match(fence);
	if (fenceMatch) s = fenceMatch[1]!.trim();

	// Strip one layer of surrounding quotes.
	if (s.length >= 2) {
		const first = s[0]!;
		const last = s[s.length - 1]!;
		if (
			(first === '"' && last === '"') ||
			(first === "'" && last === "'") ||
			(first === "`" && last === "`")
		) {
			s = s.slice(1, -1).trim();
		}
	}

	// Collapse internal newlines to single spaces (a prompt is one line).
	s = s.replace(/\s*\n\s*/g, " ").trim();

	// "NONE" sentinel => no suggestion.
	if (s === "NONE") return "";

	// Whitespace / punctuation only => no suggestion.
	if (/^[\s.,;:!?'"]+$/.test(s)) return "";

	// F-01: hard code-point bound after terminal filtering. Zero-width
	// sequences (ZWJ, bidi marks, variation selectors) have no visible width
	// and can never exceed the width cap — this bound is the real size limit
	// for storage/rendering. Apply it before the width-based truncation and
	// drop any trailing zero-width characters it might expose.
	const cps = Array.from(s);
	const maxCodepoints = suggestionCodePointCap(max);
	if (cps.length > maxCodepoints) {
		s = stripTrailingZeroWidth(cps.slice(0, maxCodepoints).join(""));
	}

	// Cap at a grapheme-safe boundary; truncateToWidth appends a trailing \x1b[0m reset,
	// strip it so the suggestion is clean text.
	if (visibleWidth(s) > max)
		s = truncateToWidth(s, max, "").replace(/\x1b\[[0-9;]*m$/g, "");
	return s;
}

const LIST_ITEM_PREFIX = /^(?:(?:\d+[\.\)\:]|[-*•])\s+)/;

/**
 * Parse a settle-time model reply into up to SUGGESTION_BATCH_SIZE distinct
 * one-line next-prompts. Numbered/bulleted lines, blank lines, duplicates,
 * verbatim transcript echoes, and NONE are dropped. A single-line reply still
 * yields a one-item batch.
 */
export function parseSuggestionBatch(
	raw: string,
	config: NextPromptConfig = {},
	transcript = "",
): string[] {
	// Keep newlines so we can split the batch, but still strip terminal
	// controls on the whole reply first (a control string may contain \n).
	let s = sanitizeTerminalText(raw, { preserveNewlines: true }).trim();
	const fence = /^```[a-zA-Z0-9]*\n?([\s\S]*?)\n?```$/;
	const fenceMatch = s.match(fence);
	if (fenceMatch) s = fenceMatch[1]!.trim();

	const transcriptLines = transcript.split("\n").map((line) =>
		suggestionKey(line.replace(/^(?:User|Assistant):\s*/i, "")),
	);
	const out: string[] = [];
	for (const line of s.split("\n")) {
		let t = line.trim();
		if (!t) continue;
		t = t.replace(LIST_ITEM_PREFIX, "");
		const clean = sanitizeSuggestion(t, config);
		if (!clean) continue;
		const key = suggestionKey(clean);
		if (transcriptLines.includes(key)) continue;
		if (out.some((item) => suggestionKey(item) === key)) continue;
		out.push(clean);
		if (out.length >= SUGGESTION_BATCH_SIZE) break;
	}
	return out;
}

/**
 * Sanitize a model reply into an enhanced prompt for in-place editor
 * replacement. Unlike a suggestion, an enhanced prompt MAY span multiple lines,
 * so newlines are preserved. Terminal control sequences are stripped (F-01), a
 * single surrounding code fence and one layer of matching quotes are removed,
 * and the result is capped at ENHANCE_MAX_CHARS code points. Returns "" for the
 * NONE sentinel or a blank/punctuation-only reply.
 */
export function sanitizeEnhancedPrompt(raw: string): string {
	let s = sanitizeTerminalText(raw, { preserveNewlines: true }).trim();
	const fence = /^```[a-zA-Z0-9]*\n?([\s\S]*?)\n?```$/;
	const fenceMatch = s.match(fence);
	if (fenceMatch) s = fenceMatch[1]!.trim();
	if (s.length >= 2) {
		const first = s[0]!;
		const last = s[s.length - 1]!;
		if (
			(first === '"' && last === '"') ||
			(first === "'" && last === "'") ||
			(first === "`" && last === "`")
		) {
			s = s.slice(1, -1).trim();
		}
	}
	if (s === "NONE") return "";
	if (/^[\s.,;:!?'"]+$/.test(s)) return "";
	const cps = Array.from(s);
	if (cps.length > ENHANCE_MAX_CHARS) {
		s = stripTrailingZeroWidth(cps.slice(0, ENHANCE_MAX_CHARS).join(""));
	}
	return s;
}

// ---------------------------------------------------------------------------
// Trigger decision
// ---------------------------------------------------------------------------

export function shouldTrigger(
	branch: BranchEntry[],
	isIdle: boolean,
	editorText: string,
): TriggerDecision {
	if (!isIdle) return "skip";
	if (editorText.length > 0) return "skip";
	// Walk from the end. OMP persists toolResult messages AFTER the assistant
	// stop that closed the turn, so a last-entry-only check skips every tool
	// turn. Skip non-user/non-assistant roles (toolResult, etc.) and require
	// the last user/assistant message to be assistant+stop.
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i]!;
		if (entry.type !== "message" || !entry.message) continue;
		const msg = entry.message;
		if (msg.role !== "assistant" && msg.role !== "user") continue;
		if (msg.role === "assistant" && msg.stopReason === "stop")
			return "compute";
		return "skip";
	}
	return "skip";
}

// ---------------------------------------------------------------------------
// Ghost overlay rendering (pure; raw ANSI dim — no theme dependency)
// ---------------------------------------------------------------------------

const DIM_START = "\x1b[2m";
const DIM_END = "\x1b[22m";
const CURSOR_BLOCK_END = "\x1b[0m"; // ends the \x1b[7m... reverse-video cursor

/**
 * Skip the editor's cursor representation starting at `i` (the position just
 * past the CURSOR_MARKER): any ANSI sequences, then one visible code point.
 * Pi renders the cursor as a `\x1b[7m…\x1b[0m` reverse-video block (located
 * via CURSOR_BLOCK_END); OMP renders a plain theme glyph (`marker + glyph`,
 * no trailing reset), so this fallback finds the insertion point after that
 * glyph so the ghost lands between the cursor and any trailing text.
 */
function skipCursorRepresentation(line: string, i: number): number {
	const n = line.length;
	let j = i;
	// Consume leading ANSI sequences (no visible width).
	while (j < n) {
		const c = line[j]!;
		if (c === "\x1b") {
			if (line[j + 1] === "[") {
				// CSI: consume through the final byte (0x40..0x7E).
				let k = j + 2;
				while (k < n && (line.charCodeAt(k) < 0x40 || line.charCodeAt(k) > 0x7e)) k += 1;
				j = Math.min(n, k + 1);
				continue;
			}
			j = Math.min(n, j + 2); // ESC + one byte
			continue;
		}
		break;
	}
	const next = Array.from(line.slice(j))[0];
	return next ? j + next.length : j;
}

export function overlayGhost(
	lines: string[],
	ghost: string,
	width: number,
): string[] {
	if (!ghost || lines.length === 0) return lines;

	// Find the cursor line by locating CURSOR_MARKER. Bail if unfocused (no marker).
	let cursorLineIdx = -1;
	for (let i = 0; i < lines.length; i++) {
		if (lines[i]!.includes(CURSOR_MARKER)) {
			cursorLineIdx = i;
			break;
		}
	}
	const contentWidth = Math.max(1, width);
	const result = lines.slice();

	if (cursorLineIdx === -1) {
		// Unfocused (e.g. user switched tabs/apps): CURSOR_MARKER is absent. The
		// editor renders one padded content line between top/bottom border rules.
		// Insert the ghost at the start of the content region, preserving left/right
		// padding exactly and never exceeding the line width (F-06). Only overlay an
		// empty editor; never replace real content.
		let contentIdx = -1;
		for (let i = 0; i < lines.length; i++) {
			const stripped = stripAnsi(lines[i]!).trim();
			if (!stripped.startsWith("─")) {
				contentIdx = i;
				break;
			}
		}
		if (contentIdx === -1) return lines;
		const line = result[contentIdx]!;
		const plain = stripAnsi(line);
		if (plain.trim().length > 0) return lines; // editor has content; leave it
		// Blank line: no real left padding to preserve (the whole line is padding).
		const lineVisible = visibleWidth(line);
		const cap = Math.max(1, lineVisible);
		const ghostSlice =
			visibleWidth(ghost) > cap ? truncateToWidth(ghost, cap, "") : ghost;
		if (!ghostSlice) return lines;
		const ghostStyled = `${DIM_START}${ghostSlice}${DIM_END}`;
		const pad = " ".repeat(Math.max(0, lineVisible - visibleWidth(ghostSlice)));
		result[contentIdx] = ghostStyled + pad;
		return result;
	}

	const line = result[cursorLineIdx]!;

	// The cursor is: <before><CURSOR_MARKER><cursor block or glyph><rest>
	// Locate the insertion point: Pi's reverse-video cursor block ends at the
	// first \x1b[0m after the marker; OMP's plain theme glyph has no block, so
	// skip one glyph after the marker instead.
	const markerIdx = line.indexOf(CURSOR_MARKER);
	if (markerIdx === -1) return lines; // defensive (already checked)
	const cursorBlockEnd = line.indexOf(
		CURSOR_BLOCK_END,
		markerIdx + CURSOR_MARKER.length,
	);
	const insertAt =
		cursorBlockEnd !== -1
			? cursorBlockEnd + CURSOR_BLOCK_END.length
			: skipCursorRepresentation(line, markerIdx + CURSOR_MARKER.length);

	// Compute the visible width of the real content before the cursor (text +
	// cursor glyph; ANSI and the marker stripped) so the ghost is sized to fit
	// without overflowing the editor width.
	const leftPart = line.slice(0, insertAt);
	const leftVisible = visibleWidth(stripAnsi(leftPart));
	const remaining = Math.max(0, contentWidth - leftVisible);

	const ghostSlice =
		visibleWidth(ghost) > remaining
			? truncateToWidth(ghost, remaining, "")
			: ghost;
	if (!ghostSlice) return lines; // nothing fits

	const ghostStyled = `${DIM_START}${ghostSlice}${DIM_END}`;
	const ghostVisible = visibleWidth(ghostSlice);
	// Preserve the line's exact width: remove ghostVisible cells from the
	// padding adjacent to the cursor. Pi pads at the line end (`rest<pad>`);
	// OMP pads right after the cursor, before the right border (`<pad>─╯`).
	let tail = line.slice(insertAt);
	const leadingPad = tail.match(/^\s+/)?.[0].length ?? 0;
	if (leadingPad > 0) {
		tail = tail.slice(Math.min(leadingPad, ghostVisible));
	} else {
		const trailingPad = tail.match(/\s+$/)?.[0].length ?? 0;
		if (trailingPad > 0) {
			tail = tail.slice(0, Math.max(0, tail.length - Math.min(trailingPad, ghostVisible)));
		}
	}
	result[cursorLineIdx] = leftPart + ghostStyled + tail;
	return result;
}

/** Strip ANSI/OSC/APC escape sequences and the cursor marker for width measurement. */
function stripAnsi(s: string): string {
	return s
		.replace(/\x1b\[[0-9;:?]*[ -/]*[@-~]/g, "")
		.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
		.replace(/\x1b[_^P][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
		.replace(CURSOR_MARKER, "");
}

// ---------------------------------------------------------------------------
// Suggestion state (editor-independent acceptance; rendering branches by mode)
// ---------------------------------------------------------------------------

export interface SuggestionState {
	suggestion: string;
	lastSuggestion: string;
	/** Distinct suggestions for this settle, newest last. */
	alternatives: string[];
	/** Index into `alternatives` currently shown. */
	altIndex: number;
	acceptKey: string;
	/** Key id that manually triggers suggestion compute on an empty editor. */
	suggestKey: string;
	/**
	 * Controller-owned manual compute entry point. Set by activate(); the
	 * input handler (and GhostEditor fallback) invokes it when the suggest
	 * key fires. Undefined in unit-constructed states that never activated.
	 */
	requestSuggest?: () => void;
	/**
	 * True while a manual (suggest-key / suggest-command) request is in flight
	 * with its progress hint on the widget. Cleared when the batch renders,
	 * fails, or is aborted. Auto settle computes never set this (background).
	 */
	suggesting?: boolean;
	renderMode: RenderMode;
	rearmDelayMs: number;
	rearmTimer: ReturnType<typeof setTimeout> | undefined;
	rearmCheckTimer: ReturnType<typeof setTimeout> | undefined;
	/**
	 * Bumped on every user interaction and every reset. Any in-flight compute
	 * whose captured generation no longer matches is discarded (F-08).
	 */
	inputGeneration: number;
	isIdleGetter: () => boolean;
	getEditorText: () => string;
	setEditorText: (text: string) => void;
	publishWidget: (content: string[] | undefined) => void;
	renderGhost: (() => void) | undefined;
	/**
	 * Permanently switch this session from ghost/both to widget mode after a
	 * ghost rendering failure (the other editor owner gets restored). Guarded:
	 * the first call wins, later calls are no-ops. Undefined when ghost was
	 * never attempted (widget-only sessions).
	 */
	fallbackToWidget: (() => void) | undefined;
	/** Abort + clear any in-flight suggestion request (F-08: user input cancels work). */
	abortInflight: () => void;
	/**
	 * Set by the global terminal-input listener for the current dispatch.
	 * Custom editors consume this marker so they do not process the same key
	 * twice, while still providing a fallback when OMP bypasses the global
	 * listener during editor dispatch. The generation avoids a stale marker
	 * suppressing a later identical key if another listener consumed the input.
	 */
	globalInputData?: string;
	globalInputGeneration?: number;
}

/** Accept-key + carousel hint, e.g. `(Enter · ←→)` or `(Enter · 2/3 ←→)`. */
export function formatSuggestionHint(state: SuggestionState): string {
	const key = humanizeKey(state.acceptKey);
	const n =
		state.alternatives.length > 0
			? state.alternatives.length
			: state.suggestion
				? 1
				: 0;
	const i = state.alternatives.length > 0 ? state.altIndex + 1 : 1;
	if (n <= 1) return `(${key} · ←→)`;
	return `(${key} · ${i}/${n} ←→)`;
}

/** Publish the below-editor widget (or clear it when there's no suggestion). */
function renderWidget(state: SuggestionState): void {
	if (state.suggestion) {
		state.publishWidget([
			`${ACCENT}↳ next:${RESET} ${state.suggestion}  ${ACCENT}${DIM}${formatSuggestionHint(state)}${RESET}`,
		]);
	} else {
		state.publishWidget(undefined);
	}
}

/** Below-editor progress line while a manual suggest request is in flight. */
const SUGGESTING_LINE = `${DIM}↳ suggesting…${RESET}`;

/** Publish the manual-suggest progress hint (mirrors the enhance "enhancing" hint). */
function showSuggesting(state: SuggestionState): void {
	state.suggesting = true;
	state.publishWidget([SUGGESTING_LINE]);
}

/**
 * Drop a stale manual-suggest progress hint. Clears the widget only when no
 * suggestion took its place; idempotent.
 */
function clearSuggesting(state: SuggestionState): void {
	if (!state.suggesting) return;
	state.suggesting = false;
	if (!state.suggestion) state.publishWidget(undefined);
}

function renderSuggestion(state: SuggestionState): void {
	const mode = state.renderMode;
	const showGhost = mode === "ghost" || mode === "both";
	const showWidget = mode === "widget" || mode === "both";
	if (showGhost) state.renderGhost?.();
	if (showWidget) renderWidget(state);
}

/**
 * Show a suggestion. Guarded twice: the captured input generation must still
 * match (no intervening user interaction) and the editor must still be empty
 * (no submit/turn since the request started). The `checkIdle` render gate
 * applies on Pi (agent_settled + real-time idle); OMP's compute path skips it
 * because the terminal agent_end fires before the session unwinds — the
 * generation/abort guards are its stale-result protection. The re-arm path
 * always keeps the real-time idle gate (user-driven rendering while the agent
 * is busy must not show).
 */
function showSuggestion(
	state: SuggestionState,
	text: string,
	generation: number,
	checkIdle: boolean,
): void {
	if (generation !== state.inputGeneration) return;
	if (state.getEditorText().length > 0) return;
	if (checkIdle && !state.isIdleGetter()) return;
	state.suggestion = text;
	state.lastSuggestion = text;
	const existing = state.alternatives.findIndex(
		(s) => suggestionKey(s) === suggestionKey(text),
	);
	if (existing >= 0) state.altIndex = existing;
	else {
		state.alternatives = [text];
		state.altIndex = 0;
	}
	clearRearmTimer(state);
	clearRearmCheckTimer(state);
	renderSuggestion(state);
}

function showSuggestionBatch(
	state: SuggestionState,
	texts: readonly string[],
	generation: number,
	checkIdle: boolean,
): void {
	if (generation !== state.inputGeneration) return;
	if (state.getEditorText().length > 0) return;
	if (checkIdle && !state.isIdleGetter()) return;
	const first = texts[0];
	if (!first) return;
	state.alternatives = texts.slice(0, SUGGESTION_BATCH_SIZE);
	state.altIndex = 0;
	state.suggestion = first;
	state.lastSuggestion = first;
	clearRearmTimer(state);
	clearRearmCheckTimer(state);
	renderSuggestion(state);
}

function applyAltIndex(state: SuggestionState, index: number): void {
	const text = state.alternatives[index];
	if (!text) return;
	state.altIndex = index;
	state.suggestion = text;
	state.lastSuggestion = text;
	renderSuggestion(state);
}

function cyclePrevious(state: SuggestionState): void {
	const n = state.alternatives.length;
	if (n === 0) return;
	applyAltIndex(state, (state.altIndex - 1 + n) % n);
}

function cycleNext(state: SuggestionState): void {
	const n = state.alternatives.length;
	if (n === 0) return;
	applyAltIndex(state, (state.altIndex + 1) % n);
}

/**
 * Dismiss the active suggestion (widget + ghost) while keeping the cached
 * last suggestion for a later delete-to-empty re-arm. The caller bumps the
 * input generation to invalidate in-flight work.
 */
function dismissSuggestion(state: SuggestionState): void {
	clearRearmTimer(state);
	clearRearmCheckTimer(state);
	clearSuggesting(state);
	if (state.suggestion) {
		state.suggestion = "";
		renderSuggestion(state);
	}
}

/**
 * Full reset: dismiss, drop the cached suggestion, and bump the generation so
 * any in-flight compute cannot publish. Used on submit/turn/agent/session
 * lifecycle events.
 */
function clearSuggestion(state: SuggestionState | undefined): void {
	if (!state) return;
	clearRearmTimer(state);
	clearRearmCheckTimer(state);
	clearSuggesting(state);
	state.inputGeneration += 1;
	state.alternatives = [];
	state.altIndex = 0;
	if (state.suggestion) {
		state.suggestion = "";
		renderSuggestion(state);
	}
	state.lastSuggestion = "";
}

function clearRearmTimer(state: SuggestionState): void {
	if (state.rearmTimer !== undefined) {
		clearTimeout(state.rearmTimer);
		state.rearmTimer = undefined;
	}
}

function clearRearmCheckTimer(state: SuggestionState): void {
	if (state.rearmCheckTimer !== undefined) {
		clearTimeout(state.rearmCheckTimer);
		state.rearmCheckTimer = undefined;
	}
}

/**
 * After a delete-to-empty transition, re-arm the last suggestion after
 * rearmDelayMs (no new model call). Only a genuine non-empty -> empty
 * transition arms the timers (F-09); dismissal via Escape/up/down/focus never
 * does. Left/right (or Alt+< / Alt+>) while a suggestion is showing wrap this
 * turn's batch.
 * The 50ms outer check defers until the editor has processed the key,
 * and re-polls for a bounded window (REARM_CHECK_POLLS) so a slow or
 * chunked delete that has not finished emptying the editor at the first
 * check still arms once it does — a one-shot check silently dropped the
 * re-arm whenever the editor lagged past 50ms (observed on OMP with chunked
 * terminal input).
 */
const REARM_CHECK_INTERVAL_MS = 50;
const REARM_CHECK_POLLS = 12; // ~600ms window for the editor to settle empty

function scheduleRearmCheck(
	state: SuggestionState,
	editorTextBefore: string,
	pollsLeft: number = REARM_CHECK_POLLS,
): void {
	// Nothing to delete from. IMPORTANT: return BEFORE clearing the pending
	// check — backspace auto-repeat (or a trailing delete burst) keeps firing
	// events with an already-empty editor, and clearing here would cancel the
	// check armed by the last real delete, silently dropping the re-arm.
	if (editorTextBefore.length === 0) return;
	clearRearmCheckTimer(state);
	if (pollsLeft <= 0) return; // delete never settled empty; next key re-arms
	state.rearmCheckTimer = setTimeout(() => {
		state.rearmCheckTimer = undefined;
		if (state.suggestion) return; // already showing
		if (!state.lastSuggestion) return; // nothing to re-arm with
		if (!state.isIdleGetter()) return; // agent running
		const editorLen = state.getEditorText().length;
		if (editorLen > 0) {
			// Still deleting (or the editor is processing chunked input):
			// re-check shortly; only a sustained non-empty state (the user is
			// typing something new) stops the re-arm, and the next keystroke
			// re-schedules anyway.
			scheduleRearmCheck(state, state.getEditorText(), pollsLeft - 1);
			return;
		}
		clearRearmTimer(state);
		state.rearmTimer = setTimeout(() => {
			state.rearmTimer = undefined;
			if (state.suggestion) return;
			if (!state.isIdleGetter()) return;
			if (state.getEditorText().length > 0) return;
			showSuggestion(
				state,
				state.lastSuggestion,
				state.inputGeneration,
				true,
			);
		}, state.rearmDelayMs);
	}, REARM_CHECK_INTERVAL_MS);
}

// ---------------------------------------------------------------------------
// Enhance-prompt state + key handling (in-place rewrite of the typed prompt)
// ---------------------------------------------------------------------------

export type EnhanceHintKind =
	| "classifying"
	| "enhancing"
	| "enhanced"
	| "unchanged"
	| "original";

/**
 * Rewrite style: polish only (enhance), tighten a clear-but-loose ask (sharpen),
 * or name the problem for an unclear one (reframe). pstack-derived prompts.
 */
export type EnhanceMode = "enhance" | "sharpen" | "reframe";

/** Heaviest touch first: reframe (unclear), sharpen (loose), enhance (solid). */
const ENHANCE_MODE_LADDER: readonly EnhanceMode[] = [
	"reframe",
	"sharpen",
	"enhance",
];

/** The ladder rotated so the automatic pick comes first; repeat presses walk it. */
function enhanceCycleFrom(start: EnhanceMode): EnhanceMode[] {
	const i = ENHANCE_MODE_LADDER.indexOf(start);
	return [...ENHANCE_MODE_LADDER.slice(i), ...ENHANCE_MODE_LADDER.slice(0, i)];
}

/** The current editor view and cached results for an enhancement session. */
export interface EnhanceRuntime {
	/** The user's text before the last enhance (for revert). */
	original?: string;
	/** The rewrite currently on offer (cached so toggling never re-calls the model). */
	enhanced?: string;
	showing: "none" | "enhanced" | "original";
	/** Mode of the completed result, so hints name it. */
	mode?: EnhanceMode;
	/** Cycle order for an automatic pick, starting at the pick. */
	order?: EnhanceMode[];
	/** Rewrite per mode; null means that mode found nothing to change. */
	results?: Partial<Record<EnhanceMode, string | null>>;
	/** Index in `order` of the rewrite on show; `order.length` after a full cycle. */
	cursor?: number;
	pending: boolean;
}

/** One cycle step: rewrite the original draft in `mode` while the editor holds `editorText`. */
interface EnhanceStep {
	mode: EnhanceMode;
	editorText: string;
}

/** Everything the input handler needs to drive enhance without the controller. */
export interface EnhanceController {
	enabled: boolean;
	key: string;
	runtime: EnhanceRuntime;
	/** Kick off an async rewrite of `text` (fire-and-forget); `step` forces a mode. */
	trigger: (text: string, step?: EnhanceStep) => void;
	/** Publish (or clear, with undefined) the below-editor enhance hint. */
	showHint: (
		kind: EnhanceHintKind | undefined,
		mode?: EnhanceMode,
	) => void;
	/** Abort an in-flight rewrite. */
	abort: () => void;
}

export function resetEnhanceRuntime(rt: EnhanceRuntime): void {
	rt.original = undefined;
	rt.enhanced = undefined;
	rt.mode = undefined;
	rt.order = undefined;
	rt.results = undefined;
	rt.cursor = undefined;
	rt.showing = "none";
	rt.pending = false;
}

function nextAutoCycleIndex(rt: EnhanceRuntime, from: number): number {
	const order = rt.order!;
	while (from < order.length && rt.results![order[from]!] === null) from++;
	return from;
}

/**
 * Next press on an automatically moded draft: show the next mode's rewrite of
 * the original (cached, or one model call), skipping modes that found nothing to
 * change. After the last mode, restore the original; the press after that
 * starts over from the cache.
 */
function stepAutoCycle(
	state: SuggestionState,
	enhance: EnhanceController,
	text: string,
): void {
	const rt = enhance.runtime;
	const order = rt.order!;
	const results = rt.results!;
	const original = rt.original!;
	let i = nextAutoCycleIndex(rt, (rt.cursor ?? -1) + 1);
	if (i >= order.length) {
		if (text !== original) {
			state.setEditorText(original);
			rt.showing = "original";
			rt.cursor = order.length;
			enhance.showHint("original", rt.mode);
			return;
		}
		i = nextAutoCycleIndex(rt, 0);
		if (i >= order.length) return; // every mode found nothing to change
	}
	const mode = order[i]!;
	const cached = results[mode];
	if (typeof cached === "string") {
		state.setEditorText(cached);
		rt.enhanced = cached;
		rt.mode = mode;
		rt.cursor = i;
		rt.showing = "enhanced";
		enhance.showHint("enhanced", mode);
		return;
	}
	enhance.trigger(original, { mode, editorText: text });
}

/**
 * Enhance-key press on a non-empty editor. An automatically moded draft cycles
 * through the modes; an explicitly moded one (`/sharpen` etc.) toggles between
 * the cached rewrite and the original. Otherwise starts a fresh rewrite of the
 * current text. Ignored while a rewrite is in flight.
 */
export function handleEnhanceKey(
	state: SuggestionState,
	enhance: EnhanceController,
): void {
	const rt = enhance.runtime;
	if (rt.pending) return;
	const text = state.getEditorText();
	if (
		rt.order &&
		rt.results &&
		rt.original !== undefined &&
		(text === rt.original || (rt.enhanced !== undefined && text === rt.enhanced))
	) {
		stepAutoCycle(state, enhance, text);
		return;
	}
	if (
		rt.showing === "enhanced" &&
		rt.enhanced !== undefined &&
		rt.original !== undefined &&
		text === rt.enhanced
	) {
		state.setEditorText(rt.original);
		rt.showing = "original";
		enhance.showHint("original", rt.mode);
		return;
	}
	if (
		rt.showing === "original" &&
		rt.enhanced !== undefined &&
		rt.original !== undefined &&
		text === rt.original
	) {
		state.setEditorText(rt.enhanced);
		rt.showing = "enhanced";
		enhance.showHint("enhanced", rt.mode);
		return;
	}
	if (text.trim().length === 0) return;
	resetEnhanceRuntime(rt);
	enhance.trigger(text);
}

/** Escape while an enhancement is showing: restore the original and clear state. */
export function revertEnhance(
	state: SuggestionState,
	enhance: EnhanceController,
): void {
	const rt = enhance.runtime;
	enhance.abort();
	if (
		rt.showing === "enhanced" &&
		rt.original !== undefined &&
		state.getEditorText() === rt.enhanced
	) {
		state.setEditorText(rt.original);
	}
	resetEnhanceRuntime(rt);
	enhance.showHint(undefined);
}

/**
 * Raw terminal-input handler. Accept key fills the editor; left/right (or
 * Alt+< / Alt+>) wrap this turn's batch while a suggestion is showing on an
 * empty editor; any other
 * key dismisses immediately (F-04), invalidates in-flight work (F-08), and
 * schedules a re-arm only for a genuine delete-to-empty transition (F-09).
 * Editor-independent via ctx.ui.onTerminalInput. The same policy is also used
 * by GhostEditor as an editor-local fallback because OMP versions can dispatch
 * custom-editor input without invoking the extension's global listener.
 *
 * `canonicalKeyId` returns the host-decoded canonical id for this dispatch
 * (OMP 19's composer key hook). When present it is authoritative; the raw
 * matcher still runs so a host that reports a sequence the id misses keeps
 * working.
 */
function makeInputHandler(
	state: SuggestionState,
	enhance?: EnhanceController,
	recordGlobalInput = true,
	canonicalKeyId?: () => string | undefined,
): (data: string) => { consume?: boolean } | undefined {
	const checkEnhanceEdit = () => {
		if (!enhance) return;
		const rt = enhance.runtime;
		if (rt.showing === "none" && !rt.pending && !rt.order) return;
		const displayed = rt.showing === "enhanced" ? rt.enhanced : rt.original;
		if (state.getEditorText() === displayed) return;
		enhance.abort();
		resetEnhanceRuntime(rt);
		enhance.showHint(undefined);
	};
	return (data: string) => {
		const markGlobalInput = () => {
			if (!recordGlobalInput) return;
			state.globalInputData = data;
			state.globalInputGeneration = state.inputGeneration;
		};
		/** Canonical host id wins; the raw matcher covers hosts without ids. */
		const matchesConfiguredKey = (configured: string): boolean =>
			configured === canonicalKeyId?.() || matchesKey(data, configured);

		// Kitty protocol sends press then release. Release is not a real edit.
		if (isKittyKeyRelease(data)) return undefined;

		checkEnhanceEdit();

		// Enhance: rewrite the current (non-empty) editor text in place. Placed
		// before the empty-editor accept/carousel branches so it is never
		// shadowed. Enhancement tracks editor text separately from the
		// suggestion input generation so cursor movement preserves the cycle.
		if (enhance?.enabled) {
			if (
				matchesConfiguredKey(enhance.key) ||
				matchesAcceptKeyRaw(data, enhance.key)
			) {
				handleEnhanceKey(state, enhance);
				return { consume: true };
			}
			if (data === "\x1b") {
				const rt = enhance.runtime;
				const hasResult = rt.showing !== "none" || rt.order !== undefined;
				if (hasResult || rt.pending) revertEnhance(state, enhance);
				if (hasResult) return { consume: true };
			}
		}

		const isAcceptKey =
			matchesConfiguredKey(state.acceptKey) ||
			matchesAcceptKeyRaw(data, state.acceptKey);
		const editorTextBefore = state.getEditorText();

		if (
			isAcceptKey &&
			state.suggestion &&
			state.isIdleGetter() &&
			editorTextBefore.length === 0
		) {
			// Accept: fill the editor, keep the suggestion cached for delete-to-empty
			// re-arm, clear the widget, bump the input generation (invalidates any
			// in-flight compute), and remember there is nothing to delete yet.
			state.lastSuggestion = state.suggestion;
			state.suggestion = "";
			state.inputGeneration += 1;
			clearRearmTimer(state);
			clearRearmCheckTimer(state);
			state.abortInflight();
			state.setEditorText(state.lastSuggestion);
			state.publishWidget(undefined);
			scheduleRearmCheck(state, editorTextBefore);
			return { consume: true };
		}

		// Carousel: left/right (or Alt+< / Alt+>) while a suggestion is showing
		// on an empty editor. Wrap within this turn's batch. No extra model call.
		if (
			state.suggestion &&
			state.isIdleGetter() &&
			editorTextBefore.length === 0 &&
			(isLeftArrow(data) || isRightArrow(data))
		) {
			if (isLeftArrow(data)) cyclePrevious(state);
			else cycleNext(state);
			return { consume: true };
		}
		// Manual trigger: suggest key on an empty idle editor computes a fresh
		// batch on demand (manual-only mode when autoSuggest is false). After
		// accept/carousel so a shared key still accepts first while a
		// suggestion is showing; a distinct key recomputes over it.
		if (
			(matchesConfiguredKey(state.suggestKey) ||
				matchesAcceptKeyRaw(data, state.suggestKey)) &&
			state.isIdleGetter() &&
			editorTextBefore.length === 0
		) {
			// Mark first: GhostEditor's fallback must see this dispatch as
			// handled or it would fire the same key a second time.
			markGlobalInput();
			state.requestSuggest?.();
			return { consume: true };
		}

		if (enhance?.runtime.original !== undefined) queueMicrotask(checkEnhanceEdit);

		// Non-accept key: dismiss any active suggestion, abort in-flight work,
		// and pass the key through to the editor. A delete key arriving on an
		// already-empty editor (backspace auto-repeat / trailing delete burst)
		// must NOT cancel a pending re-arm — dismissSuggestion clears the
		// re-arm timers. Every other key (Escape, up/down, printable) still
		// cancels a pending re-arm, preserving "dismissing never re-arms".
		const isDeleteKey =
			data === "\x7f" || data === "\x08" || data === "\x1b[3~";
		if (state.suggestion || !isDeleteKey) dismissSuggestion(state);
		state.inputGeneration += 1;
		markGlobalInput();
		state.abortInflight();
		scheduleRearmCheck(state, editorTextBefore);
		return undefined;
	};
}

// ---------------------------------------------------------------------------
// Default system prompt
// ---------------------------------------------------------------------------

const REQUIRED_REPLY_GATE = `Mandatory gate: first decide whether the latest assistant message shows that progress requires the user to reply now. Base this decision on the latest assistant message; never revive an earlier request that it resolved or superseded. Reply with the single word NONE unless the user must choose, approve, confirm, clarify, provide missing information, or perform an action only the user can do. Treat a stated blocker or dependency as requiring a reply even when it is not phrased as a question or request. Completed work, answers, explanations, status updates, and optional follow-up invitations require NONE only when they contain no required user decision, information, or action; a required reply always wins. Never invent new work or suggest unsolicited next steps. This gate overrides any conflicting instruction.`;

export const SYSTEM_PROMPT = `${REQUIRED_REPLY_GATE} When a reply is required, predict up to three distinct replies the user might type next, most likely first, one per line, with no numbering, quotes, markdown or explanation. If the latest assistant message offers an exact reply phrase (for example: Say "merge 304", Reply "LN1 port, LN2 yes", or a quoted option label), the first line must be that phrase exactly, without the surrounding quotes and without the word Say or Reply. Otherwise write the shortest reply that carries the decision, in the user's terse style: 1 to 6 words, imperative, reusing the assistant's own labels, numbers and option ids (for example: merge 304, BS1 yes, CL1-CL3 remove, file it). Never add politeness, reasons, or a restatement of the assistant's sentence. Reply with ONLY those replies; if fewer than three are useful, return fewer lines.`;

function buildSuggestionSystemPrompt(customPrompt: string | undefined): string {
	return customPrompt
		? `${customPrompt}\n\n${REQUIRED_REPLY_GATE}`
		: SYSTEM_PROMPT;
}

/**
 * Built-in system prompt for the default enhance mode.
 */
export const ENHANCE_SYSTEM_PROMPT = `You rewrite a single instruction to a coding agent so it is clearer and more precise, WITHOUT changing its meaning, intent, or scope. Fix grammar, ambiguity, and structure only. Do NOT add new requirements, remove details, answer the request, or invent specifics (names, paths, versions) the user did not provide. You have no other context, so never resolve references the user left implicit — keep them as written. Preserve the user's language and any code, paths, or identifiers verbatim. Reply with ONLY the rewritten instruction: no quotes, no markdown, no code fences, no preamble, no explanation. If it is already clear, reply with it unchanged. If there is no instruction to rewrite, reply with the single word: NONE`;

// Adapted from pstack's /sharpen and /reframe skills (MIT, (c) 2026 Lauren Tan;
// https://github.com/backnotprop/pstack). pstack runs them inside an agent with
// the repo and web; here the model sees only the typed text and its reply
// replaces the editor, so the prompts are reworded for a single rewrite call.

/** /sharpen: make the task deeper, not bigger, then rewrite the prompt. */
const SHARPEN_SYSTEM_PROMPT = `You rewrite a prompt that the user will send to a coding agent. Make the task deeper, not bigger: keep the user's goal and scope, but ask for it the way a top professional in the field would approach it. First work out, silently: (1) what such a professional would do here that the user did not ask for; (2) the rawest primary material they would start from, instead of material already digested for the user; (3) the specific methods and tools they would use; (4) what, other than the user or the agent, would show the result is right (a test, a measurement, a reference implementation, a spec, an independent check). Then write the prompt so it asks for exactly that. Honor every constraint in the draft, including research-only, no-prototyping, no-code-changes, read-only, and scope limits. The draft's constraints take precedence over these instructions. Where the draft permits it, ask the agent to prototype any choice an experiment can settle and recommend an option based on what it observed. Product or preference choices that no experiment can settle stay with the user: say they are the user's to decide. You know nothing about the user's project beyond this text, so never invent names, paths, versions, numbers or facts; where a method depends on something that can be looked up, tell the agent to look it up. Preserve the user's language and any code, paths, or identifiers verbatim. Do not do the task or answer it. Reply with ONLY the rewritten prompt: no quotes, no markdown fences, no preamble, no explanation of the four points. If there is no instruction to rewrite, reply with the single word: NONE`;

/** /reframe: give the user the expert words for what they describe, then rewrite it with them. */
const REFRAME_SYSTEM_PROMPT = `The user describes something they are building or a problem they have, and may not know the expert words for it. Rewrite their description using those words. First work out, silently: (1) whether the description could name more than one underlying problem; if so, list two or three, each with the one term that names it and the sign that would tell it from the others, and pick the likeliest; (2) the established terms (techniques, patterns, named problems) practitioners use for it, ranked by how much each would change what gets built; (3) two or three neighboring fields that solved the same shape of problem under other names, which terms carry over, and where the analogy breaks; (4) what the user did not mention but should care about. Then write the description anew in the user's voice: name the problem with the expert terms first, use the terms where they apply, and say what to ask the agent for. Honor every constraint in the draft, including research-only, no-prototyping, no-code-changes, read-only, and scope limits. The draft's constraints take precedence over these instructions. Keep the requested action: a request to diagnose must remain a request to diagnose, even if a cause seems likely. Use only terms you are sure are real and used this way. Do not cite papers, projects or links. If another reading of the description is plausible, add one short clause naming it so the agent can check. You know nothing about the user's project beyond this text, so never invent names, paths, versions, numbers or facts about it. Preserve the user's code, paths, and identifiers verbatim. Do not do the task or answer it. Reply with ONLY the rewritten description: no quotes, no markdown fences, no preamble, no glossary or list of terms. If there is nothing to rewrite, reply with the single word: NONE`;

const ENHANCE_MODE_PREFIX = /^\/(enhance|sharpen|reframe)(?=\s|$)(?:\r\n|\s)?/;

/** Routes a draft to a rewrite mode with one cheap call; the reply is one word. */
const CLASSIFY_SYSTEM_PROMPT = `You route a draft prompt, written for a coding agent, to one of three rewrite modes. Reply with exactly one lowercase word and nothing else: reframe, sharpen, or enhance.
reframe: the ask is unclear or aimed at the wrong problem. The draft describes symptoms, a vague goal, or a solution that may not fit, and the author may not know what to call what they want.
sharpen: the ask is clear but loose. The goal is evident, but constraints, scope, or success criteria are missing.
enhance: the ask is already solid. At most its grammar, wording, or structure needs polish.
When unsure, pick the lighter touch: enhance over sharpen, sharpen over reframe. Never answer or rewrite the draft. If there is no draft, reply enhance.`;

/** Read the mode word from a classifier reply; undefined when it names none. */
function parseEnhanceMode(raw: string): EnhanceMode | undefined {
	const m = /^(reframe|sharpen|enhance)\.?$/i.exec(raw.trim());
	return m ? (m[1]!.toLowerCase() as EnhanceMode) : undefined;
}

export interface EnhanceRequest {
	mode: EnhanceMode;
	/** True when the user typed the mode as a prefix: never auto-picked or cycled. */
	explicit: boolean;
	/** System prompt for this mode. */
	systemPrompt: string;
	/** Draft body before secret redaction. */
	body: string;
}

/**
 * Select a rewrite mode and extract its draft body. A leading `/enhance`,
 * `/sharpen` or `/reframe` is an explicit override; otherwise `mode` (the
 * automatic pick, default enhance) applies to the whole text. Consume only one
 * separator (including CRLF) so any indentation on the first body line reaches
 * the model.
 */
export function buildEnhanceRequest(
	text: string,
	defaultSystemPrompt?: string,
	mode: EnhanceMode = "enhance",
): EnhanceRequest {
	const m = ENHANCE_MODE_PREFIX.exec(text);
	const picked = m ? (m[1] as EnhanceMode) : mode;
	return {
		mode: picked,
		explicit: m !== null,
		systemPrompt:
			picked === "sharpen"
				? SHARPEN_SYSTEM_PROMPT
				: picked === "reframe"
					? REFRAME_SYSTEM_PROMPT
					: (defaultSystemPrompt ?? ENHANCE_SYSTEM_PROMPT),
		body: m ? text.slice(m[0].length) : text,
	};
}

// ---------------------------------------------------------------------------
// Ghost editor (inline overlay mode — renderMode: "ghost")
// ---------------------------------------------------------------------------
// A render-only editor that overlays the current suggestion
// (state.suggestion) as greyed inline text after the caret via overlayGhost().
// Acceptance/dismissal is normally handled by the global onTerminalInput
// handler; GhostEditor repeats that policy only when OMP bypasses the listener.
// resetExtensionUI on reload/switch is followed by a fresh session_start that
// re-installs it (no per-settle re-installation — F-05).

/** The only TUI capability the ghost repaint path needs. */
interface GhostHostTui {
	requestRender(force?: boolean): void;
}

/** The editor surface GhostEditor extends; pi-tui's Editor satisfies it. */
interface GhostEditorBase {
	tui?: GhostHostTui;
	focused: boolean;
	getText(): string;
	setText(text: string): void;
	render(width: number): readonly string[];
	handleInput(data: string): void;
}

type GhostEditorCtor = new (
	tui: unknown,
	theme: unknown,
	keybindings: unknown,
) => GhostEditorBase;

/**
 * Stand-in base on hosts that dropped the custom-editor API (OMP 19): the class
 * still loads and typechecks, but `ctx.ui.setEditorComponent` is absent so it is
 * never constructed there. Ghost mode falls back to the widget instead.
 */
class NoCustomEditorBase {
	tui?: GhostHostTui;
	constructor(..._args: readonly unknown[]) {}
	render(_width: number): readonly string[] {
		return [];
	}
	handleInput(_data: string): void {}
}

const ghostEditorBaseCtor: GhostEditorCtor =
	typeof HostCustomEditor === "function"
		? (HostCustomEditor as GhostEditorCtor)
		: (NoCustomEditorBase as unknown as GhostEditorCtor);

class GhostEditor extends ghostEditorBaseCtor {
	declare tui?: GhostHostTui;
	private suggestionState: SuggestionState;
	private enhance: EnhanceController | undefined;
	constructor(
		tui: unknown,
		theme: unknown,
		keybindings: unknown,
		state: SuggestionState,
		enhance?: EnhanceController,
	) {
		super(tui, theme, keybindings);
		// Capture the host TUI directly. Pi's CustomEditor sets `this.tui` in
		// its own constructor; OMP's CustomEditor captures it only via an
		// `instanceof` probe that can miss depending on module identity —
		// without it, requestGhostRender silently no-ops and the ghost never
		// repaints after a re-arm.
		this.tui = tui as GhostHostTui;
		this.suggestionState = state;
		this.enhance = enhance;
	}

	/** Public so the controller can trigger a re-render when the ghost value changes. */
	requestGhostRender(): void {
		const paint = (): void => {
			try {
				const tui = this.tui;
				if (!tui || typeof tui.requestRender !== "function") {
					// Missing TUI is a silent no-op on OMP unless we fall back.
					this.suggestionState.fallbackToWidget?.();
					return;
				}
				// Ordinary requestRender() coalesces (`if (#renderRequested) return`)
				// and can be swallowed by the in-flight agent_end frame. Force a
				// new compose so the overlay is not stuck with empty editor lines.
				tui.requestRender(true);
			} catch {
				// Render pipeline broken -> treat as a ghost failure (P1-1).
				this.suggestionState.fallbackToWidget?.();
			}
		};
		// Sync first: Pi tests (and Pi itself) expect a thrown requestRender to
		// fall back immediately. Then one macrotask later for OMP, whose
		// terminal agent_end fires before the session/TUI fully unwinds.
		paint();
		setTimeout(paint, 0);
	}

	render(width: number): string[] {
		// `.slice()` normalizes the base render result: Pi returns a mutable
		// `string[]`, OMP returns `readonly string[]`. The override must return
		// a mutable array to satisfy both hosts' base signatures.
		const base = super.render(width).slice();
		try {
			// Ghost shows the suggestion plus the accept-key / carousel hint
			// (mirroring the widget). The hint sits at the END of the ghost, so
			// width truncation drops the hint first and keeps the suggestion.
			const suggestion = this.suggestionState.suggestion;
			const ghostText = suggestion
				? `${suggestion}  ${formatSuggestionHint(this.suggestionState)}`
				: suggestion;
			return overlayGhost(base, ghostText, width);
		} catch {
			// A ghost overlay failure must never break the editor's own render
			// pass: surface the base lines and permanently fall back to widget
			// mode (restoring the previous editor owner).
			this.suggestionState.fallbackToWidget?.();
			return base;
		}
	}

	handleInput(data: string): void {
		// OMP normally runs the global listener before the focused editor. If
		// that listener was bypassed, apply the same accept/dismiss policy here.
		// A per-dispatch marker prevents duplicate handling when both paths run.
		const globallyHandled =
			this.suggestionState.globalInputData === data &&
			this.suggestionState.globalInputGeneration === this.suggestionState.inputGeneration;
		this.suggestionState.globalInputData = undefined;
		this.suggestionState.globalInputGeneration = undefined;
		if (!globallyHandled) {
			const result = makeInputHandler(
				this.suggestionState,
				this.enhance,
				false,
			)?.(data);
			if (result?.consume) return;
		}
		super.handleInput(data);
		this.tui?.requestRender();
	}
}

export { GhostEditor };

// ---------------------------------------------------------------------------
// Host compatibility boundary (Pi vs Oh My Pi)
// ---------------------------------------------------------------------------
// All host differences live behind this boundary. Controller code consumes
// the normalized helpers (`isInteractiveContext`, `projectTrustedForHost`,
// the transport adapter) instead of raw host fields; every host-only property
// is optional here, and type assertions exist only at this boundary.

/** Runtime host the extension is running under. */
export type HostKind = "pi" | "omp";

/**
 * Capabilities unique to the researched OMP `ExtensionAPI` shape: OMP injects
 * its `pi` coding-agent exports and a TypeBox shim onto the API object; Pi's
 * `ExtensionAPI` exposes neither. Detection is by capability — never by
 * package name, version string, or environment — and happens exactly once per
 * extension factory invocation.
 */
export function detectHost(api: unknown): HostKind {
	const marker = api as { pi?: unknown; typebox?: unknown } | null | undefined;
	return marker && (marker.typebox !== undefined || marker.pi !== undefined)
		? "omp"
		: "pi";
}

/** Minimal shape of the extension context the capability helpers read. */
export interface HostContextLike {
	mode?: unknown;
	hasUI?: boolean;
	isProjectTrusted?: () => boolean;
}

/**
 * Whether this context is an interactive (TUI) session. Pi exposes `mode`
 * (`"tui"` = full TUI); OMP exposes `hasUI` and no `mode`. An unknown context
 * with neither field is conservatively non-interactive.
 */
export function isInteractiveContext(ctx: HostContextLike): boolean {
	return "mode" in ctx && ctx.mode !== undefined
		? ctx.mode === "tui"
		: ctx.hasUI === true;
}

/**
 * Whether the project is trusted for project-config loading. Pi exposes
 * `isProjectTrusted()`; OMP has no project-trust API, so it follows the
 * global privacy floors; there is simply no host project-trust signal to
 * consult.
 */
export function projectTrustedForHost(ctx: HostContextLike): boolean {
	return typeof ctx.isProjectTrusted === "function"
		? ctx.isProjectTrusted()
		: true;
}

/**
 * Narrow structural view of the extension context the controller consumes.
 * Host-specific fields are optional; the compatibility helpers normalize them.
 */
export interface HostCtx extends HostContextLike {
	cwd: string;
	isIdle: () => boolean;
	model: Model<Api> | undefined;
	modelRegistry: {
		find(provider: string, modelId: string): Model<Api> | undefined;
		/** Pi completion transport (absent on OMP). */
		complete?: (
			model: Model<Api>,
			context: Context,
			options?: CompletionOptions,
		) => Promise<AssistantMessage>;
		/** OMP auth resolver (absent on Pi). */
		resolver?: (model: Model<Api>) => unknown;
		getAvailable?(): Array<{ provider: string; id: string; name?: string }>;
	};
	ui: {
		notify(message: string, type?: "info" | "warning" | "error"): void;
		setStatus?: (key: string, text: string | undefined) => void;
		setWidget(
			key: string,
			content: string[] | undefined,
			options?: { placement?: string },
		): void;
		getEditorText(): string;
		setEditorText(text: string): void;
		onTerminalInput(
			handler: (data: string) => { consume?: boolean } | undefined,
		): () => void;
		/** Pi editor-owner getter (absent on OMP). */
		getEditorComponent?: () => unknown;
		setEditorComponent?: (
			factory?:
				| ((
						tui: unknown,
						theme: unknown,
						keybindings: unknown,
				  ) => unknown)
				| undefined,
		) => void;
		/**
		 * OMP 19 composer hooks: keys arrive already decoded to a canonical id.
		 * Absent on Pi and OMP 18, which expose raw terminal input instead.
		 */
		composer?: {
			addKeyHandler?: (
				handler: (key: {
					id: string;
					raw: string;
					kind: "press" | "repeat" | "release";
				}) => boolean,
			) => () => void;
		};
		select?: (
			title: string,
			options: string[],
		) => Promise<string | undefined>;
		confirm?: (title: string, message: string) => Promise<boolean>;
		input?: (
			title: string,
			placeholder?: string,
		) => Promise<string | undefined>;
	};
	sessionManager: { getBranch(): BranchEntry[] };
	reload?: () => Promise<void>;
}

interface CompletionOptions {
	signal?: AbortSignal;
	reasoning?: ThinkingLevel;
	reasoningEffort?: "minimal";
}

/**
 * Narrow runtime view of OMP's completion surface, read from the lazily
 * imported (and OMP-remapped) legacy `@earendil-works/pi-ai` module. Only the
 * single function the extension consumes is declared; everything is typed
 * structurally so no host-specific runtime import is ever required.
 */
export interface OmpCompletionModule {
	completeSimple?: (
		model: Model<Api>,
		context: Context,
		options?: {
			apiKey?: unknown;
			signal?: AbortSignal;
			reasoning?: unknown;
		},
	) => Promise<AssistantMessage>;
}

let ompCompletionModuleOverride: (() => Promise<OmpCompletionModule>) | undefined;
let ompCompletionModulePromise: Promise<OmpCompletionModule> | undefined;

/**
 * Lazy, cached access to OMP's completion module. The dynamic import only
 * executes when the OMP branch actually completes a suggestion — Pi never
 * requires or evaluates it. The promise is cached at module scope so repeated
 * suggestions do not repeat module lookup/allocation; a load rejection is not
 * cached so a transient failure can retry.
 */
function loadOmpCompletionModule(): Promise<OmpCompletionModule> {
	if (!ompCompletionModulePromise) {
		ompCompletionModulePromise = ompCompletionModuleOverride
			? Promise.resolve().then(ompCompletionModuleOverride)
			: import("@earendil-works/pi-ai").then(
					(m) => m as unknown as OmpCompletionModule,
					(err) => {
						ompCompletionModulePromise = undefined;
						throw err;
					},
				);
	}
	return ompCompletionModulePromise;
}

/**
 * Test seam: replace the OMP completion-module loader. Passing `undefined`
 * restores the real lazy import. Tests use this to make OMP completion
 * deterministic and to assert Pi never touches the OMP transport.
 */
export function setOmpCompletionModuleForTests(
	loader: (() => Promise<OmpCompletionModule>) | undefined,
): void {
	ompCompletionModuleOverride = loader;
	ompCompletionModulePromise = undefined;
}

// ---------------------------------------------------------------------------
// Controller / event wiring
// ---------------------------------------------------------------------------

interface NextPromptRef {
	state: SuggestionState | undefined;
	inflight: AbortController | undefined;
	unsubInput: (() => void) | undefined;
	enhance: EnhanceController | undefined;
	enhanceInflight: AbortController | undefined;
	/** Live per-session on/off, seeded from config `enabled` and flipped by `/autosuggest-reply on|off`. */
	sessionEnabled: boolean;
	/** Whether the session wiring (state/listener/editor) is currently installed. */
	active: boolean;
	priorEditorComponent: unknown;
	installedEditorComponent: unknown;
}

export default function nextPromptExtension(pi: ExtensionAPI): void {
	const host = detectHost(pi);
	const ref: NextPromptRef = {
		state: undefined,
		inflight: undefined,
		unsubInput: undefined,
		enhance: undefined,
		enhanceInflight: undefined,
		sessionEnabled: false,
		active: false,
		priorEditorComponent: undefined,
		installedEditorComponent: undefined,
	};
	let effective: EffectiveConfig | undefined;
	const notifiedFallback = { value: false };
	let editorInstalled = false;
	// Tracks a custom-editor install that OMP must reset itself (it has no
	// host-side extension-UI teardown like Pi's resetExtensionUI).
	let editorInstalledForHost = false;

	// Boundary: register lifecycle events and the config command through a
	// structural API view so the host-specific event names typecheck under
	// both hosts' API contracts (Pi has `agent_settled`; OMP has only
	// `agent_end`).
	const api = pi as unknown as {
		on(
			event: string,
			handler: (event: unknown, ctx: HostCtx) => unknown,
		): void;
		registerCommand(
			name: string,
			options: {
				description?: string;
				getArgumentCompletions?: (
					argumentPrefix: string,
				) =>
					| Array<{ value: string; label: string; description?: string }>
					| null;
				handler: (args: string, ctx: HostCtx) => unknown;
			},
		): void;
	};

	function reset(): void {
		ref.inflight?.abort();
		ref.inflight = undefined;
		ref.enhanceInflight?.abort();
		ref.enhanceInflight = undefined;
		clearSuggestion(ref.state);
		if (ref.enhance) {
			resetEnhanceRuntime(ref.enhance.runtime);
			ref.enhance.showHint(undefined);
		}
	}

	function restoreEditor(ctx: HostCtx): void {
		try {
			if (host === "omp") {
				ctx.ui.setEditorComponent?.(undefined);
			} else if (
				ref.installedEditorComponent !== undefined &&
				ctx.ui.getEditorComponent?.() === ref.installedEditorComponent
			) {
				ctx.ui.setEditorComponent?.(ref.priorEditorComponent as never);
			}
		} catch {
			// Best effort; a stale editor only affects rendering.
		}
		ref.priorEditorComponent = undefined;
		ref.installedEditorComponent = undefined;
		editorInstalled = false;
		editorInstalledForHost = false;
	}

	// Build the session's suggestion state, enhance controller, ghost editor
	// (ghost/both render modes), and terminal-input listener. Callable from
	// `session_start` and the live `/autosuggest-reply on` command; a no-op when
	// already active.
	function activate(ctx: HostCtx): void {
		if (!effective || ref.active) return;

		const publishWidget = (content: string[] | undefined) => {
			ctx.ui.setWidget("next-prompt", content, { placement: "belowEditor" });
		};
		const requestedRenderMode: RenderMode = effective.renderMode ?? "widget";
		const canReplaceEditor = typeof ctx.ui.setEditorComponent === "function";
		// OMP 19 removed ctx.ui.setEditorComponent; ghost text has no host hook
		// there (the composer only decorates the draft, it cannot draw after the
		// caret). Render where the host supports it, and say so once per session.
		const renderMode: RenderMode =
			(requestedRenderMode === "ghost" || requestedRenderMode === "both") &&
			!canReplaceEditor
				? "widget"
				: requestedRenderMode;
		if (renderMode !== requestedRenderMode && !notifiedFallback.value) {
			notifiedFallback.value = true;
			ctx.ui.notify(
				"next-prompt: this OMP version removed the custom-editor API; ghost mode is unavailable, using the widget below the input",
				"warning",
			);
		}

		const state: SuggestionState = {
			suggestion: "",
			lastSuggestion: "",
			alternatives: [],
			altIndex: 0,
			acceptKey: effective.acceptKey ?? DEFAULT_ACCEPT_KEY,
			suggestKey: effective.suggestKey ?? DEFAULT_SUGGEST_KEY,
			requestSuggest: () => {
				void manualSuggest(ctx);
			},
			renderMode,
			rearmDelayMs: effective.rearmDelayMs ?? DEFAULT_REARM_MS,
			rearmTimer: undefined,
			rearmCheckTimer: undefined,
			inputGeneration: 0,
			isIdleGetter: () => ctx.isIdle(),
			getEditorText: () => ctx.ui.getEditorText(),
			setEditorText: (text) => ctx.ui.setEditorText(text),
			publishWidget,
			renderGhost: undefined,
			fallbackToWidget: undefined,
			abortInflight: () => {
				ref.inflight?.abort();
				ref.inflight = undefined;
			},
		};
		ref.state = state;

		// Enhance-prompt controller: shares suggestion-model resolution. Disabled
		// when the privacy config failed closed.
		const enhanceKeyValue = effective.enhanceKey ?? DEFAULT_ENHANCE_KEY;
		const enhanceRuntime: EnhanceRuntime = { showing: "none", pending: false };
		const showEnhanceHint = (
			kind: EnhanceHintKind | undefined,
			mode: EnhanceMode = "enhance",
		) => {
			if (kind === undefined) {
				publishWidget(undefined);
				return;
			}
			const key = humanizeKey(enhanceKeyValue);
			const verb = {
				enhance: ["enhancing", "enhanced", "re-enhance"],
				sharpen: ["sharpening", "sharpened", "re-sharpen"],
				reframe: ["reframing", "reframed", "re-reframe"],
			}[mode];
			let line: string;
			if (kind === "classifying") line = `${DIM}↑ choosing mode…${RESET}`;
			else if (kind === "enhancing")
				line = `${DIM}↑ ${verb[0]} prompt…${RESET}`;
			else if (kind === "enhanced" || kind === "unchanged") {
				const order = enhanceRuntime.order;
				const hasNext =
					order && nextAutoCycleIndex(
						enhanceRuntime,
						(enhanceRuntime.cursor ?? -1) + 1,
					) < order.length;
				if (kind === "unchanged") {
					const nextHint = hasNext ? `  (${key} next mode)` : "";
					line = `${ACCENT}↑ ${mode}: nothing to change${RESET}${DIM}${nextHint}${RESET}`;
				} else {
					const action = order
						? `auto · ${key} ${hasNext ? "next mode" : "to restore original"}`
						: key;
					line = `${ACCENT}↑ ${verb[1]}${RESET}${DIM}  (${action} · Esc to revert)${RESET}`;
				}
			} else
				line = `${ACCENT}↑ original${RESET}${DIM}  (${key} to ${enhanceRuntime.order ? "cycle modes again" : verb[2]})${RESET}`;
			publishWidget([line]);
		};
		const enhance: EnhanceController = {
			enabled:
				(effective.enhanceEnabled ?? DEFAULT_ENHANCE_ENABLED) &&
				!effective.computeDisabled,
			key: enhanceKeyValue,
			runtime: enhanceRuntime,
			trigger: (text: string, step?: EnhanceStep) => {
				void maybeEnhance(ctx, text, step);
			},
			showHint: showEnhanceHint,
			abort: () => {
				ref.enhanceInflight?.abort();
				ref.enhanceInflight = undefined;
			},
		};
		ref.enhance = enhance;

		const wantGhost =
			(renderMode === "ghost" || renderMode === "both") &&
			!effective.computeDisabled;
		if (wantGhost && !editorInstalled) {
			// OMP has no getEditorComponent(): `prior` stays undefined there, so a
			// fallback restores the DEFAULT editor rather than a captured owner.
			const prior = ctx.ui.getEditorComponent?.();
			ref.priorEditorComponent = prior;
			const fallbackToWidget = () => {
				if (state.renderMode === "widget") return;
				state.renderMode = "widget";
				state.renderGhost = undefined;
				restoreEditor(ctx);
				ctx.ui.notify(
					"next-prompt: ghost rendering failed (another extension owns the editor); fell back to widget mode",
					"warning",
				);
				renderSuggestion(state);
			};
			state.fallbackToWidget = fallbackToWidget;
			const ghostFactory = (
				tui: unknown,
				theme: unknown,
				kb: unknown,
			) => {
				const ed = new GhostEditor(tui, theme, kb, state, enhance);
				state.renderGhost = () => {
					try {
						ed.requestGhostRender();
					} catch {
						fallbackToWidget();
					}
				};
				return ed;
			};
			ref.installedEditorComponent = ghostFactory;
			try {
				ctx.ui.setEditorComponent?.(ghostFactory);
				if (state.renderMode !== "widget") {
					editorInstalled = true;
					editorInstalledForHost = true;
				}
				if (prior) {
					ctx.ui.notify(
						"next-prompt: another extension owns the editor; using ghost mode, falling back to widget only if ghost rendering fails",
						"warning",
					);
				}
			} catch {
				// Installation threw (e.g. the owner rejected replacement): keep
				// widget mode and surface via the widget.
				fallbackToWidget();
			}
		}

		// Input: OMP 19 exposes the composer key hook and removes raw editor
		// control; the hook's canonical key id is authoritative for the accept,
		// carousel, enhance, and suggest bindings while `key.raw` still drives
		// dismissal and delete-to-empty detection. Pi and OMP 18 keep the
		// editor-independent raw terminal listener.
		const composerKeyHandler = ctx.ui.composer?.addKeyHandler;
		if (composerKeyHandler) {
			let activeKeyId: string | undefined;
			const handleData = makeInputHandler(
				state,
				enhance,
				true,
				() => activeKeyId,
			);
			ref.unsubInput = composerKeyHandler((key) => {
				if (key.kind === "release") return false;
				activeKeyId = key.id;
				return handleData(key.raw)?.consume === true;
			});
		} else {
			ref.unsubInput = ctx.ui.onTerminalInput(
				makeInputHandler(state, enhance),
			);
		}
		ref.active = true;
	}

	// Tear down the current session's wiring — the live `/autosuggest-reply off`
	// path, and any session disabled after having been active.
	function deactivate(ctx: HostCtx): void {
		reset();
		ref.unsubInput?.();
		ref.unsubInput = undefined;
		if (editorInstalled || editorInstalledForHost) {
			restoreEditor(ctx);
		}
		ref.priorEditorComponent = undefined;
		ref.installedEditorComponent = undefined;
		ref.state = undefined;
		ref.enhance = undefined;
		ref.active = false;
	}

	// Status-line badge; best-effort (absent on hosts without setStatus).
	function updateStatusBadge(ctx: HostCtx): void {
		const on = ref.sessionEnabled && ref.active;
		try {
			ctx.ui.setStatus?.("next-prompt", on ? "↳ suggest" : undefined);
		} catch {
			// The status bar is decorative; ignore failures.
		}
	}

	const initializeSession = (_e: unknown, ctx: HostCtx): void => {
		reset();
		ref.unsubInput?.();
		ref.unsubInput = undefined;
		ref.active = false;
		ref.priorEditorComponent = undefined;
		ref.installedEditorComponent = undefined;
		notifiedFallback.value = false;
		editorInstalled = false;

		// F-03: no interactive UI => no invisible suggestion work in headless
		// modes (Pi `mode !== "tui"`, OMP `hasUI !== true`).
		if (!isInteractiveContext(ctx)) {
			ref.state = undefined;
			ref.enhance = undefined;
			ref.sessionEnabled = false;
			effective = undefined;
			return;
		}

		// OMP has no host-side extension-editor reset on session teardown (Pi
		// clears extension UI on reset), so a GhostEditor we installed in a
		// previous session would outlive it with a dead suggestion state.
		if (host === "omp" && editorInstalledForHost) {
			try {
				ctx.ui.setEditorComponent?.(undefined);
			} catch {
				// Best effort; a stale editor only affects rendering.
			}
			editorInstalledForHost = false;
		}

		// F-02: trust-gated, validated config with policy floors applied.
		effective = loadEffectiveConfig(ctx.cwd, {
			projectTrusted: projectTrustedForHost(ctx),
		});
		// Config `enabled` is the per-session DEFAULT; `/autosuggest-reply on|off`
		// overrides it live for this session (the `/advisor` pattern). Sessions
		// start inert unless the default is on.
		ref.sessionEnabled = effective.enabled;
		if (!ref.sessionEnabled) {
			ref.state = undefined;
			ref.enhance = undefined;
			updateStatusBadge(ctx);
			return;
		}
		if (effective.computeDisabled) {
			ctx.ui.notify(
				"next-prompt: invalid privacy-sensitive config; suggestions disabled",
				"warning",
			);
		}
		activate(ctx);
		updateStatusBadge(ctx);
	};
	api.on("session_start", initializeSession);
	// OMP's /new flow removes extension terminal listeners before emitting
	// session_switch. Re-run setup so enhancement and suggestion keys remain live.
	if (host === "omp") api.on("session_switch", initializeSession);

	// Completion lifecycle by host:
	//  - Pi: `agent_settled` is its fully-settled contract (fires once after
	//    the agent is completely done).
	//  - OMP: only terminal `agent_end` events (no `willContinue`) count —
	//    continuations, automatic retries, and pending continuation turns
	//    must never produce a suggestion. OMP has no `agent_settled`.
	// The settle subscription remains installed while a session is off;
	// handleSettled() gates it to a no-op before any model call.
	if (host === "omp") {
		api.on("agent_end", (event, ctx) => {
			if ((event as { willContinue?: boolean } | undefined)?.willContinue === true) {
				return;
			}
			// OMP awaits this handler with a 30s timeout and aborts it. The
			// suggestion model call (especially grok/high-thinking) routinely
			// exceeds that, so the widget never paints. Kick off compute and
			// return immediately; stale-result guards still abort on input.
			// Tests replace the completion-module loader and still await the
			// handler, so return the promise only on that seam.
			const p = handleSettled(ctx);
			if (ompCompletionModuleOverride) return p;
			void p;
		});
	} else {
		api.on("agent_settled", (_e, ctx) => {
			return handleSettled(ctx);
		});
	}

	/**
	 * Shared settled-turn handling. Guard order (unchanged from the Pi
	 * controller): interactive context; session state and effective config
	 * exist; config remains valid after reload; agent is idle; editor is
	 * empty; then `maybeCompute` re-checks `shouldTrigger` before any request.
	 */
	/**
	 * Shared settled-turn handling. Guard order:
	 * interactive context; session state and effective config exist; config
	 * remains valid after reload; agent is idle (Pi only — see below); editor
	 * is empty; then `maybeCompute` re-checks `shouldTrigger` before any
	 * request.
	 *
	 * Host difference: Pi's `agent_settled` fires when the agent is fully
	 * idle, so the idle gate applies. OMP emits the terminal `agent_end`
	 * BEFORE the session unwinds — `ctx.isIdle()` is still false at handler
	 * time (verified live on OMP 17.2.13) — so on OMP the terminal event
	 * itself (after the `willContinue` filter) is the settle signal and the
	 * idle gate is skipped. Stale-output protection is unchanged: any user
	 * interaction bumps the input generation and aborts the in-flight
	 * request, and the render-time guards still apply on Pi.
	 */
	async function handleSettled(ctx: HostCtx): Promise<void> {
		try {
			if (!isInteractiveContext(ctx)) return;
			if (!ref.state || !effective) return;
			// Re-read config so a mid-session edit takes effect on the next
			// settle/end without a reload.
			effective = loadEffectiveConfig(ctx.cwd, {
				projectTrusted: projectTrustedForHost(ctx),
			});
			if (effective.computeDisabled) return;
			if (!ref.sessionEnabled) return;
			// Manual-only mode: settled turns never compute on their own; the
			// user triggers via suggestKey or `/autosuggest-reply suggest`.
			if ((effective.autoSuggest ?? DEFAULT_AUTO_SUGGEST) === false) return;
			if (host === "pi" && !ctx.isIdle()) return;
			if (ctx.ui.getEditorText().length > 0) return;
			await maybeCompute(ctx);
		} catch (err) {
			console.warn("next-prompt: settled-turn handler failed", err);
		}
	}

	// Clear suggestion + abort in-flight the instant the user submits or the agent starts.
	api.on("input", () => {
		reset();
	});
	api.on("turn_start", () => {
		reset();
	});
	api.on("agent_start", () => {
		reset();
	});

	api.on("session_shutdown", () => {
		reset();
		ref.unsubInput?.();
		ref.unsubInput = undefined;
		ref.state = undefined;
		ref.enhance = undefined;
		effective = undefined;
	});


	/**
	 * Explicit user-triggered compute (suggestKey or `/autosuggest-reply
	 * suggest`). Same guards as the settle path, minus the last-message settle
	 * gate (kept inside maybeCompute via `{ manual: true }`): the user asked,
	 * so any transcript context goes. Idle + empty-editor still gate so a
	 * mid-turn or pre-filled invocation never spends quota blindly. Notifies
	 * instead of silently skipping so a dead-feeling keypress is diagnosable.
	 */
	async function manualSuggest(ctx: HostCtx): Promise<void> {
		try {
			if (!isInteractiveContext(ctx)) return;
			if (!ref.state || !effective) return;
			// Re-read config so a mid-session edit takes effect immediately.
			effective = loadEffectiveConfig(ctx.cwd, {
				projectTrusted: projectTrustedForHost(ctx),
			});
			if (effective.computeDisabled) return;
			if (!ref.sessionEnabled) {
				ctx.ui.notify(
					"next-prompt: suggestions OFF for this session — /autosuggest-reply on to enable",
					"info",
				);
				return;
			}
			if (!ctx.isIdle()) {
				ctx.ui.notify("next-prompt: agent busy — try again when idle", "info");
				return;
			}
			if (ctx.ui.getEditorText().length > 0) return;
			await maybeCompute(ctx, { manual: true });
		} catch (err) {
			console.warn("next-prompt: manual suggest failed", err);
		}
	}

	async function maybeCompute(ctx: HostCtx, opts?: { manual?: boolean }): Promise<void> {
		if (!ref.state || !effective) return;
		const state = ref.state;
		ref.inflight?.abort();
		const ac = new AbortController();
		ref.inflight = ac;
		const generation = state.inputGeneration;

		// Manual triggers are explicit user requests: skip the last-message
		// settle gate (assistant-stop) but keep the idle + empty-editor gates
		// so a mid-turn or pre-filled invocation never spends quota blindly.
		if (!opts?.manual) {
			if (
				shouldTrigger(
					ctx.sessionManager.getBranch(),
					// Pi: agent_settled is the fully-idle contract. OMP: the
					// terminal agent_end fires before the session unwinds, so the
					// host event (already filtered for willContinue) is the settle
					// signal — the idle check would always fail there.
					host === "omp" ? true : ctx.isIdle(),
					ctx.ui.getEditorText(),
				) !== "compute"
			) {
				return;
			}
		}
		const resolved = resolveSuggestionModel(ctx, effective, notifiedFallback);
		if (!resolved.model) return;


		const transcript = buildTranscript(
			ctx.sessionManager.getBranch(),
			effective,
		);
		const messages = buildMessages(transcript);
		// Boundary: OMP's `Context.systemPrompt` is `string[]` (system-prompt
		// lines), Pi's is a single `string`. Both hosts accept the same prompt
		// text — OMP just wants it as an array. The cast is confined here.
		const systemPrompt = buildSuggestionSystemPrompt(effective.systemPrompt);
		const context = {
			systemPrompt: host === "omp" ? [systemPrompt] : systemPrompt,
			messages,
		} as unknown as Context;
		const isManual = opts?.manual === true;
		// Drop a stale manual progress hint only while this request still owns
		// the widget (current generation + current flight): a superseded or
		// already-dismissed request must never clobber its successor.
		const clearManualHint = () => {
			if (
				isManual &&
				ref.inflight === ac &&
				generation === state.inputGeneration
			) {
				clearSuggesting(state);
			}
		};
		if (isManual) showSuggesting(state);

		let resp: AssistantMessage | undefined;
		const SUGGESTION_TIMEOUT_MS = 20_000;
		let timedOut = false;
		const timeout = setTimeout(() => {
			timedOut = true;
			ac.abort();
		}, SUGGESTION_TIMEOUT_MS);
		try {
			resp = await completeSuggestion(host, ctx, resolved.model, context, {
				signal: ac.signal,
				reasoning: effective.thinking,
			});
		} catch (err) {
			if (!ac.signal.aborted) {
				ctx.ui.notify("next-prompt: suggestion failed", "error");
			} else if (timedOut && generation === state.inputGeneration) {
				ctx.ui.notify("next-prompt: suggestion timed out", "warning");
			}
			clearManualHint();
			return;
		} finally {
			clearTimeout(timeout);
		}
		if (ac.signal.aborted || generation !== state.inputGeneration) {
			clearManualHint();
			return;
		}
		if (resp === undefined) {
			// transport unavailable; diagnostic already shown
			clearManualHint();
			return;
		}

		if (resp.stopReason !== "stop") {
			if (resp.stopReason === "error") {
				ctx.ui.notify("next-prompt: suggestion model error", "warning");
			}
			clearManualHint();
			return;
		}

		const raw = resp.content
			.filter((c): c is { type: "text"; text: string } => c.type === "text")
			.map((c) => c.text)
			.join("\n");
		const batch = parseSuggestionBatch(raw, effective, transcript);
		if (isManual) state.suggesting = false;
		if (batch.length > 0 && ref.state === state) {
			showSuggestionBatch(state, batch, generation, host === "pi");
		}
		if (isManual && !state.suggestion && ref.state === state) {
			// Empty batch (e.g. NONE) or a stale render gate held: drop the hint.
			// A bumped generation means newer input already owns the widget.
			if (generation === state.inputGeneration) state.publishWidget(undefined);
		}
		if (ref.inflight === ac) ref.inflight = undefined;
	}

	/** Clear enhance in-flight state; keep the hint for whatever the editor still shows. */
	function finishEnhance(enhance: EnhanceController, ac: AbortController): void {
		if (ref.enhanceInflight !== ac) return;
		ref.enhanceInflight = undefined;
		const rt = enhance.runtime;
		rt.pending = false;
		if (rt.showing !== "none") enhance.showHint(rt.showing, rt.mode);
		else if (rt.order) enhance.showHint("unchanged", rt.mode);
		else enhance.showHint(undefined);
	}

	const CLASSIFY_TIMEOUT_MS = 8_000;

	/**
	 * Pick the rewrite mode for a redacted draft. Race completion against
	 * cancellation so a transport that ignores abort cannot delay fallback.
	 */
	async function classifyDraft(
		ctx: HostCtx,
		model: Model<Api>,
		body: string,
		parent: AbortController,
		canDispatch: () => boolean,
	): Promise<EnhanceMode | undefined> {
		const cac = new AbortController();
		const abort = () => cac.abort();
		if (parent.signal.aborted) return undefined;
		parent.signal.addEventListener("abort", abort, { once: true });
		const cancelled = new Promise<undefined>((resolve) => {
			cac.signal.addEventListener("abort", () => resolve(undefined), { once: true });
		});
		const timer = setTimeout(abort, CLASSIFY_TIMEOUT_MS);
		try {
			const resp = await Promise.race([
				cancelled,
				completeSuggestion(
					host,
					ctx,
					model,
					{
						systemPrompt:
							host === "omp" ? [CLASSIFY_SYSTEM_PROMPT] : CLASSIFY_SYSTEM_PROMPT,
						messages: buildMessages(body),
					} as unknown as Context,
					// Pi's registry calls the provider directly. OpenAI Completions
					// reads its native option, while OMP uses the simple options.
					host === "pi" && model.api === "openai-completions"
						? { signal: cac.signal, reasoningEffort: "minimal" }
						: { signal: cac.signal, reasoning: "minimal" },
					canDispatch,
				),
			]);
			if (cac.signal.aborted || resp?.stopReason !== "stop") return undefined;
			return parseEnhanceMode(
				resp.content
					.filter((c): c is { type: "text"; text: string } => c.type === "text")
					.map((c) => c.text)
					.join("\n"),
			);
		} catch {
			return undefined;
		} finally {
			clearTimeout(timer);
			parent.signal.removeEventListener("abort", abort);
		}
	}

	/**
	 * Rewrite a draft and replace the editor text in place. With no `/mode`
	 * prefix the mode is picked by classifyDraft (fallback: enhance); `step`
	 * forces a mode when cycling. Apply a reply only while the request still
	 * owns the editor and its text (`step.editorText`, else the draft) matches.
	 */
	async function maybeEnhance(
		ctx: HostCtx,
		text: string,
		step?: EnhanceStep,
	): Promise<void> {
		if (!ref.state || !effective || !ref.enhance) return;
		const state = ref.state;
		const enhance = ref.enhance;
		if (!enhance.enabled || text.trim().length === 0) return;
		const readConfig = () => loadEffectiveConfig(ctx.cwd, {
			projectTrusted: projectTrustedForHost(ctx),
		});
		const config = readConfig();
		if (config.computeDisabled || config.enhanceEnabled === false) return;
		const editorText = step?.editorText ?? text;
		const collapsedPaste = /\[Paste #\d+(?:,[^\]\r\n]*)?\]/;
		if (host === "omp" && (collapsedPaste.test(text) || collapsedPaste.test(editorText))) {
			ctx.ui.notify(
				"next-prompt: enhance skipped: the draft holds a collapsed paste; expand it first",
				"info",
			);
			return;
		}
		let request = buildEnhanceRequest(
			text,
			config.enhanceSystemPrompt,
			step?.mode,
		);
		if (request.explicit && request.body.trim().length === 0) {
			ctx.ui.notify(
				`next-prompt: type your prompt after /${request.mode}`,
				"info",
			);
			return;
		}

		ref.enhanceInflight?.abort();
		const ac = new AbortController();
		ref.enhanceInflight = ac;
		const stale = () =>
			ac.signal.aborted ||
			ref.enhanceInflight !== ac ||
			ref.state !== state;

		const resolved = resolveSuggestionModel(ctx, config, notifiedFallback);
		if (!resolved.model) {
			ctx.ui.notify("next-prompt: no model available to enhance", "warning");
			finishEnhance(enhance, ac);
			return;
		}
		const destination = destinationOf(resolved.model);
		const canDispatch = () => {
			if (stale() || state.getEditorText() !== editorText) return false;
			const current = readConfig();
			if (current.computeDisabled || current.enhanceEnabled === false) return false;
			const allowed = resolveSuggestionModel(ctx, current, notifiedFallback);
			return sameDestination(destination, destinationOf(allowed.model));
		};

		enhance.runtime.pending = true;
		enhance.runtime.original = text;

		const redacted = redactSecrets(request.body);
		const auto = !request.explicit;
		let mode = request.mode;
		if (auto && step === undefined) {
			enhance.showHint("classifying");
			const picked = await classifyDraft(
				ctx,
				resolved.model,
				redacted,
				ac,
				canDispatch,
			);
			if (!canDispatch()) {
				finishEnhance(enhance, ac);
				return;
			}
			if (picked === undefined) {
				ctx.ui.notify(
					"next-prompt: could not pick a mode; polishing only",
					"info",
				);
			}
			mode = picked ?? "enhance";
			request = buildEnhanceRequest(
				text,
				picked === undefined ? undefined : config.enhanceSystemPrompt,
				mode,
			);
		}
		enhance.showHint("enhancing", mode);
		if (stale()) {
			finishEnhance(enhance, ac);
			return;
		}

		const systemPrompt = request.systemPrompt;
		const context = {
			systemPrompt: host === "omp" ? [systemPrompt] : systemPrompt,
			messages: buildMessages(redacted),
		} as unknown as Context;

		let resp: AssistantMessage | undefined;
		const ENHANCE_TIMEOUT_MS = 20_000;
		let timedOut = false;
		const timeout = setTimeout(() => {
			timedOut = true;
			ac.abort();
		}, ENHANCE_TIMEOUT_MS);
		try {
			resp = await completeSuggestion(
				host,
				ctx,
				resolved.model,
				context,
				{ signal: ac.signal, reasoning: config.thinking },
				canDispatch,
			);
		} catch (err) {
			if (!ac.signal.aborted)
				ctx.ui.notify("next-prompt: enhance failed", "error");
			else if (timedOut && ref.enhanceInflight === ac)
				ctx.ui.notify("next-prompt: enhance timed out", "warning");
			finishEnhance(enhance, ac);
			return;
		} finally {
			clearTimeout(timeout);
		}

		if (stale()) {
			finishEnhance(enhance, ac);
			return;
		}
		if (resp === undefined) {
			finishEnhance(enhance, ac);
			return;
		}
		if (resp.stopReason !== "stop") {
			if (resp.stopReason === "error")
				ctx.ui.notify("next-prompt: enhance model error", "warning");
			finishEnhance(enhance, ac);
			return;
		}

		const raw = resp.content
			.filter((c): c is { type: "text"; text: string } => c.type === "text")
			.map((c) => c.text)
			.join("\n");
		const trimmedReply = raw.trim();
		const echoesEditor = trimmedReply === text.trim();
		const echoesBody = trimmedReply === request.body.trim();
		const enhanced = sanitizeEnhancedPrompt(raw);
		const unchanged = enhanced === text || echoesEditor;
		const alreadyClear =
			enhanced.length === 0 ||
			unchanged ||
			enhanced === request.body ||
			echoesBody;
		const rt = enhance.runtime;
		const editorMatches = ctx.ui.getEditorText() === editorText;
		if (enhanced.length > 0 && !unchanged && editorMatches) {
			if (alreadyClear && request.explicit) {
				ctx.ui.setEditorText(request.body);
			} else if (!alreadyClear) {
				rt.enhanced = enhanced;
				rt.mode = mode;
				rt.showing = "enhanced";
				ctx.ui.setEditorText(enhanced);
			}
		}
		if (auto && editorMatches) {
			// Remember the pick so the next press cycles instead of re-classifying,
			// even when this mode found nothing to change.
			if (step === undefined) {
				rt.order = enhanceCycleFrom(mode);
				rt.results = {};
				rt.cursor = 0;
				rt.mode = mode;
			}
			rt.results![mode] = alreadyClear ? null : enhanced;
			if (step !== undefined && rt.order) rt.cursor = rt.order.indexOf(mode);
		}
		if (alreadyClear && editorMatches && step === undefined) {
			ctx.ui.notify("next-prompt: prompt already clear", "info");
		}
		finishEnhance(enhance, ac);
		if (alreadyClear && editorMatches && step !== undefined) {
			stepAutoCycle(state, enhance, editorText);
		}
	}

	/**
	 * Host-specific completion transport.
	 *  - Pi: `ctx.modelRegistry.complete(model, context, options)`.
	 *  - OMP: `completeSimple` from the lazily imported (and OMP-remapped)
	 *    legacy `@earendil-works/pi-ai` module, invoked with the registry's
	 *    auth resolver as `apiKey`. The module import is cached at module
	 *    scope and never evaluated on Pi.
	 * Returns `undefined` (with one controlled diagnostic) when OMP's
	 * completion API is unavailable; transport errors propagate to the caller
	 * (which reports a single error notification when the request was not
	 * aborted).
	 */
	async function completeSuggestion(
		hostKind: HostKind,
		ctx: HostCtx,
		model: Model<Api>,
		context: Context,
		options: CompletionOptions,
		canDispatch?: () => boolean,
	): Promise<AssistantMessage | undefined> {
		if (hostKind === "pi") {
			if (canDispatch && !canDispatch()) return undefined;
			return ctx.modelRegistry.complete!(model, context, options);
		}
		const mod = await loadOmpCompletionModule();
		if (options.signal?.aborted || (canDispatch && !canDispatch())) return undefined;
		if (!mod.completeSimple) {
			ctx.ui.notify(
				"next-prompt: OMP completion API unavailable; suggestions disabled",
				"warning",
			);
			return undefined;
		}
		return mod.completeSimple(model, context, {
			apiKey: ctx.modelRegistry.resolver?.(model),
			signal: options.signal,
			reasoning: options.reasoning,
		});
	}

	// Live per-session control command: `/autosuggest-reply <on|off|suggest|status|configure>`
	// (mirrors `/advisor`). `on`/`off` flip suggestions for the current session at
	// any turn; `suggest` computes one batch on demand; `status` reports state;
	// `configure` opens the settings wizard.
	function enableForSession(ctx: HostCtx): void {
		effective = loadEffectiveConfig(ctx.cwd, {
			projectTrusted: projectTrustedForHost(ctx),
		});
		ref.sessionEnabled = true;
		if (effective.computeDisabled) {
			ctx.ui.notify(
				"next-prompt: enabled, but the current config is privacy-invalid — suggestions stay disabled until you fix it",
				"warning",
			);
		}
		if (!ref.active) activate(ctx);
		updateStatusBadge(ctx);
		ctx.ui.notify("next-prompt: suggestions ON for this session", "info");
	}

	function disableForSession(ctx: HostCtx): void {
		ref.sessionEnabled = false;
		if (ref.active) deactivate(ctx);
		updateStatusBadge(ctx);
		ctx.ui.notify("next-prompt: suggestions OFF for this session", "info");
	}

	function showStatus(ctx: HostCtx): void {
		const cfg = loadEffectiveConfig(ctx.cwd, {
			projectTrusted: projectTrustedForHost(ctx),
		});
		const on = ref.sessionEnabled && ref.active;
		const model = cfg.model
			? `${cfg.model.provider}/${cfg.model.model}`
			: "(active model)";
		const enhanceOn = (cfg.enhanceEnabled ?? DEFAULT_ENHANCE_ENABLED)
			? cfg.enhanceKey ?? DEFAULT_ENHANCE_KEY
			: "off";
		const auto =
			(cfg.autoSuggest ?? DEFAULT_AUTO_SUGGEST)
				? "auto"
				: `manual (${cfg.suggestKey ?? DEFAULT_SUGGEST_KEY})`;
		const lines = [
			`next-prompt: this session ${on ? "ON" : "OFF"} (default ${cfg.enabled ? "on" : "off"}) — /autosuggest-reply ${on ? "off" : "on"} to toggle`,
			`  model ${model} · render ${cfg.renderMode ?? "widget"} · thinking ${cfg.thinking ?? "model default"}`,
			`  trigger ${auto} · accept ${cfg.acceptKey ?? DEFAULT_ACCEPT_KEY} · enhance ${enhanceOn}`,
		];
		if (cfg.computeDisabled)
			lines.push(
				"  ⚠ privacy-invalid config: suggestions disabled until fixed",
			);
		ctx.ui.notify(lines.join("\n"), "info");
	}

	async function runConfigure(ctx: HostCtx): Promise<void> {
		// Boundary: the command context is interactive, so the optional
		// dialog/model-list fields are present on both hosts.
		const next = await configureInteractively(
			ctx as unknown as Parameters<typeof configureInteractively>[0],
			loadConfig(ctx.cwd),
		);
		if (!next) return;
		const saved = saveConfig(next);
		if (!saved.saved) {
			ctx.ui.notify(
				"next-prompt: failed to save config; changes not applied",
				"error",
			);
			return;
		}
		ctx.ui.notify("next-prompt: config saved — reloading", "info");
		await ctx.reload?.();
	}

	const SUBCOMMANDS = [
		{ value: "on", label: "on", description: "Enable suggestions for this session" },
		{ value: "off", label: "off", description: "Disable suggestions for this session" },
		{ value: "suggest", label: "suggest", description: "Compute suggestions now (manual trigger)" },
		{ value: "status", label: "status", description: "Show current status" },
		{ value: "configure", label: "configure", description: "Open the settings wizard" },
	];
	api.registerCommand("autosuggest-reply", {
		description:
			"Control omp-autosuggest-reply (on | off | suggest | status | configure)",
		getArgumentCompletions: (prefix: string) => {
			const p = prefix.trim().toLowerCase();
			return SUBCOMMANDS.filter((s) => s.value.startsWith(p));
		},
		handler: async (args, ctx) => {
			if (!isInteractiveContext(ctx)) {
				ctx.ui.notify(
					"next-prompt: /autosuggest-reply requires interactive mode",
					"error",
				);
				return;
			}
			const sub = String(args ?? "").trim().toLowerCase().split(/\s+/)[0] ?? "";
			switch (sub) {
				case "on":
					enableForSession(ctx);
					return;
				case "off":
					disableForSession(ctx);
					return;
				case "suggest":
				case "trigger":
					await manualSuggest(ctx);
					return;
				case "config":
				case "configure":
					await runConfigure(ctx);
					return;
				case "":
				case "status":
					showStatus(ctx);
					return;
				default:
					ctx.ui.notify(
						`next-prompt: unknown subcommand "${sub}" — use on | off | suggest | status | configure`,
						"error",
					);
			}
		},
	});
}

/**
 * Interactive config flow. Returns a partial NextPromptConfig to merge+save, or undefined
 * if the user cancelled at the first prompt. Pure-ish (reads models via ctx.modelRegistry;
 * only dialogs are interactive). Exported for unit testing with a stub ctx.
 */
export async function configureInteractively(
	ctx: {
		ui: {
			select: (title: string, options: string[]) => Promise<string | undefined>;
			input: (
				title: string,
				placeholder?: string,
			) => Promise<string | undefined>;
			confirm: (title: string, message: string) => Promise<boolean>;
		};
		modelRegistry: {
			getAvailable(): Array<{ provider: string; id: string; name?: string }>;
		};
	},
	current: NextPromptConfig,
): Promise<Partial<NextPromptConfig> | undefined> {
	const update: Partial<NextPromptConfig> = {};

	// Per-session DEFAULT (opt-in). The live `/autosuggest-reply on|off` command
	// overrides this for a given session at any turn.
	const enabledOn = await ctx.ui.confirm(
		`next-prompt: start new sessions with suggestions ON by default? [${current.enabled ?? DEFAULT_ENABLED}]`,
		"Yes = sessions begin with suggestions on. No = sessions begin off; turn on per session with /autosuggest-reply on.",
	);
	update.enabled = enabledOn;

	// 1. Suggestion model (picker over all available models, or "use current").
	const models = ctx.modelRegistry
		.getAvailable()
		.map((m) => formatModelOption(m));
	const currentLabel = current.model
		? formatModelOption({ ...current.model, id: current.model.model })
		: "(use current model)";
	const modelPick = await ctx.ui.select(
		`next-prompt: suggestion model [${currentLabel}]`,
		["(use current model)", ...models],
	);
	if (modelPick === undefined) return undefined;
	if (modelPick === "(use current model)") update.model = undefined;
	else update.model = parseModelOption(modelPick);

	// 2. renderMode — ghost first (nicer, inline in the box), then widget (reliable
	// below-editor line), then both.
	const renderOptions = [
		"ghost — inline greyed text in the input box",
		"widget — colored line below the input box",
		"both — inline ghost AND the below-editor line",
	];
	const currentRenderLabel = current.renderMode ?? "widget";
	const renderPick = await ctx.ui.select(
		`next-prompt: render mode [${currentRenderLabel}]`,
		renderOptions,
	);
	if (renderPick) update.renderMode = renderPick.split(" — ")[0] as RenderMode;

	// 3. thinking level
	const thinkPick = await ctx.ui.select(
		`next-prompt: thinking level [${current.thinking ?? "(unset)"}]`,
		[...THINKING_OPTIONS],
	);
	if (thinkPick)
		update.thinking =
			thinkPick === THINKING_OPTIONS[0]
				? undefined
				: (thinkPick as ThinkingLevel);

	// 4. acceptKey (free text)
	const acceptPick = await ctx.ui.input(
		`next-prompt: accept key [${current.acceptKey ?? DEFAULT_ACCEPT_KEY}]`,
		current.acceptKey ?? DEFAULT_ACCEPT_KEY,
	);
	if (acceptPick) update.acceptKey = acceptPick.trim();

	// 5. rearmDelayMs (numeric text)
	const rearmPick = await ctx.ui.input(
		`next-prompt: re-arm delay ms [${current.rearmDelayMs ?? DEFAULT_REARM_MS}]`,
		String(current.rearmDelayMs ?? DEFAULT_REARM_MS),
	);
	if (rearmPick) {
		const n = Number(rearmPick.trim());
		if (Number.isInteger(n) && n >= MIN_REARM_DELAY && n <= 60_000)
			update.rearmDelayMs = n;
	}

	// 6. maxTranscriptChars (numeric text)
	const trPick = await ctx.ui.input(
		`next-prompt: max transcript chars [${current.maxTranscriptChars ?? DEFAULT_MAX_TRANSCRIPT}]`,
		String(current.maxTranscriptChars ?? DEFAULT_MAX_TRANSCRIPT),
	);
	if (trPick) {
		const n = Number(trPick.trim());
		if (
			Number.isInteger(n) &&
			n >= MIN_TRANSCRIPT_CHARS &&
			n <= MAX_TRANSCRIPT_CHARS
		)
			update.maxTranscriptChars = n;
	}

	// 7. maxRecentTurns (numeric text; disclosure minimization — empty keeps all)
	const rtPick = await ctx.ui.input(
		`next-prompt: max recent turns sent in transcript (empty = all) [${current.maxRecentTurns ?? "all"}]`,
		current.maxRecentTurns === undefined ? "" : String(current.maxRecentTurns),
	);
	if (rtPick && rtPick.trim().length > 0) {
		const n = Number(rtPick.trim());
		if (Number.isInteger(n) && n >= MIN_RECENT_TURNS && n <= MAX_RECENT_TURNS)
			update.maxRecentTurns = n;
	}

	// 8. maxSuggestionChars (numeric text)
	const sgPick = await ctx.ui.input(
		`next-prompt: max suggestion chars [${current.maxSuggestionChars ?? DEFAULT_MAX_SUGGESTION}]`,
		String(current.maxSuggestionChars ?? DEFAULT_MAX_SUGGESTION),
	);
	if (sgPick) {
		const n = Number(sgPick.trim());
		if (
			Number.isInteger(n) &&
			n >= MIN_SUGGESTION_CHARS &&
			n <= MAX_SUGGESTION_CHARS
		)
			update.maxSuggestionChars = n;
	}

	// 9. allowCrossProvider (confirm)
	const cross = await ctx.ui.confirm(
		`next-prompt: allow cross-provider suggestion (sends transcript to a different provider)? [${current.allowCrossProvider ?? DEFAULT_ALLOW_CROSS_PROVIDER}]`,
		"Yes = always use the configured model, including a different provider, endpoint, or model route. No = fall back to the current model.",
	);
	update.allowCrossProvider = cross;

	// 10. enhanceEnabled (confirm)
	const enhanceOn = await ctx.ui.confirm(
		`next-prompt: enable enhance-prompt keybinding? [${current.enhanceEnabled ?? DEFAULT_ENHANCE_ENABLED}]`,
		"Yes = a keybinding rewrites your current prompt in place for clarity (same key or Esc reverts). No = disable.",
	);
	update.enhanceEnabled = enhanceOn;

	// 11. enhanceKey (free text)
	const enhanceKeyPick = await ctx.ui.input(
		`next-prompt: enhance key [${current.enhanceKey ?? DEFAULT_ENHANCE_KEY}]`,
		current.enhanceKey ?? DEFAULT_ENHANCE_KEY,
	);
	if (enhanceKeyPick) update.enhanceKey = enhanceKeyPick.trim();

	// 12. autoSuggest (confirm) — manual-only mode saves quota: no model call
	// on settle, suggestions compute only via suggestKey or `/autosuggest-reply suggest`.
	const autoOn = await ctx.ui.confirm(
		`next-prompt: auto-suggest after every settled turn? [${current.autoSuggest ?? DEFAULT_AUTO_SUGGEST}]`,
		"Yes = compute after each settled turn (spends quota per turn). No = manual only via the suggest key or /autosuggest-reply suggest.",
	);
	update.autoSuggest = autoOn;

	// 13. suggestKey (free text)
	const suggestKeyPick = await ctx.ui.input(
		`next-prompt: suggest key [${current.suggestKey ?? DEFAULT_SUGGEST_KEY}]`,
		current.suggestKey ?? DEFAULT_SUGGEST_KEY,
	);
	if (suggestKeyPick) update.suggestKey = suggestKeyPick.trim();

	return update;
}
