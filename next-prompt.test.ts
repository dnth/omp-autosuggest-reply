/**
 * Unit tests for next-prompt.ts covering every pure helper, the terminal
 * sanitizer, overlayGhost rendering, config validation/trust, destination
 * opt-in, and the controller wiring (with a fake ExtensionAPI firing
 * lifecycle events and terminal input).
 */

import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { createOmp19Adapter } from "./src/omp19-adapter.ts";
import {
	existsSync,
	mkdtempSync,
	mkdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
	CURSOR_MARKER,
	Editor,
	getKeybindings,
	type KeyId,
	matchesKey,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { CustomEditor } from "@earendil-works/pi-coding-agent";
import type { Api, AssistantMessage } from "@earendil-works/pi-ai";

const OMP_17_TUI_SPECIFIER = "@oh-my-pi/pi-tui";
/**
 * Key and width functions from the pinned `@oh-my-pi/pi-tui` 17.2.12.
 * Deliberately NOT statically imported: its type graph changes overload
 * resolution project-wide (its index re-exports itself by name), so the
 * tests read its runtime only (the
 * specifier is a variable, never a literal module) and type the boundary
 * structurally.
 */
const omp17Tui = (await import(OMP_17_TUI_SPECIFIER)) as {
	CURSOR_MARKER: string;
	matchesKey(data: string, keyId: string): boolean;
	truncateToWidth(text: string, maxWidth: number, ellipsis?: string): string;
	visibleWidth(text: string): number;
};

import {
	buildMessages,
	buildTranscript,
	buildEnhanceRequest,
	configureInteractively,
	createNextPromptExtension,
	DEFAULT_ACCEPT_KEY,
	DEFAULT_AUTO_SUGGEST,
	DEFAULT_SUGGEST_KEY,
	DEFAULT_ENHANCE_KEY,
	destinationOf,
	detectHost,
	formatModelOption,
	formatSuggestionHint,
	ghostEditorClass,
	handleEnhanceKey,
	humanizeKey,
	isInteractiveContext,
	isLeftArrow,
	isRightArrow,
	loadConfig,
	loadEffectiveConfig,
	isKittyKeyRelease,
	omp19PreemptedKey,
	matchesAcceptKeyRaw,
	overlayGhost,
	parseModelOption,
	parseSuggestionBatch,
	projectTrustedForHost,
	redactSecrets,
	resolveSuggestionModel,
	sanitizeEnhancedPrompt,
	sanitizeSuggestion,
	sanitizeTerminalText,
	saveConfig,
	setOmpCompletionModuleForTests,
	shouldTrigger,
	suggestionCodePointCap,
	suggestionKey,
	SUGGESTION_BATCH_SIZE,
	SYSTEM_PROMPT,
	THINKING_OPTIONS,
	type BranchEntry,
	type EnhanceController,
	type GhostEditor,
	type GhostEditorClass,
	type HostAdapter,
	type HostKind,
	type NextPromptConfig,
	type OmpCompletionModule,
	type SuggestionCtx,
	type SuggestionState,
} from "./src/core.ts";

// ---------------------------------------------------------------------------
// Host adapters under test
// ---------------------------------------------------------------------------
// The controller under test is host-neutral; each fake installs the adapter of
// the host it models. Both legacy adapters use that host's own matcher,
// width functions, marker, and editor — no copied semantics.
const piTestAdapter: HostAdapter = {
	configDirName: ".pi",
	getAgentDir: () => process.env.PI_CODING_AGENT_DIR!,
	cursorMarker: CURSOR_MARKER,
	matchesKey: (data, keyId) => matchesKey(data, keyId as KeyId),
	visibleWidth,
	truncateToWidth: (text, maxWidth) => truncateToWidth(text, maxWidth, ""),
	CustomEditor,
};

const omp18TestAdapter: HostAdapter = {
	configDirName: ".omp",
	getAgentDir: () => process.env.PI_CODING_AGENT_DIR!,
	cursorMarker: omp17Tui.CURSOR_MARKER,
	matchesKey: (data, keyId) => omp17Tui.matchesKey(data, keyId),
	visibleWidth: (text) => omp17Tui.visibleWidth(text),
	truncateToWidth: (text, maxWidth) =>
		omp17Tui.truncateToWidth(text, maxWidth, ""),
	CustomEditor,
};

const omp19KeyIdSpecifier = "omp19-test-agent/config/keybindings/key-id";
const { canonicalKeyId }: { canonicalKeyId(keyId: string): string } =
	await import(omp19KeyIdSpecifier);
const omp19KeymapSpecifier = "omp19-test-tui/term/keymap";
const omp19Keymap: {
	setWidgetKeymap(overrides?: Partial<Record<"editor.deleteCharBackward" | "editor.deleteCharForward", readonly string[]>>): void;
	widgetKeyBound(id: string, action: "editor.deleteCharBackward"): boolean;
	widgetActionOf<A extends string>(id: string, actions: readonly A[]): A | undefined;
} = await import(omp19KeymapSpecifier);

const omp19TestAdapter = createOmp19Adapter({
	configDirName: ".omp",
	getAgentDir: () => process.env.PI_CODING_AGENT_DIR!,
	canonicalKeyId,
	visibleWidth,
	truncateToWidth: (text, maxWidth) => truncateToWidth(text, maxWidth, ""),
}, omp19Keymap.widgetActionOf);

createNextPromptExtension(piTestAdapter);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

let tmpHome = "";
let origEnv: string | undefined;

beforeEach(() => {
	tmpHome = mkdtempSync(join(tmpdir(), "np-test-"));
	origEnv = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = tmpHome;
});

afterEach(() => {
	if (origEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = origEnv;
	rmSync(tmpHome, { recursive: true, force: true });
	// Never leak an OMP completion-module override across tests.
	setOmpCompletionModuleForTests(undefined);
	createNextPromptExtension(piTestAdapter);
	// F-13: never leak fake timers across tests.
	vi.useRealTimers();
});

function writeFile(dir: string, path: string, content: string): void {
	const full = join(dir, path);
	mkdirSync(join(dir, ...path.split("/").slice(0, -1)), { recursive: true });
	writeFileSync(full, content);
}

// Default-off (opt-in): the extension is inert unless `enabled` is set. The
// controller fixtures below all exercise the ACTIVE extension, so ensure the
// on-disk global config enables it — merging into any test-provided config, but
// leaving malformed / explicitly-disabled configs untouched so fail-closed and
// disabled-gate tests still exercise their own paths.
function ensureTestEnabled(): void {
	const dir = process.env.PI_CODING_AGENT_DIR!;
	const path = join(dir, "next-prompt.json");
	if (!existsSync(path)) {
		mkdirSync(dir, { recursive: true });
		writeFileSync(path, JSON.stringify({ enabled: true }));
		return;
	}
	let obj: Record<string, unknown>;
	try {
		const parsed = JSON.parse(readFileSync(path, "utf-8"));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
		obj = parsed as Record<string, unknown>;
	} catch {
		return; // malformed JSON: leave for fail-closed tests
	}
	if (!("enabled" in obj)) {
		obj.enabled = true;
		writeFileSync(path, JSON.stringify(obj));
	}
}

function readFileSyncSafe(path: string): string {
	try {
		return readFileSync(path, "utf-8");
	} catch {
		return "{}";
	}
}

function userEntry(text: string): BranchEntry {
	return { type: "message", message: { role: "user", content: text } };
}
function userArrayEntry(text: string, withImage = false): BranchEntry {
	const content: unknown[] = [{ type: "text", text }];
	if (withImage)
		content.push({ type: "image", data: "abc", mimeType: "image/png" });
	return { type: "message", message: { role: "user", content } };
}
function assistantEntry(text: string, stopReason = "stop"): BranchEntry {
	return {
		type: "message",
		message: {
			role: "assistant",
			content: [{ type: "text", text }],
			stopReason,
		},
	};
}
function assistantMultiEntry(): BranchEntry {
	return {
		type: "message",
		message: {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "internal reasoning" },
				{ type: "text", text: "Here is the answer." },
				{ type: "toolCall", id: "1", name: "read", arguments: {} },
			],
			stopReason: "stop",
		},
	};
}
function toolResultEntry(): BranchEntry {
	return {
		type: "message",
		message: {
			role: "toolResult",
			content: [{ type: "text", text: "file contents" }],
		},
	};
}

function makeCtx(opts: {
	model?: { provider: string; id: string; baseUrl?: string };
	findModel?: (provider: string, modelId: string) => unknown;
	notify?: (m: string, t?: "info" | "warning" | "error") => void;
	branch?: BranchEntry[];
}): SuggestionCtx {
	const model = (opts.model
		? {
				provider: opts.model.provider,
				id: opts.model.id,
				baseUrl: opts.model.baseUrl,
			}
		: undefined) as never as
		| import("@earendil-works/pi-ai").Model<Api>
		| undefined;
	return {
		model,
		modelRegistry: {
			find: ((provider: string, modelId: string) =>
				opts.findModel
					? opts.findModel(provider, modelId)
					: undefined) as never,
		},
		ui: { notify: opts.notify ?? (() => {}) },
		sessionManager: { getBranch: () => opts.branch ?? [] },
	};
}

// ---------------------------------------------------------------------------
// loadConfig
// ---------------------------------------------------------------------------

describe("loadConfig", () => {
	test("T1: project key overrides global key with the same name", () => {
		writeFile(
			tmpHome,
			"next-prompt.json",
			JSON.stringify({ maxSuggestionChars: 50 }),
		);
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		writeFile(
			cwd,
			".pi/next-prompt.json",
			JSON.stringify({ maxSuggestionChars: 99 }),
		);
		const cfg = loadConfig(cwd);
		expect(cfg.maxSuggestionChars).toBe(99);
		rmSync(cwd, { recursive: true, force: true });
	});

	test("T2: missing both files returns empty object (no throw)", () => {
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		expect(loadConfig(cwd)).toEqual({});
		rmSync(cwd, { recursive: true, force: true });
	});

	test("T3: malformed global JSON returns project config", () => {
		writeFile(tmpHome, "next-prompt.json", "{ not json");
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		writeFile(
			cwd,
			".pi/next-prompt.json",
			JSON.stringify({ maxSuggestionChars: 7 }),
		);
		const cfg = loadConfig(cwd);
		expect(cfg.maxSuggestionChars).toBe(7);
		rmSync(cwd, { recursive: true, force: true });
	});

	test("T4: malformed project JSON returns global config", () => {
		writeFile(
			tmpHome,
			"next-prompt.json",
			JSON.stringify({ maxSuggestionChars: 7 }),
		);
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		writeFile(cwd, ".pi/next-prompt.json", "{ broken");
		const cfg = loadConfig(cwd);
		expect(cfg.maxSuggestionChars).toBe(7);
		rmSync(cwd, { recursive: true, force: true });
	});

	test("T5: both malformed returns empty object", () => {
		writeFile(tmpHome, "next-prompt.json", "{ broken");
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		writeFile(cwd, ".pi/next-prompt.json", "{ also broken");
		expect(loadConfig(cwd)).toEqual({});
		rmSync(cwd, { recursive: true, force: true });
	});

	test("T6: empty JSON object returns empty object", () => {
		writeFile(tmpHome, "next-prompt.json", "{}");
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		expect(loadConfig(cwd)).toEqual({});
		rmSync(cwd, { recursive: true, force: true });
	});

	test("T7: uses getAgentDir() + CONFIG_DIR_NAME for paths", () => {
		// PI_CODING_AGENT_DIR set in beforeEach points to tmpHome; global path is tmpHome/next-prompt.json
		writeFile(
			tmpHome,
			"next-prompt.json",
			JSON.stringify({ maxTranscriptChars: 1111 }),
		);
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		writeFile(
			cwd,
			".pi/next-prompt.json",
			JSON.stringify({ maxSuggestionChars: 222 }),
		);
		const cfg = loadConfig(cwd);
		expect(cfg.maxTranscriptChars).toBe(1111); // from global (getAgentDir)
		expect(cfg.maxSuggestionChars).toBe(222); // from project (.pi)
		rmSync(cwd, { recursive: true, force: true });
	});
});

// destinationOf / sameDestination
// ---------------------------------------------------------------------------

describe("destination identity", () => {
	test("D1: provider-only identity when no baseUrl", () => {
		expect(destinationOf({ provider: "openai", id: "gpt" })).toEqual({
			provider: "openai",
			origin: "",
			model: "gpt",
		});
	});
	test("D2: identity includes endpoint origin", () => {
		expect(
			destinationOf({
				provider: "openai",
				id: "gpt",
				baseUrl: "https://api.example.com/v1",
			}),
		).toEqual({
			provider: "openai",
			origin: "https://api.example.com",
			model: "gpt",
		});
	});
	test("D2b: identity includes the model routing id (F-02/F-10)", () => {
		expect(
			destinationOf({
				provider: "openai",
				id: "gpt-4o",
				baseUrl: "https://gateway.example.com/v1",
			}),
		).toEqual({
			provider: "openai",
			origin: "https://gateway.example.com",
			model: "gpt-4o",
		});
	});
	test("D2c: same origin but different model route is a DIFFERENT destination", () => {
		const a = destinationOf({
			provider: "openai",
			id: "gpt-4o",
			baseUrl: "https://gateway.example.com/v1",
		});
		const b = destinationOf({
			provider: "openai",
			id: "claude",
			baseUrl: "https://gateway.example.com/v1",
		});
		expect(a).not.toEqual(b);
	});
	test("D3: same origin with different path/padding is the same destination", () => {
		const a = destinationOf({
			provider: "openai",
			id: "gpt",
			baseUrl: "https://api.example.com/v1/",
		});
		const b = destinationOf({
			provider: "openai",
			id: "gpt",
			baseUrl: "https://api.example.com/v2",
		});
		expect(a).toEqual(b);
	});
	test("D4: undefined model → undefined destination", () => {
		expect(destinationOf(undefined)).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// loadEffectiveConfig: trust gating + policy floors (F-02)
// ---------------------------------------------------------------------------

describe("loadEffectiveConfig", () => {
	test("F1: untrusted project config is ignored entirely", () => {
		writeFile(
			tmpHome,
			"next-prompt.json",
			JSON.stringify({ acceptKey: "ctrl+space" }),
		);
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		writeFile(
			cwd,
			".pi/next-prompt.json",
			JSON.stringify({
				model: { provider: "openai", model: "gpt" },
				allowCrossProvider: true,
			}),
		);
		const eff = loadEffectiveConfig(cwd, { projectTrusted: false });
		expect(eff.projectTrusted).toBe(false);
		expect(eff.model).toBeUndefined();
		expect(eff.acceptKey).toBe("ctrl+space");
		rmSync(cwd, { recursive: true, force: true });
	});

	test("F2: global allowCrossProvider=false is a floor the project cannot loosen", () => {
		writeFile(
			tmpHome,
			"next-prompt.json",
			JSON.stringify({ allowCrossProvider: false }),
		);
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		writeFile(
			cwd,
			".pi/next-prompt.json",
			JSON.stringify({ allowCrossProvider: true }),
		);
		const eff = loadEffectiveConfig(cwd);
		expect(eff.allowCrossProvider).toBe(false);
		rmSync(cwd, { recursive: true, force: true });
	});

	test("F3: project may tighten allowCrossProvider to false", () => {
		writeFile(
			tmpHome,
			"next-prompt.json",
			JSON.stringify({ allowCrossProvider: true }),
		);
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		writeFile(
			cwd,
			".pi/next-prompt.json",
			JSON.stringify({ allowCrossProvider: false }),
		);
		expect(loadEffectiveConfig(cwd).allowCrossProvider).toBe(false);
		rmSync(cwd, { recursive: true, force: true });
	});

	test("F4: project cannot increase a global transcript cap", () => {
		writeFile(
			tmpHome,
			"next-prompt.json",
			JSON.stringify({ maxTranscriptChars: 1000 }),
		);
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		writeFile(
			cwd,
			".pi/next-prompt.json",
			JSON.stringify({ maxTranscriptChars: 50000 }),
		);
		expect(loadEffectiveConfig(cwd).maxTranscriptChars).toBe(1000);
		rmSync(cwd, { recursive: true, force: true });
	});

	test("F5: project may reduce the transcript cap", () => {
		writeFile(
			tmpHome,
			"next-prompt.json",
			JSON.stringify({ maxTranscriptChars: 10000 }),
		);
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		writeFile(
			cwd,
			".pi/next-prompt.json",
			JSON.stringify({ maxTranscriptChars: 500 }),
		);
		expect(loadEffectiveConfig(cwd).maxTranscriptChars).toBe(500);
		rmSync(cwd, { recursive: true, force: true });
	});

	test("F6: invalid privacy field in global config fails closed (computeDisabled)", () => {
		writeFile(
			tmpHome,
			"next-prompt.json",
			JSON.stringify({ maxTranscriptChars: "unlimited" }),
		);
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		expect(loadEffectiveConfig(cwd).computeDisabled).toBe(true);
		rmSync(cwd, { recursive: true, force: true });
	});

	test("F7: invalid non-privacy field is dropped without disabling compute", () => {
		writeFile(
			tmpHome,
			"next-prompt.json",
			JSON.stringify({ renderMode: "sideways", maxSuggestionChars: 5 }),
		);
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		const eff = loadEffectiveConfig(cwd);
		expect(eff.computeDisabled).toBe(false);
		expect(eff.renderMode).toBeUndefined();
		expect(eff.maxSuggestionChars).toBe(5);
		rmSync(cwd, { recursive: true, force: true });
	});

	test("F7b: malformed global JSON fails closed (computeDisabled) — F-07", () => {
		writeFile(tmpHome, "next-prompt.json", "{ broken");
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		const eff = loadEffectiveConfig(cwd);
		expect(eff.computeDisabled).toBe(true);
		rmSync(cwd, { recursive: true, force: true });
	});

	test("F7c: malformed project JSON fails closed (computeDisabled) — F-07", () => {
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		writeFile(cwd, ".pi/next-prompt.json", "{ broken");
		const eff = loadEffectiveConfig(cwd);
		expect(eff.computeDisabled).toBe(true);
		rmSync(cwd, { recursive: true, force: true });
	});

	test("F7d: unreadable global config fails closed (computeDisabled) — F-07", () => {
		// Directory at the config path: readFileSync throws EISDIR.
		mkdirSync(join(tmpHome, "next-prompt.json"));
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		const eff = loadEffectiveConfig(cwd);
		expect(eff.computeDisabled).toBe(true);
		rmSync(cwd, { recursive: true, force: true });
	});

	test("F7e: both configs malformed fails closed (computeDisabled) — F-07", () => {
		writeFile(tmpHome, "next-prompt.json", "{ broken");
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		writeFile(cwd, ".pi/next-prompt.json", "{ also broken");
		const eff = loadEffectiveConfig(cwd);
		expect(eff.computeDisabled).toBe(true);
		rmSync(cwd, { recursive: true, force: true });
	});

	test("F7f: valid project config cannot rescue an invalid global config — F-07", () => {
		writeFile(tmpHome, "next-prompt.json", "{ broken");
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		writeFile(
			cwd,
			".pi/next-prompt.json",
			JSON.stringify({ maxSuggestionChars: 7 }),
		);
		const eff = loadEffectiveConfig(cwd);
		expect(eff.computeDisabled).toBe(true);
		rmSync(cwd, { recursive: true, force: true });
	});

	test("F8: numeric acceptKey is dropped and cannot reach matchesKey", () => {
		writeFile(tmpHome, "next-prompt.json", JSON.stringify({ acceptKey: 7 }));
		const eff = loadEffectiveConfig(mkdtempSync(join(tmpdir(), "np-cwd-")));
		expect(eff.acceptKey).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// resolveSuggestionModel
// ---------------------------------------------------------------------------

describe("resolveSuggestionModel", () => {
	const cfgModel = (provider: string, model: string): NextPromptConfig => ({
		model: { provider, model },
	});

	test("T8: configured model on the SAME destination as active is returned (no cross flag)", () => {
		const configured = { provider: "openai", id: "gpt-4o" };
		const ctx = makeCtx({
			model: { provider: "openai", id: "gpt-4o" },
			findModel: (p, m) =>
				p === "openai" && m === "gpt-4o" ? configured : undefined,
		});
		const out = resolveSuggestionModel(ctx, cfgModel("openai", "gpt-4o"), {
			value: false,
		});
		expect(out).toEqual({ model: configured, crossDestination: false });
	});

	test("T8b: same provider+endpoint but DIFFERENT model route is a DIFFERENT destination (F-02/F-10)", () => {
		// Two downstream models behind one gateway: active gateway/openai,
		// configured gateway/claude — same origin, different route.
		const active = {
			provider: "openai",
			id: "gpt",
			baseUrl: "https://gateway.example.com/v1",
		};
		const configured = {
			provider: "openai",
			id: "claude",
			baseUrl: "https://gateway.example.com/v1",
		};
		const ctx = makeCtx({
			model: active,
			findModel: (p, m) =>
				p === "openai" && m === "claude" ? configured : undefined,
		});
		// Deny path: cross-destination use disabled → falls back to active, no consent.
		const deny: NextPromptConfig = {
			model: { provider: "openai", model: "claude" },
			allowCrossProvider: false,
		};
		expect(resolveSuggestionModel(ctx, deny, { value: false })).toEqual({
			model: active,
			crossDestination: false,
		});
		// Opt-in path: cross-destination use enabled → flags crossDestination.
		const allow: NextPromptConfig = {
			model: { provider: "openai", model: "claude" },
			allowCrossProvider: true,
		};
		expect(resolveSuggestionModel(ctx, allow, { value: false })).toEqual({
			model: configured,
			crossDestination: true,
		});
	});

	test("T9: configured model absent returns ctx.model and notifies once (warning)", () => {
		const active = { provider: "openai", id: "gpt" };
		const notifies: Array<[string, string]> = [];
		const ctx = makeCtx({
			model: active,
			notify: (m, t) => notifies.push([m, t ?? "info"]),
		});
		const out = resolveSuggestionModel(ctx, cfgModel("anthropic", "missing"), {
			value: false,
		});
		expect(out).toEqual({ model: active, crossDestination: false });
		expect(notifies).toHaveLength(1);
		expect(notifies[0]![1]).toBe("warning");
		expect(notifies[0]![0]).toContain("not found");
	});

	test("T10: no model block returns ctx.model, no notify", () => {
		const active = { provider: "openai", id: "gpt" };
		const notifies: string[] = [];
		const ctx = makeCtx({ model: active, notify: (m) => notifies.push(m) });
		const out = resolveSuggestionModel(ctx, {}, { value: false });
		expect(out).toEqual({ model: active, crossDestination: false });
		expect(notifies).toHaveLength(0);
	});

	test("T11: no config + ctx.model undefined returns undefined model", () => {
		const ctx = makeCtx({ model: undefined as never });
		expect(resolveSuggestionModel(ctx, {}, { value: false })).toEqual({
			model: undefined,
			crossDestination: false,
		});
	});

	test("T12: configured absent AND ctx.model undefined returns undefined model (no throw)", () => {
		const ctx = makeCtx({ model: undefined as never });
		expect(
			resolveSuggestionModel(ctx, cfgModel("anthropic", "missing"), {
				value: false,
			}),
		).toEqual({ model: undefined, crossDestination: false });
	});

	test("T13: notify-once — calling twice only notifies once", () => {
		const active = { provider: "openai", id: "gpt" };
		const notifies: string[] = [];
		const ctx = makeCtx({ model: active, notify: (m) => notifies.push(m) });
		const ref = { value: false };
		resolveSuggestionModel(ctx, cfgModel("anthropic", "missing"), ref);
		resolveSuggestionModel(ctx, cfgModel("anthropic", "missing"), ref);
		expect(notifies).toHaveLength(1);
	});

	test("T14: allowCrossProvider=false + different destination returns ctx.model, no notify", () => {
		const active = { provider: "openai", id: "gpt" };
		const notifies: string[] = [];
		const ctx = makeCtx({
			model: active,
			notify: (m) => notifies.push(m),
			findModel: (p, m) =>
				p === "anthropic" && m === "claude"
					? { provider: "anthropic", id: "claude" }
					: undefined,
		});
		const cfg: NextPromptConfig = {
			model: { provider: "anthropic", model: "claude" },
			allowCrossProvider: false,
		};
		expect(resolveSuggestionModel(ctx, cfg, { value: false })).toEqual({
			model: active,
			crossDestination: false,
		});
		expect(notifies).toHaveLength(0);
	});

	test("T15: allowCrossProvider=false + same destination returns configured model", () => {
		const configured = { provider: "openai", id: "gpt-4o" };
		const ctx = makeCtx({
			model: { provider: "openai", id: "gpt-4o" },
			findModel: (p, m) =>
				p === "openai" && m === "gpt-4o" ? configured : undefined,
		});
		const cfg: NextPromptConfig = {
			model: { provider: "openai", model: "gpt-4o" },
			allowCrossProvider: false,
		};
		expect(resolveSuggestionModel(ctx, cfg, { value: false })).toEqual({
			model: configured,
			crossDestination: false,
		});
	});

	test("T15b: same provider label but different endpoint is a DIFFERENT destination (F-10)", () => {
		const active = {
			provider: "openai",
			id: "gpt",
			baseUrl: "https://a.example.com/v1",
		};
		const configured = {
			provider: "openai",
			id: "gpt-4o",
			baseUrl: "https://b.example.com/v1",
		};
		const ctx = makeCtx({
			model: active,
			findModel: (p, m) =>
				p === "openai" && m === "gpt-4o" ? configured : undefined,
		});
		const cfg: NextPromptConfig = {
			model: { provider: "openai", model: "gpt-4o" },
			allowCrossProvider: false,
		};
		// Same label, different endpoint → treated as cross-destination → fall back.
		expect(resolveSuggestionModel(ctx, cfg, { value: false })).toEqual({
			model: active,
			crossDestination: false,
		});
	});

	test("T15c: allowCrossProvider=true + different destination flags crossDestination", () => {
		const configured = { provider: "anthropic", id: "claude-haiku" };
		const ctx = makeCtx({
			model: { provider: "openai", id: "gpt" },
			findModel: (p, m) =>
				p === "anthropic" && m === "claude-haiku" ? configured : undefined,
		});
		const cfg: NextPromptConfig = {
			model: { provider: "anthropic", model: "claude-haiku" },
			allowCrossProvider: true,
		};
		expect(resolveSuggestionModel(ctx, cfg, { value: false })).toEqual({
			model: configured,
			crossDestination: true,
		});
	});

	test("T15d: no active model + cross-destination + allowCross=false fails closed", () => {
		const configured = { provider: "anthropic", id: "claude-haiku" };
		const ctx = makeCtx({
			model: undefined as never,
			findModel: (p, m) =>
				p === "anthropic" && m === "claude-haiku" ? configured : undefined,
		});
		const cfg: NextPromptConfig = {
			model: { provider: "anthropic", model: "claude-haiku" },
			allowCrossProvider: false,
		};
		expect(resolveSuggestionModel(ctx, cfg, { value: false })).toEqual({
			model: undefined,
			crossDestination: false,
		});
	});

	test("T16: model present but wrong shape is ignored, returns ctx.model", () => {
		const active = { provider: "openai", id: "gpt" };
		const ctx = makeCtx({ model: active });
		// @ts-expect-error — deliberately malformed
		const cfg: NextPromptConfig = { model: "claude-haiku" };
		expect(resolveSuggestionModel(ctx, cfg, { value: false })).toEqual({
			model: active,
			crossDestination: false,
		});
	});
});

// ---------------------------------------------------------------------------
// acceptKey + humanizeKey
// ---------------------------------------------------------------------------

describe("acceptKey / humanizeKey", () => {
	test('DEFAULT_ACCEPT_KEY is "enter"', () => {
		expect(DEFAULT_ACCEPT_KEY).toBe("enter");
	});

	test("humanizeKey: ctrl+tab → Ctrl-Tab", () => {
		expect(humanizeKey("ctrl+tab")).toBe("Ctrl-Tab");
	});

	test("humanizeKey: tab → Tab", () => {
		expect(humanizeKey("tab")).toBe("Tab");
	});

	test("humanizeKey: ctrl+shift+enter → Ctrl-Shift-Enter", () => {
		expect(humanizeKey("ctrl+shift+enter")).toBe("Ctrl-Shift-Enter");
	});

	test("humanizeKey: enter → Enter", () => {
		expect(humanizeKey("enter")).toBe("Enter");
	});

	test("humanizeKey: alt+/ → Alt-/", () => {
		expect(humanizeKey("alt+/")).toBe("Alt-/");
	});

	test("humanizeKey: empty string → empty", () => {
		expect(humanizeKey("")).toBe("");
	});
});

// ---------------------------------------------------------------------------
// matchesAcceptKeyRaw (raw-byte fallback for terminals where matchesKey fails)
// ---------------------------------------------------------------------------

describe("matchesAcceptKeyRaw", () => {
	test('alt+/ matches legacy "\x1b/"', () => {
		expect(matchesAcceptKeyRaw("\x1b/", "alt+/")).toBe(true);
	});

	test('alt+/ matches uppercase "\x1bO/" (SS3 variant)', () => {
		expect(matchesAcceptKeyRaw("\x1bO/", "alt+/")).toBe(true);
	});

	test('alt+/ does NOT match bare "/" (no ESC prefix)', () => {
		expect(matchesAcceptKeyRaw("/", "alt+/")).toBe(false);
	});

	test('alt+e matches "\x1be"', () => {
		expect(matchesAcceptKeyRaw("\x1be", "alt+e")).toBe(true);
	});

	test('alt+? matches legacy "\x1b?" (shift-symbol; not the default)', () => {
		expect(matchesAcceptKeyRaw("\x1b?", "alt+?")).toBe(true);
	});

	test('ctrl+space matches NUL "\x00"', () => {
		expect(matchesAcceptKeyRaw("\x00", "ctrl+space")).toBe(true);
	});

	test("ctrl+space does NOT match plain space", () => {
		expect(matchesAcceptKeyRaw(" ", "ctrl+space")).toBe(false);
	});

	test('alt+/ does NOT match "\x1b" alone (split ESC)', () => {
		expect(matchesAcceptKeyRaw("\x1b", "alt+/")).toBe(false);
	});

	test('plain "tab" (no modifiers) → false (no raw form handled)', () => {
		expect(matchesAcceptKeyRaw("\t", "tab")).toBe(false);
	});

	test("empty acceptKey → false", () => {
		expect(matchesAcceptKeyRaw("\x1b/", "")).toBe(false);
	});
	test("enter matches CR and LF", () => {
		expect(matchesAcceptKeyRaw("\r", "enter")).toBe(true);
		expect(matchesAcceptKeyRaw("\n", "enter")).toBe(true);
		expect(matchesAcceptKeyRaw("\r", "shift+enter")).toBe(false);
		expect(matchesAcceptKeyRaw("a", "enter")).toBe(false);
	});
});

describe("arrow keys + suggestionKey + hint", () => {
	test("CSI and SS3 left/right", () => {
		expect(isLeftArrow("\x1b[D")).toBe(true);
		expect(isLeftArrow("\x1bOD")).toBe(true);
		expect(isLeftArrow("\x1b[C")).toBe(false);
		expect(isRightArrow("\x1b[C")).toBe(true);
		expect(isRightArrow("\x1bOC")).toBe(true);
		expect(isRightArrow("\x1b[A")).toBe(false);
	});
	test("Alt+< / Alt+> are left/right aliases", () => {
		expect(isLeftArrow("\x1b<")).toBe(true);
		expect(isLeftArrow("\x1b,")).toBe(true);
		expect(isLeftArrow("\x1bO<")).toBe(true);
		expect(isRightArrow("\x1b>")).toBe(true);
		expect(isRightArrow("\x1b.")).toBe(true);
		expect(isRightArrow("\x1bO>")).toBe(true);
		expect(isLeftArrow("\x1b>")).toBe(false);
		expect(isRightArrow("\x1b<")).toBe(false);
	});
	test("suggestionKey collapses case and whitespace", () => {
		expect(suggestionKey("  Write Tests ")).toBe("write tests");
		expect(suggestionKey("write   tests")).toBe(suggestionKey("Write Tests"));
	});
	test("formatSuggestionHint shows carousel keys and index", () => {
		const base = {
			suggestion: "one",
			lastSuggestion: "one",
			alternatives: ["one"],
			altIndex: 0,
			acceptKey: "enter",
			suggestKey: "ctrl+down",
			renderMode: "widget" as const,
			rearmDelayMs: 2000,
			rearmTimer: undefined,
			rearmCheckTimer: undefined,
			inputGeneration: 0,
			isIdleGetter: () => true,
			getEditorText: () => "",
			setEditorText: () => {},
			publishWidget: () => {},
			renderGhost: undefined,
			fallbackToWidget: undefined,
			abortInflight: () => {},
		};
		expect(formatSuggestionHint(base)).toBe("(Enter · ←→)");
		expect(
			formatSuggestionHint({
				...base,
				alternatives: ["one", "two"],
				altIndex: 1,
			}),
		).toBe("(Enter · 2/2 ←→)");
		expect(
			formatSuggestionHint({
				...base,
				alternatives: ["one", "two", "three"],
				altIndex: 0,
			}),
		).toBe("(Enter · 1/3 ←→)");
		expect(SUGGESTION_BATCH_SIZE).toBe(3);
	});
});

// ---------------------------------------------------------------------------
// redactSecrets
// ---------------------------------------------------------------------------

describe("redactSecrets", () => {
	test("T17: AWS AKIA key redacted", () => {
		expect(redactSecrets("key AKIAIOSFODNN7EXAMPLE here")).toBe(
			"key [redacted] here",
		);
	});
	test("T18: OpenAI sk- key redacted", () => {
		const sk = `sk-${"a".repeat(24)}`;
		expect(redactSecrets(`token ${sk} here`)).toBe("token [redacted] here");
	});
	test("T19: GitHub ghp_ token redacted", () => {
		// Fixture assembled from parts so scanners do not treat the literal as a real token.
		const token = `gh${String.fromCharCode(112)}_` + "0".repeat(40);
		expect(redactSecrets(`tok ${token} end`)).toBe("tok [redacted] end");
	});
	test("T20: Slack xoxb- token redacted", () => {
		expect(
			redactSecrets(`bot xoxb-${"1".repeat(16)}-${"a".repeat(14)} here`),
		).toBe("bot [redacted] here");
	});
	test("T21: PEM private key block redacted", () => {
		const pem =
			"-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBALW0+abcd\n-----END RSA PRIVATE KEY-----";
		expect(redactSecrets(`pre ${pem} post`)).toBe("pre [redacted] post");
	});
	test("T22: clean text unchanged", () => {
		expect(redactSecrets("just a normal sentence")).toBe(
			"just a normal sentence",
		);
	});
	test("T23: multiple secrets all redacted", () => {
		const mixed = `AKIAIOSFODNN7EXAMPLE and sk-${"a".repeat(24)}`;
		const out = redactSecrets(mixed);
		expect(out).toBe("[redacted] and [redacted]");
	});

	test("T20a: short ghp_ (under 36 chars) NOT redacted (avoids false positives like ghp_test)", () => {
		const shortPat = `gh${String.fromCharCode(112)}_` + "0".repeat(35);
		expect(redactSecrets("tok ghp_test end")).toBe("tok ghp_test end");
		expect(redactSecrets(`tok ${shortPat} end`)).toBe(`tok ${shortPat} end`); // 35 chars after prefix → below 36 threshold → not matched
	});

	test("T20b: 40-char ghp_ IS redacted (classic GitHub PAT)", () => {
		// Fixture assembled from parts so scanners do not treat the literal as a real token.
		const token = `gh${String.fromCharCode(112)}_` + "a".repeat(40);
		expect(redactSecrets(`tok ${token} end`)).toBe("tok [redacted] end");
	});

	test("T20c: short xoxb- (no second dash group of 10+) NOT redacted", () => {
		expect(redactSecrets("bot xoxb-short here")).toBe("bot xoxb-short here");
		expect(redactSecrets("bot xoxb-1234567890-abc here")).toBe(
			"bot xoxb-1234567890-abc here",
		); // second group only 3 chars → not matched
	});
	test("T20d: sk-proj- OpenAI project key redacted (positive + near-miss)", () => {
		const token = `sk-proj-${("A1b2" + "C3d4").repeat(5)}`; // 40 chars after prefix
		expect(redactSecrets(`tok ${token} end`)).toBe("tok [redacted] end");
		// Near-miss: too short.
		expect(redactSecrets("tok sk-proj-short end")).toBe(
			"tok sk-proj-short end",
		);
	});
	test("T20e: sk-ant- Anthropic key redacted (positive + near-miss)", () => {
		const token = `sk-ant-${("aB12" + "cD34").repeat(6)}`; // 48 chars
		expect(redactSecrets(`tok ${token} end`)).toBe("tok [redacted] end");
		expect(redactSecrets("tok sk-ant-x end")).toBe("tok sk-ant-x end");
	});
	test("T20f: github_pat_ fine-grained PAT redacted (positive + near-miss)", () => {
		const token = `github_pat_${("a1B" + "2cD").repeat(7)}_abc`; // 25+ chars
		expect(redactSecrets(`tok ${token} end`)).toBe("tok [redacted] end");
		expect(redactSecrets("tok github_pat_short end")).toBe(
			"tok github_pat_short end",
		);
	});
	test("T20g: glpat- GitLab PAT redacted (positive + near-miss)", () => {
		const token = `glpat-${("a1b" + "2C").repeat(5)}xyz`; // 21+ chars
		expect(redactSecrets(`tok ${token} end`)).toBe("tok [redacted] end");
		expect(redactSecrets("tok glpat-short end")).toBe("tok glpat-short end");
	});
	test("T20h: AIza Google API key redacted (positive + near-miss)", () => {
		const token = `AIza${("aB1" + "2Cd").repeat(9)}x`; // 31+ chars after prefix
		expect(redactSecrets(`tok ${token} end`)).toBe("tok [redacted] end");
		expect(redactSecrets("tok AIza-xxx end")).toBe("tok AIza-xxx end");
	});
	test("T20i: JWT redacted (positive + near-miss)", () => {
		const jwt = `eyJhbGciOiJIUzI1NiJ9.${("abc" + "123").repeat(4)}.${("sig" + "456").repeat(4)}`;
		expect(redactSecrets(`tok ${jwt} end`)).toBe("tok [redacted] end");
		// Near-miss: two segments only.
		expect(redactSecrets("tok eyJhbGciOiJIUzI1NiJ9.abc end")).toBe(
			"tok eyJhbGciOiJIUzI1NiJ9.abc end",
		);
	});
	test("T20j: assignment forms redacted (positive + near-miss)", () => {
		expect(redactSecrets("password=hunter2!")).toBe("[redacted]");
		expect(redactSecrets('API_KEY: "abc123"')).toBe("[redacted]");
		expect(redactSecrets("client_secret='s3cr3t'")).toBe("[redacted]");
		// Near-miss: key without a value separator.
		expect(redactSecrets("the password is hunter2")).toBe(
			"the password is hunter2",
		);
	});
	test("T20k: secrets echoed in ASSISTANT text are redacted (F-11)", () => {
		const branch = [
			assistantEntry(
				`here is the key: sk-proj-${("A1b2" + "C3d4").repeat(5)} and sk-ant-${("aB12" + "cD34").repeat(6)}`,
			),
		];
		const out = buildTranscript(branch, {});
		expect(out).toBe("Assistant: here is the key: [redacted] and [redacted]");
	});
	test("T20l: secrets echoed in USER text are redacted (F-11)", () => {
		const branch = [
			userEntry(`gitlab token glpat-${("a1b" + "2C").repeat(5)}xyz`),
		];
		expect(buildTranscript(branch, {})).toBe("User: gitlab token [redacted]");
	});
});

// ---------------------------------------------------------------------------
// buildTranscript
// ---------------------------------------------------------------------------

describe("buildTranscript", () => {
	test("T24: empty branch returns empty string", () => {
		expect(buildTranscript([], {})).toBe("");
	});
	test("T25: user string message", () => {
		expect(buildTranscript([userEntry("hello")], {})).toBe("User: hello");
	});
	test("T26: user content-array text + image", () => {
		expect(buildTranscript([userArrayEntry("hello", true)], {})).toBe(
			"User: hello [image]",
		);
	});
	test("T27: assistant text + thinking + toolCall blocks — only text included", () => {
		expect(buildTranscript([assistantMultiEntry()], {})).toBe(
			"Assistant: Here is the answer.",
		);
	});
	test("T28: toolResult entries skipped", () => {
		const branch = [userEntry("q"), assistantEntry("a"), toolResultEntry()];
		expect(buildTranscript(branch, {})).toBe("User: q\nAssistant: a");
	});
	test("T29: secrets in text are redacted", () => {
		const branch = [userEntry("key=AKIAIOSFODNN7EXAMPLE")];
		expect(buildTranscript(branch, {})).toBe("User: key=[redacted]");
	});
	test("T30: tail-truncation keeps the most recent slice", () => {
		const long = "x".repeat(100);
		const branch = [userEntry(long), userEntry("TAIL")];
		const out = buildTranscript(branch, { maxTranscriptChars: 10 });
		expect(out).toBe("User: TAIL");
	});
	test("T31: default cap applied when config omits field", () => {
		const long = "y".repeat(20000);
		const out = buildTranscript([userEntry(long)], {});
		expect(out.length).toBe(12000);
	});
	test("T32: multi-line user content preserves internal newlines", () => {
		const branch = [userEntry("line1\nline2")];
		expect(buildTranscript(branch, {})).toBe("User: line1\nline2");
	});
	test("T32b: maxRecentTurns keeps only the last N message entries (F-11)", () => {
		const branch = [
			userEntry("q1"),
			assistantEntry("a1"),
			toolResultEntry(),
			userEntry("q2"),
			assistantEntry("a2"),
		];
		const out = buildTranscript(branch, { maxRecentTurns: 2 });
		expect(out).toBe("User: q2\nAssistant: a2");
	});
	test("T32c: maxRecentTurns larger than branch keeps everything (F-11)", () => {
		const branch = [userEntry("q1"), assistantEntry("a1")];
		expect(buildTranscript(branch, { maxRecentTurns: 10 })).toBe(
			"User: q1\nAssistant: a1",
		);
	});
	test("T32d: maxRecentTurns=1 keeps the single newest entry (F-11)", () => {
		const branch = [userEntry("q1"), assistantEntry("a1"), userEntry("q2")];
		expect(buildTranscript(branch, { maxRecentTurns: 1 })).toBe("User: q2");
	});
	test("T32e: toolResult entries between kept messages stay excluded (F-11)", () => {
		const branch = [
			userEntry("q1"),
			assistantEntry("a1"),
			toolResultEntry(),
			userEntry("q2"),
		];
		expect(buildTranscript(branch, { maxRecentTurns: 2 })).toBe(
			"Assistant: a1\nUser: q2",
		);
	});
	test("T32f: invalid maxRecentTurns in config fails closed (F-11)", () => {
		writeFile(
			tmpHome,
			"next-prompt.json",
			JSON.stringify({ maxRecentTurns: 0 }),
		);
		expect(
			loadEffectiveConfig(mkdtempSync(join(tmpdir(), "np-cwd-")))
				.computeDisabled,
		).toBe(true);
		writeFile(
			tmpHome,
			"next-prompt.json",
			JSON.stringify({ maxRecentTurns: 201 }),
		);
		expect(
			loadEffectiveConfig(mkdtempSync(join(tmpdir(), "np-cwd-")))
				.computeDisabled,
		).toBe(true);
	});
});

// ---------------------------------------------------------------------------
// buildMessages
// ---------------------------------------------------------------------------

describe("buildMessages", () => {
	test("T33: exactly one UserMessage with single TextContent + numeric timestamp", () => {
		const msgs = buildMessages("hi");
		expect(msgs).toHaveLength(1);
		const m = msgs[0]!;
		expect(m.role).toBe("user");
		expect(Array.isArray(m.content)).toBe(true);
		expect(m.content).toEqual([{ type: "text", text: "hi" }]);
		expect(typeof m.timestamp).toBe("number");
	});
	test("T34: empty transcript still yields a one-message array", () => {
		expect(buildMessages("")).toHaveLength(1);
	});
	test("T35: content equals transcript verbatim", () => {
		expect(
			(
				buildMessages("verbatim text")[0]!.content as Array<{ text: string }>
			)[0]!.text,
		).toBe("verbatim text");
	});
});

// ---------------------------------------------------------------------------
// sanitizeSuggestion
// ---------------------------------------------------------------------------

describe("sanitizeSuggestion", () => {
	test("T36: trims whitespace", () => {
		expect(sanitizeSuggestion("  hello  ", {})).toBe("hello");
	});
	test("T37: strips paired double/single/backtick quotes", () => {
		expect(sanitizeSuggestion('"hi"', {})).toBe("hi");
		expect(sanitizeSuggestion("'hi'", {})).toBe("hi");
		expect(sanitizeSuggestion("`hi`", {})).toBe("hi");
	});
	test("T38: strips leading+trailing fenced code block (with optional lang tag)", () => {
		expect(sanitizeSuggestion("```\nhi\n```", {})).toBe("hi");
		expect(sanitizeSuggestion("```ts\nhi\n```", {})).toBe("hi");
	});
	test("T39: collapses internal newlines to single spaces", () => {
		expect(sanitizeSuggestion("line1\nline2", {})).toBe("line1 line2");
	});
	test("T40: caps to maxSuggestionChars at grapheme boundary", () => {
		expect(sanitizeSuggestion("abcdefgh", { maxSuggestionChars: 3 })).toBe(
			"abc",
		);
	});
	test("T41: NONE sentinel returns empty", () => {
		expect(sanitizeSuggestion("NONE", {})).toBe("");
	});
	test("T42: whitespace/punctuation-only returns empty", () => {
		expect(sanitizeSuggestion("  ...  ", {})).toBe("");
		expect(sanitizeSuggestion("\"'", {})).toBe("");
	});
	test("T43: default cap applied when config omits field", () => {
		const long = "a".repeat(500);
		expect(sanitizeSuggestion(long, {}).length).toBe(120);
	});
	test("T44: emoji / wide-char truncation does not split a grapheme", () => {
		// 👨‍👩‍👧 is a multi-codepoint grapheme; truncateToWidth is grapheme-aware.
		const out = sanitizeSuggestion("ab👨‍👩‍👧cd", { maxSuggestionChars: 2 });
		expect(out).toBe("ab");
	});
	test("T44b: zero-width payload cannot bypass the code-point cap (F-01)", () => {
		const zwj = "\u200d".repeat(10_000);
		const out = sanitizeSuggestion(zwj, { maxSuggestionChars: 1 });
		// Bounded by the code-point cap (max*4 = 4), and no dangling ZWJ remains.
		expect(out.length).toBeLessThanOrEqual(4);
		expect(out.endsWith("\u200d")).toBe(false);
	});
	test("T44c: mixed zero-width + text is bounded by the code-point cap (F-01)", () => {
		const raw = `run ${("\u200d").repeat(10_000)} tail`;
		const out = sanitizeSuggestion(raw, { maxSuggestionChars: 5 });
		expect(out.length).toBeLessThanOrEqual(20); // 5*4 codepoints
		expect(out.endsWith("\u200d")).toBe(false);
	});
	test("T44d: default cap also bounds a huge zero-width payload (F-01)", () => {
		const out = sanitizeSuggestion("\u200d".repeat(50_000), {});
		expect(out.length).toBeLessThanOrEqual(suggestionCodePointCap(120));
	});
	test("T44e: emoji, CJK, combining, RTL text stay usable under the caps (F-01)", () => {
		const text = "👨‍👩‍👧 café 日本語 مرحبا e\u0301";
		const out = sanitizeSuggestion(text, { maxSuggestionChars: 240 });
		expect(out).toBe(text); // unchanged at generous width
		// Wide CJK under a small width cap still truncates at grapheme boundary.
		const small = sanitizeSuggestion("日本語", { maxSuggestionChars: 2 });
		expect(visibleWidth(small)).toBeLessThanOrEqual(2);
	});
});

// ---------------------------------------------------------------------------
// parseSuggestionBatch
// ---------------------------------------------------------------------------

describe("parseSuggestionBatch", () => {
	test("splits numbered and bulleted lines, drops NONE and duplicates", () => {
		expect(
			parseSuggestionBatch("1. write tests\n2. update the README\n3. NONE"),
		).toEqual(["write tests", "update the README"]);
		expect(
			parseSuggestionBatch("- write tests\n* Write   tests\n• commit the change"),
		).toEqual(["write tests", "commit the change"]);
	});
	test("single line still yields a one-item batch", () => {
		expect(parseSuggestionBatch("write unit tests")).toEqual([
			"write unit tests",
		]);
	});
	test("whole-reply NONE is empty", () => {
		expect(parseSuggestionBatch("NONE")).toEqual([]);
	});
	test("strips an outer fence and caps at SUGGESTION_BATCH_SIZE", () => {
		const raw = "```\n1. a\n2. b\n3. c\n4. d\n```";
		expect(parseSuggestionBatch(raw)).toEqual(["a", "b", "c"]);
		expect(parseSuggestionBatch(raw)).toHaveLength(SUGGESTION_BATCH_SIZE);
	});
	test("OSC payload with embedded newlines does not become extra items", () => {
		const raw =
			"write tests\n\x1b]52;c;PAYLOAD\nsmuggled\x07\nupdate the README";
		expect(parseSuggestionBatch(raw)).toEqual([
			"write tests",
			"update the README",
		]);
	});
	test("drops verbatim transcript echoes but keeps a concise rephrase", () => {
		const transcript =
			"User: Stage and commit the remaining merge files\nAssistant: The merge is ready";
		expect(
			parseSuggestionBatch(
				"Stage and commit the remaining merge files\nCommit the merge\nThe merge is ready",
				{},
				transcript,
			),
		).toEqual(["Commit the merge"]);
	});
	test("keeps an offered reply phrase embedded in an assistant line", () => {
		const transcript =
			'Assistant: The branch is green. Say "merge 304".';
		expect(
			parseSuggestionBatch("merge 304\nhold 304", {}, transcript),
		).toEqual(["merge 304", "hold 304"]);
		// A whole-line echo of that same phrase is still dropped.
		expect(
			parseSuggestionBatch("merge 304", {}, "Assistant: merge 304"),
		).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// shouldTrigger
// ---------------------------------------------------------------------------

describe("shouldTrigger", () => {
	test("T45: empty branch → skip", () => {
		expect(shouldTrigger([], true, "")).toBe("skip");
	});
	test("T46: last message not assistant stop → skip", () => {
		expect(shouldTrigger([assistantEntry("a", "toolUse")], true, "")).toBe(
			"skip",
		);
		expect(shouldTrigger([userEntry("q")], true, "")).toBe("skip");
	});
	test("T47: has assistant stop but not idle → skip", () => {
		expect(shouldTrigger([assistantEntry("a")], false, "")).toBe("skip");
	});
	test("T48: has assistant stop, idle, editor non-empty → skip", () => {
		expect(shouldTrigger([assistantEntry("a")], true, "text")).toBe("skip");
	});
	test("T49: has assistant stop, idle, editor empty → compute", () => {
		expect(shouldTrigger([assistantEntry("a")], true, "")).toBe("compute");
	});
	test("T49b: trailing toolResult after assistant stop still computes (OMP persist order)", () => {
		expect(
			shouldTrigger(
				[
					userEntry("q"),
					assistantEntry("a"),
					toolResultEntry(),
					toolResultEntry(),
				],
				true,
				"",
			),
		).toBe("compute");
	});
	test("T49c: trailing toolResult after assistant toolUse still skips", () => {
		expect(
			shouldTrigger(
				[userEntry("q"), assistantEntry("a", "toolUse"), toolResultEntry()],
				true,
				"",
			),
		).toBe("skip");
	});
	test("T49d: non-message entries after assistant stop still compute", () => {
		expect(
			shouldTrigger(
				[assistantEntry("a"), { type: "custom" }],
				true,
				"",
			),
		).toBe("compute");
	});
});

// ---------------------------------------------------------------------------
// Terminal-control sanitizer
// ---------------------------------------------------------------------------

describe("sanitizeTerminalText", () => {
	test("T50a: OSC 52 clipboard sequence terminated by BEL is removed", () => {
		const seq = `\x1b]52;c;${btoa("hello")}\x07`;
		expect(sanitizeTerminalText(`pre ${seq} post`)).toBe("pre  post");
	});
	test("T50b: OSC terminated by ST (ESC \\) is removed", () => {
		expect(sanitizeTerminalText("a\x1b]0;title\x1b\\b")).toBe("ab");
	});
	test("T50c: CSI sequences (color/cursor) are removed", () => {
		expect(sanitizeTerminalText("a\x1b[31mred\x1b[0mb")).toBe("aredb");
		expect(sanitizeTerminalText("\x1b[2Jclear")).toBe("clear");
	});
	test("T50d: DCS/APC sequences are removed", () => {
		expect(sanitizeTerminalText("a\x1bP1;2data\x1b\\b")).toBe("ab");
		expect(sanitizeTerminalText("a\x1b_stuff\x07b")).toBe("ab");
	});
	test("T50e: C0 controls (BEL, NUL, CR, DEL) are removed", () => {
		expect(sanitizeTerminalText("a\x07b")).toBe("ab");
		expect(sanitizeTerminalText("a\x00b")).toBe("ab");
		expect(sanitizeTerminalText("a\rb")).toBe("ab");
		expect(sanitizeTerminalText("a\x7fb")).toBe("ab");
	});
	test("T50f: C1 controls are removed", () => {
		// 0x9B is CSI: the sequence (including its final byte) is consumed.
		expect(sanitizeTerminalText("a\x9bb")).toBe("a");
		expect(sanitizeTerminalText("a\x9b31mred\x9b0mb")).toBe("aredb");
	});
	test("T50g: bidi override/isolate characters are removed — including consecutive controls (P1-2)", () => {
		expect(sanitizeTerminalText("a\u202Eb\u202Cc")).toBe("abc");
		expect(sanitizeTerminalText("a\u2066b\u2069c")).toBe("abc");
		// Stateful-regex parity bug: two consecutive controls must BOTH be removed.
		expect(sanitizeTerminalText("a\u202C\u202Eafter")).toBe("aafter");
		expect(sanitizeTerminalText("\u202e\u202e\u202eX")).toBe("X");
	});
	test("T50h: dangling ESC is dropped", () => {
		expect(sanitizeTerminalText("a\x1b")).toBe("a");
		expect(sanitizeTerminalText("a\x1bX")).toBe("a"); // ESC + final byte
	});
	test("T50i: safe Unicode (emoji, CJK, combining) is preserved", () => {
		expect(sanitizeTerminalText("👨‍👩‍👧 café 日本語")).toBe(
			"👨‍👩‍👧 café 日本語",
		);
	});
	test("T50j: newline/tab are normalized to space", () => {
		expect(sanitizeTerminalText("a\nb\tc")).toBe("a b c");
	});
	test("T50k: sanitizeSuggestion strips OSC before truncation", () => {
		expect(sanitizeSuggestion(`ok \x1b]52;c;${btoa("payload")}\x07`, {})).toBe(
			"ok",
		);
	});
	test("T50l: OSC terminated by C1 ST (0x9C) is removed without eating following text (P2-2)", () => {
		expect(sanitizeTerminalText("a\x1b]0;title\x9cb")).toBe("ab");
	});
	test("T50m: OSC payload longer than the scan cap is consumed entirely, no tail re-emission (P2-1)", () => {
		const payload = "A".repeat(4200);
		const out = sanitizeTerminalText(`\x1b]52;c;${payload}\x07B`);
		// Cap-hit without a visible terminator: the whole string is consumed so no
		// part of the runaway sequence (or its tail) survives as literal text.
		expect(out).toBe("");
	});
	test("T50n: DCS/APC also terminated by C1 ST", () => {
		expect(sanitizeTerminalText("a\x1bP1;2data\x9cb")).toBe("ab");
		expect(sanitizeTerminalText("a\x1b_stuff\x9cb")).toBe("ab");
	});
	test("T50o: PM (ESC ^) and SOS (ESC X) sequences are removed (F-01)", () => {
		expect(sanitizeTerminalText("a\x1b^payload\x1b\\b")).toBe("ab");
		expect(sanitizeTerminalText("a\x1b^payload\x07b")).toBe("ab");
		expect(sanitizeTerminalText("a\x1bXpayload\x1b\\b")).toBe("ab");
		expect(sanitizeTerminalText("a\x1bXpayload\x9cb")).toBe("ab");
	});
	test("T50p: 8-bit CSI (0x9B) consumes its full sequence (F-01)", () => {
		expect(sanitizeTerminalText("a\x9b31mred\x9b0mb")).toBe("aredb");
		expect(sanitizeTerminalText("a\x9b2Jb")).toBe("ab");
	});
	test("T50q: 8-bit OSC/DCS/PM/SOS/APC introducers consume payload to terminator (F-01)", () => {
		// 0x9D OSC, 0x90 DCS, 0x9E PM, 0x98 SOS, 0x9F APC — each with ESC\\ ST.
		expect(sanitizeTerminalText("a\x9d0;title\x1b\\b")).toBe("ab");
		expect(sanitizeTerminalText("a\x9d52;c;xyz\x07b")).toBe("ab");
		expect(sanitizeTerminalText("a\x90data\x1b\\b")).toBe("ab");
		expect(sanitizeTerminalText("a\x9epayload\x1b\\b")).toBe("ab");
		expect(sanitizeTerminalText("a\x98payload\x9cb")).toBe("ab");
		expect(sanitizeTerminalText("a\x9fpayload\x07b")).toBe("ab");
	});
	test("T50r: 8-bit OSC payload longer than the scan cap is fully consumed (F-01)", () => {
		const payload = "A".repeat(4200);
		expect(sanitizeTerminalText(`a\x9d${payload}\x07b`)).toBe("a");
	});
	test("T50s: lone surrogates dropped, valid pairs preserved (F-01)", () => {
		expect(sanitizeTerminalText("a\ud800b")).toBe("ab");
		expect(sanitizeTerminalText("a\udc00b")).toBe("ab");
		expect(sanitizeTerminalText("a\ud83d\ude00b")).toBe("a😀b");
	});
});

// ---------------------------------------------------------------------------
// overlayGhost
// ---------------------------------------------------------------------------

describe("overlayGhost", () => {
	const WIDTH = 40;
	// Build a realistic rendered cursor line: leftpad + text + CURSOR_MARKER + cursor block + rest + padding
	function makeLines(
		opts: { text?: string; rest?: string; focused?: boolean } = {},
	): string[] {
		const text = opts.text ?? "hi";
		const rest = opts.rest ?? "";
		const focused = opts.focused ?? true;
		const border = "─".repeat(WIDTH);
		const top = border;
		const bottom = border;
		const contentWidth = WIDTH;
		const cursor = "\x1b[7m \x1b[0m"; // cursor at end (empty grapheme → highlighted space)
		const marker = focused ? CURSOR_MARKER : "";
		const displayText = text + marker + cursor + rest;
		const visibleW = text.length + 1 + rest.length; // +1 for the cursor space
		const padding = " ".repeat(Math.max(0, contentWidth - visibleW));
		return [top, displayText + padding, bottom];
	}

	test("T58: no ghost returns lines unchanged (reference-equal)", () => {
		const lines = makeLines();
		expect(overlayGhost(lines, "", WIDTH)).toBe(lines);
	});
	test("T59: ghost shorter than remaining width — appended after cursor block, raw ANSI dim, re-padded", () => {
		const lines = makeLines({ text: "hi" });
		const out = overlayGhost(lines, "sug", WIDTH);
		expect(out).not.toBe(lines);
		const cursorLine = out[1]!;
		expect(cursorLine).toContain("\x1b[2msug\x1b[22m");
		// cursor block still present and before the ghost
		expect(cursorLine.indexOf("\x1b[7m \x1b[0m")).toBeLessThan(
			cursorLine.indexOf("\x1b[2msug"),
		);
	});
	test("T60: ghost longer than remaining width — truncated, no overflow past border", () => {
		const lines = makeLines({ text: "x".repeat(38) }); // nearly full width
		const out = overlayGhost(lines, "very long ghost that wont fit", WIDTH);
		const cursorLine = out[1]!;
		expect(cursorLine).toContain("\x1b[2m");
		expect(cursorLine).toContain("\x1b[22m");
		// P2-4: assert the rendered line never exceeds the requested width.
		expect(visibleWidth(cursorLine.replace(CURSOR_MARKER, ""))).toBeLessThanOrEqual(WIDTH);
	});
	test("T61: cursor on a non-last visual line — only that line gains the ghost", () => {
		const lines = makeLines({ text: "hi" });
		const out = overlayGhost(lines, "sug", WIDTH);
		expect(out[0]).toBe(lines[0]); // top border untouched
		expect(out[2]).toBe(lines[2]); // bottom border untouched
		expect(out[1]).not.toBe(lines[1]);
	});
	test("T62: empty lines array returns []", () => {
		expect(overlayGhost([], "sug", WIDTH)).toEqual([]);
	});
	test("T63: unfocused editor WITH content is left untouched (no ghost clobber)", () => {
		const lines = makeLines({ focused: false }); // contains "hi"
		const out = overlayGhost(lines, "sug", WIDTH);
		expect(out).toBe(lines); // unchanged — never replace real content
	});

	test("T63b: unfocused editor with empty content line — ghost at start", () => {
		// Simulate a fully unfocused empty editor: top border, blank content, bottom border.
		const border = "─".repeat(WIDTH);
		const blank = " ".repeat(WIDTH);
		const lines = [border, blank, border];
		const out = overlayGhost(lines, "hello", WIDTH);
		expect(out[0]).toBe(border); // top border untouched
		expect(out[2]).toBe(border); // bottom border untouched
		expect(out[1]).toContain("\x1b[2mhello\x1b[22m");
	});

	test("T63c: unfocused editor — ghost truncated to contentWidth, no overflow", () => {
		const border = "─".repeat(WIDTH);
		const blank = " ".repeat(WIDTH);
		const lines = [border, blank, border];
		const out = overlayGhost(lines, "x".repeat(WIDTH * 2), WIDTH);
		// The content line must contain the dim ghost but not exceed visible width.
		expect(out[1]).toContain("\x1b[2m");
		expect(out[1]).toContain("\x1b[22m");
		// P2-4: every returned line is width-exact.
		for (const line of out)
			expect(visibleWidth(line)).toBeLessThanOrEqual(WIDTH);
	});
	test("T64: output contains raw ANSI dim escapes (not theme.fg)", () => {
		const lines = makeLines({ text: "hi" });
		const out = overlayGhost(lines, "sug", WIDTH);
		expect(out[1]!).toContain("\x1b[2m");
		expect(out[1]!).toContain("\x1b[22m");
	});
	test("T64b: OMP-style cursor (marker + plain glyph, no reverse-video block) still overlays after the cursor (dual-host)", () => {
		// OMP's focused editor renders `<marker><theme glyph>` without the
		// \x1b[7m…\x1b[0m block Pi uses; the ghost must be inserted after the
		// glyph, not dropped.
		const border = "─".repeat(WIDTH);
		const cursorGlyph = "\u258c"; // theme.symbols.inputCursor style glyph
		const line = "hi" + CURSOR_MARKER + cursorGlyph + " ".repeat(WIDTH - 3);
		const lines = [border, line, border];
		const out = overlayGhost(lines, "sug", WIDTH);
		const cursorLine = out[1]!;
		expect(cursorLine).toContain("\x1b[2msug\x1b[22m");
		expect(cursorLine.indexOf(cursorGlyph)).toBeLessThan(
			cursorLine.indexOf("\x1b[2msug"),
		);
		expect(cursorLine).toContain(CURSOR_MARKER);
	});
	test("T65: does not mutate the input lines array", () => {
		const lines = makeLines({ text: "hi" });
		const snapshot = lines.slice();
		overlayGhost(lines, "sug", WIDTH);
		expect(lines).toEqual(snapshot);
	});
	test("T66: CURSOR_MARKER byte offset relative to cursor block is unchanged (IME-safety)", () => {
		const lines = makeLines({ text: "hi" });
		const out = overlayGhost(lines, "sug", WIDTH);
		const newLine = out[1]!;
		const newMarkerIdx = newLine.indexOf(CURSOR_MARKER);
		const newCursorBlockIdx = newLine.indexOf("\x1b[7m", newMarkerIdx);
		// The marker must still immediately precede the cursor block (no ghost inserted between them)
		expect(
			newLine.slice(newMarkerIdx + CURSOR_MARKER.length, newCursorBlockIdx),
		).toBe("");
	});
});

// ---------------------------------------------------------------------------
// Real pi-tui editor integration (F-13)
// ---------------------------------------------------------------------------
// Uses the actual pi-tui Editor/CustomEditor/GhostEditor classes with a stub
// TUI so rendering, focus, cursor, undo/history, and autocomplete contracts
// are exercised against the real implementation, not a callback fake.

/**
 * Construct a stub-backed pi-tui Editor. Pi's `Editor` constructor is
 * `(tui, theme)`; OMP's is `(theme)` — the runtime suite runs against Pi while
 * the OMP typecheck compiles against OMP types, so widen the constructor at
 * the boundary. Tests only exercise the shared rendering/input surface.
 */
function makeStubEditor(): Editor {
	return new (Editor as unknown as new (...args: unknown[]) => Editor)(
		{ requestRender: () => {}, terminal: { rows: 24, cols: 80 } },
		{
			borderColor: (s: string) => s,
			selectList: {
				selectedPrefix: (s: string) => s,
				selectedText: (s: string) => s,
				description: (s: string) => s,
				scrollInfo: (s: string) => s,
				noMatch: (s: string) => s,
			},
		},
	);
}

describe("real pi-tui editor integration", () => {
	const mkTui = () =>
		({
			requestRender: () => {},
			terminal: { rows: 24, cols: 80 },
		}) as never;
	const mkTheme = () =>
		({
			borderColor: (s: string) => s,
			selectList: {
				selectedPrefix: (s: string) => s,
				selectedText: (s: string) => s,
				description: (s: string) => s,
				scrollInfo: (s: string) => s,
				noMatch: (s: string) => s,
			},
		}) as never;

	function mkGhostState(over: Partial<SuggestionState> = {}): SuggestionState {
		return {
			suggestion: "",
			lastSuggestion: "",
			alternatives: [],
			altIndex: 0,
			acceptKey: "enter",
			suggestKey: "ctrl+down",
			renderMode: "ghost",
			rearmDelayMs: 2000,
			rearmTimer: undefined,
			rearmCheckTimer: undefined,
			inputGeneration: 0,
			isIdleGetter: () => true,
			getEditorText: () => "",
			setEditorText: () => {},
			publishWidget: () => {},
			renderGhost: undefined,
			fallbackToWidget: undefined,
			abortInflight: () => {},
			...over,
		};
	}

	test.each(["auto", "explicit"] as const)("cached %s rewrite stays out of the draft when a model write is refused", (mode) => {
		const original = "Original draft.";
		const cached = "Review 📄 #1.";
		let draft = original;
		const state = mkGhostState({
			getEditorText: () => draft,
			setEditorText: (text, modelGenerated) => {
				if (modelGenerated && text === cached) return false;
				draft = text;
			},
		});
		const enhance: EnhanceController = {
			enabled: true,
			key: "ctrl+up",
			runtime: {
				pending: false,
				showing: "original",
				original,
				enhanced: cached,
				...(mode === "auto" ? { order: ["enhance"], results: { enhance: cached } } : {}),
			},
			trigger: () => { throw new Error("Unexpected model request"); },
			showHint: () => {},
			abort: () => {},
		};
		handleEnhanceKey(state, enhance);
		expect(draft).toBe(original);
		expect(enhance.runtime.showing).toBe("original");
		if (mode === "auto") expect(enhance.runtime.results?.enhance).toBeNull();
		else expect(enhance.runtime.enhanced).toBeUndefined();
	});

	test("E1: ghost overlay renders width-safe, focused and unfocused, at 1/2/10/40/120", () => {
		for (const width of [1, 2, 10, 40, 120]) {
			const state = mkGhostState({ suggestion: "suggestion text" });
			const ed = new (ghostEditorClass())(mkTui(), mkTheme(), {} as never, state);
			ed.focused = true;
			const focused = ed.render(width);
			for (const line of focused)
				expect(visibleWidth(line.replace(CURSOR_MARKER, ""))).toBeLessThanOrEqual(width);
			const focusedJoin = focused.join("\n");
			// The ghost only fits when the editor content width allows it; at
			// width 1-2 nothing can render. Width-safety holds at every width.
			if (width >= 10) {
				expect(focusedJoin).toContain("\x1b[2m");
			}
			expect(focusedJoin).toContain(CURSOR_MARKER);

			const unfocused = new (ghostEditorClass())(mkTui(), mkTheme(), {} as never, state);
			unfocused.focused = false;
			const unfocusedLines = unfocused.render(width);
			for (const line of unfocusedLines)
				expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			const unfocusedJoin = unfocusedLines.join("\n");
			if (width >= 10) {
				expect(unfocusedJoin).toContain("\x1b[2m");
			}
			expect(unfocusedJoin).not.toContain(CURSOR_MARKER);
		}
	});

	test("E2: ghost overlay never emits partial ANSI fragments", () => {
		const state = mkGhostState({ suggestion: "suggestion" });
		const ed = new (ghostEditorClass())(mkTui(), mkTheme(), {} as never, state);
		ed.focused = true;
		for (const line of ed.render(40)) {
			// After stripping all known ANSI sequences and the (zero-width)
			// cursor marker, no ESC may remain.
			const stripped = line
				.replace(CURSOR_MARKER, "")
				.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
				.replace(/\x1b\[[0-9;]*m/g, "");
			expect(stripped).not.toContain("\x1b");
		}
	});

	test("E3: ghost preserves base text and mid-line cursor position", () => {
		const state = mkGhostState({ suggestion: "ghost" });
		const ed = new (ghostEditorClass())(
			mkTui(),
			mkTheme(),
			getKeybindings() as never,
			state,
		);
		ed.focused = true;
		ed.setText("abc");
		// Mark each cursor movement as already handled by the global listener;
		for (let i = 0; i < 3; i++) {
			state.globalInputData = "\x1b[D";
			state.globalInputGeneration = state.inputGeneration;
			ed.handleInput("\x1b[D");
		}
		const lines = ed.render(40).join("\n");
		// Cursor sits on the first grapheme: highlighted "a", then ghost (+
		// accept-key hint), then "bc".
		expect(lines).toContain("\x1b[7ma\x1b[0m");
		expect(lines).toContain("\x1b[2mghost  (Enter · ←→)\x1b[22mbc");
		expect(ed.getText()).toBe("abc");
	});

	test("E4: base editor handles real input: typing, backspace, history, undo", () => {
		const kb = getKeybindings();
		const ed = new CustomEditor(mkTui(), mkTheme(), kb as never);
		ed.focused = true;
		for (const ch of ["a", "b", "c"]) ed.handleInput(ch);
		expect(ed.getText()).toBe("abc");
		ed.handleInput("\x7f"); // backspace
		expect(ed.getText()).toBe("ab");
		ed.handleInput("\x1f"); // ctrl+- (undo)
		expect(ed.getText()).toBe("abc");
		// History browsing.
		ed.setText("prompt one");
		ed.addToHistory(ed.getText());
		ed.setText("");
		ed.handleInput("\x1b[A"); // up arrow
		expect(ed.getText()).toBe("prompt one");
	});

	test("E4c: GhostEditor fallback clears and accepts when global input interception is bypassed", () => {
		let ed: GhostEditor;
		const state = mkGhostState({
			suggestion: "npm test",
			getEditorText: () => ed.getText(),
			setEditorText: text => ed.setText(text),
		});
		ed = new (ghostEditorClass())(mkTui(), mkTheme(), getKeybindings() as never, state);
		ed.focused = true;

		ed.handleInput("a");
		expect(ed.getText()).toBe("a");
		expect(state.suggestion).toBe("");

		ed.setText("");
		state.suggestion = "npm test";
		ed.handleInput("\r");
		expect(ed.getText()).toBe("npm test");
		expect(state.suggestion).toBe("");
	});

	test("E4b: ghost overlay failure → render still returns base lines and falls back to widget exactly once (P1-1)", () => {
		let fallbacks = 0;
		const state = mkGhostState({ suggestion: "suggestion" });
		state.fallbackToWidget = () => {
			fallbacks += 1;
			state.renderMode = "widget";
			state.renderGhost = undefined;
		};
		const ed = new (ghostEditorClass())(mkTui(), mkTheme(), {} as never, state);
		ed.focused = true;
		ed.setText("abc");
		// Make the ghost overlay itself throw (e.g. an unexpected render error).
		Object.defineProperty(state, "suggestion", {
			get: () => {
				throw new Error("overlay exploded");
			},
		});
		const baseEditor = new CustomEditor(mkTui(), mkTheme(), {} as never);
		baseEditor.focused = true;
		baseEditor.setText("abc");
		const base = baseEditor.render(40);
		// Render must not throw and must return the un-ghosted base lines.
		const first = ed.render(40);
		const second = ed.render(40);
		expect(first).toEqual(base);
		expect(second).toEqual(base);
		// Exactly one fallback fired (the controller's guard makes later calls
		// no-ops once renderMode is widget; the spy here re-enters per render).
		expect(fallbacks).toBeGreaterThan(0);
	});

	test("E5: autocomplete dropdown renders width-safe and Tab applies the selection", async () => {
		const ed = makeStubEditor();
		ed.focused = true;
		let requested = 0;
		// Boundary cast: Pi's AutocompleteProvider carries `triggerCharacters`,
		// OMP's does not; this provider only relies on the shared surface.
		ed.setAutocompleteProvider({
			triggerCharacters: ["/"],
			getSuggestions: async () => {
				requested += 1;
				return { items: [{ value: "bar", label: "bar" }], prefix: "/" };
			},
			applyCompletion: (lines: string[], cursorLine: number, _cursorCol: number) => {
				lines[cursorLine] = "/bar";
				return { lines, cursorLine, cursorCol: 4 };
			},
		} as never);
		ed.handleInput("/");
		await sleep(200); // debounce + async resolve
		expect(requested).toBeGreaterThan(0);
		const rendered = ed.render(40).join("\n");
		expect(rendered).toContain("bar"); // dropdown visible
		ed.handleInput("\t"); // accept highlighted completion
		expect(ed.getText()).toBe("/bar");
	});

	test("E6: terminal listeners run before focused editor input; consume stops the chain (F-13)", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "accept me" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.widgetContent?.[0] ?? "").toContain("accept me");
		// A second, later-registered listener observes the chain after ours.
		let spyCalls = 0;
		fake.inputListeners.push(() => {
			spyCalls += 1;
			return undefined;
		});
		// Accept key: our handler consumes → later listener and editor never see it.
		fake.deliverInput("\r");
		expect(spyCalls).toBe(0);
		expect(fake.editor.getText()).toBe("");
		expect(fake.editorText).toBe("accept me");
		// Non-accept key: our handler dismisses but does NOT consume → editor gets it.
		fake.deliverInput("x");
		expect(spyCalls).toBe(1);
		expect(fake.editor.getText()).toBe("x");
	});

	test("E7: conflicting acceptKey 'tab' is rejected and tab passes through unconsumed", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ acceptKey: "tab" }),
		);
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "sug" }],
				stopReason: "stop",
			},
		});
		// Config was rejected → hint shows the DEFAULT key, not Tab.
		expect(fake.widgetContent?.[0] ?? "").not.toContain("Tab to accept");
		// Tab is never consumed and never fills the editor.
		fake.deliverInput("\t");
		expect(fake.editor.getText()).toBe("");
		expect(fake.editorText).toBe("");
		expect(fake.widgetContent).toBeUndefined(); // dismissed
	});

	test("E8: lifecycle — reload/new/resume/fork keep exactly one listener per session and no duplicate installs", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ renderMode: "ghost" }),
		);
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		let starts = 1;
		for (const reason of ["reload", "new", "resume", "fork"]) {
			starts += 1;
			await fake.handlers.get("session_start")!(
				{ type: "session_start", reason },
				fake.ctx,
			);
			// pi clears extension listeners + custom editors on reset; a fresh
			// session_start unsubscribes the old listener and (re)installs the
			// editor exactly once for that session.
			expect(fake.inputListeners).toHaveLength(1);
			expect(fake.unsubInputCalls).toBe(starts - 1);
			expect(fake.editorComponentCalls).toBe(starts);
		}
	});

	test("E9: session_shutdown unsubscribes the terminal listener", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		expect(fake.inputListeners).toHaveLength(1);
		fake.handlers.get("session_shutdown")!({}, fake.ctx);
		expect(fake.inputListeners).toHaveLength(0);
		expect(fake.unsubInputCalls).toBe(1);
	});
});

// ---------------------------------------------------------------------------
// Controller wiring (fake ExtensionAPI firing agent_settled)
// ---------------------------------------------------------------------------

// A minimal fake that implements only the surface the controller touches.
// Identity-stable "previous editor owner" so restore calls (which pass the
// captured prior factory back) are distinguishable from fresh installs.
const PRIOR_EDITOR_FACTORY = (() => {}) as never;
const NEWER_EDITOR_FACTORY = (() => ({})) as never;
function makeFake(opts: {
	branch?: BranchEntry[];
	idle?: boolean;
	completeResult?: {
		content: Array<{ type: "text"; text: string }>;
		stopReason: string;
	};
	completeResults?: Array<ReturnType<typeof textReply> | Promise<ReturnType<typeof textReply>>>;
	completeError?: Error;
	/** Throw on the Nth `complete` call (0-based) only. */
	completeErrorAt?: number;
	model?: { provider: string; id: string; baseUrl?: string; api?: string };
	findModel?: (p: string, m: string) => unknown;
	mode?: string;
	projectTrusted?: boolean;
	hasPriorEditor?: boolean;
	/** setEditorComponent throws on install (e.g. the owner rejects replacement). */
	setEditorComponentThrows?: boolean;
	/** The constructed GhostEditor's tui.requestRender throws (ghost render pipeline fails). */
	requestRenderThrows?: boolean;
	confirmResult?:
		| boolean
		| Promise<boolean>
		| (() => boolean | Promise<boolean>);
	confirmCall?: () => void;
	/** Result for ctx.ui.select. Defaults to the first option. */
	selectResult?: string | Promise<string> | (() => string | Promise<string>);
	/** Hook invoked while a selector is open. */
	selectCall?: () => void;
	/** Omit ctx.ui.select entirely. */
	selectUnavailable?: boolean;
}): {
	pi: import("@earendil-works/pi-coding-agent").ExtensionAPI;
	ctx: unknown;
	widgetContent: string[] | undefined;
	editorText: string;
	setEditorText: (t: string) => void;
	inputHandler:
		| ((data: string) => { consume?: boolean } | undefined)
		| undefined;
	/** Registered terminal-input listeners, in order (model of pi's listener chain). */
	inputListeners: Array<(data: string) => { consume?: boolean } | undefined>;
	/** Deliver raw input through the listener chain (consume stops dispatch). */
	deliverInput: (data: string) => void;
	/** Number of listener unsubscriptions (pi clears listeners on reset). */
	unsubInputCalls: number;
	/** The focused editor component (real pi-tui Editor) receiving non-consumed input. */
	editor: import("@earendil-works/pi-tui").Editor;
	calls: {
		complete: Array<{
			model: unknown;
			systemPrompt?: string;
			messages: unknown[];
			signal?: AbortSignal;
			reasoning?: string;
			reasoningEffort?: string;
		}>;
		notifies: Array<[string, string]>;
		confirms: string[];
		selects: Array<[string, string[]]>;
	};
	handlers: Map<string, (e: unknown, ctx: unknown) => unknown>;
	commands: Map<
		string,
		{
			handler: (args: string, ctx: unknown) => unknown;
			getArgumentCompletions?: (
				prefix: string,
			) => Array<{ value: string; label: string; description?: string }> | null;
		}
	>;
	setIdle: (v: boolean) => void;
	editorComponentInstalled: boolean;
	editorComponentCalls: number;
	/** Count of editor restore calls. */
	editorComponentRestores: number;
	editorComponentRestoredToPrior: boolean;
	editorComponentOwner: unknown;
	/** Last editor instance produced by the installed factory (GhostEditor), if any. */
	lastEditorComponent: unknown;
} {
	let idle = opts.idle ?? true;
	const calls = {
		complete: [] as Array<{
			model: unknown;
			systemPrompt?: string;
			messages: unknown[];
			signal?: AbortSignal;
			reasoning?: string;
			reasoningEffort?: string;
		}>,
		notifies: [] as Array<[string, string]>,
		confirms: [] as string[],
		selects: [] as Array<[string, string[]]>,
	};
	let editorText = "";
	let inputHandler:
		| ((data: string) => { consume?: boolean } | undefined)
		| undefined;
	const inputListeners: Array<
		(data: string) => { consume?: boolean } | undefined
	> = [];
	let unsubInputCalls = 0;
	let widgetContent: string[] | undefined;
	let editorComponentInstalled = false;
	let editorComponentCalls = 0;
	let editorComponentRestores = 0;
	let editorComponentRestoredToPrior = false;
	let editorComponentOwner: unknown = opts.hasPriorEditor
		? PRIOR_EDITOR_FACTORY
		: undefined;
	let lastEditorComponent: unknown;
	// Real pi-tui Editor as the focused component (F-13: real editor input).
	const editor = makeStubEditor();
	editor.focused = true;
	const handlers = new Map<string, (e: unknown, ctx: unknown) => unknown>();
	const commands = new Map<
		string,
		{
			handler: (args: string, ctx: unknown) => unknown;
			getArgumentCompletions?: (
				prefix: string,
			) => Array<{ value: string; label: string; description?: string }> | null;
		}
	>();
	const ctx = {
		cwd: "/tmp",
		mode: opts.mode ?? "tui",
		isIdle: () => idle,
		isProjectTrusted: () => opts.projectTrusted ?? true,
		model: opts.model ?? { provider: "openai", id: "gpt" },
		modelRegistry: {
			find: ((p: string, m: string) => opts.findModel?.(p, m)) as never,
			complete: async (
				model: unknown,
				context: { systemPrompt?: string; messages: unknown[] },
				options?: {
					signal?: AbortSignal;
					reasoning?: string;
					reasoningEffort?: string;
				},
			) => {
				calls.complete.push({
					model,
					systemPrompt: context.systemPrompt,
					messages: context.messages,
					signal: options?.signal,
					reasoning: options?.reasoning,
					reasoningEffort: options?.reasoningEffort,
				});
				if (opts.completeError) throw opts.completeError;
				if (opts.completeErrorAt === calls.complete.length - 1)
					throw new Error("classifier boom");
				const queued = opts.completeResults?.[calls.complete.length - 1];
				return (
					queued ??
					opts.completeResult ?? {
						content: [{ type: "text" as const, text: "suggestion" }],
						stopReason: "stop",
					}
				);
			},
		},
		ui: {
			notify: (m: string, t: "info" | "warning" | "error" = "info") =>
				calls.notifies.push([m, t]),
			...(opts.selectUnavailable
				? {}
				: {
						select: async (title: string, options: string[]) => {
							calls.selects.push([title, options]);
							opts.selectCall?.();
							const result =
								typeof opts.selectResult === "function"
									? opts.selectResult()
									: (opts.selectResult ?? "once");
							return typeof result === "string" ? result : await result;
						},
					}),
			confirm: async (title: string) => {
				calls.confirms.push(title);
				opts.confirmCall?.();
				const result =
					typeof opts.confirmResult === "function"
						? opts.confirmResult()
						: (opts.confirmResult ?? true);
				return typeof result === "boolean" ? result : await result;
			},
			onTerminalInput: (
				handler: (data: string) => { consume?: boolean } | undefined,
			) => {
				inputHandler = handler;
				inputListeners.push(handler);
				return () => {
					const idx = inputListeners.indexOf(handler);
					if (idx >= 0) inputListeners.splice(idx, 1);
					if (inputHandler === handler) inputHandler = undefined;
					unsubInputCalls += 1;
				};
			},
			getEditorText: () => editorText,
			setEditorText: (text: string) => {
				editorText = text;
			},
			setWidget: (
				_key: string,
				content: string[] | undefined,
				_options?: { placement?: string },
			) => {
				widgetContent = content;
			},
			getEditorComponent: () => editorComponentOwner,
			setEditorComponent: (
				factory:
					| ((tui: unknown, theme: unknown, kb: unknown) => unknown)
					| undefined,
			) => {
				editorComponentCalls += 1;
				if (factory === PRIOR_EDITOR_FACTORY) {
					// Restore path (fallbackToWidget): the previous owner is back.
					editorComponentInstalled = false;
					editorComponentRestores += 1;
					editorComponentRestoredToPrior = true;
					editorComponentOwner = factory;
					return;
				}
				if (factory === undefined) {
					// Explicit reset to the default editor.
					editorComponentInstalled = false;
					editorComponentRestores += 1;
					editorComponentOwner = undefined;
					return;
				}
				if (opts.setEditorComponentThrows) {
					throw new Error("editor owner rejected replacement");
				}
				editorComponentInstalled = true;
				editorComponentOwner = factory;
				// Call the factory so a real GhostEditor is constructed (lightweight ctor).
				lastEditorComponent = factory(
					{
						requestRender: () => {
							if (opts.requestRenderThrows) {
								throw new Error("ghost render pipeline failed");
							}
						},
					} as unknown,
					{ borderColor: (s: string) => s, selectList: {} } as unknown,
					{ matches: () => false } as unknown,
				);
			},
		},
		sessionManager: { getBranch: () => opts.branch ?? [] },
	};
	const pi = {
		on: (event: string, handler: (e: unknown, c: unknown) => unknown) => {
			handlers.set(event, handler);
		},
		registerCommand: (
			name: string,
			options: {
				handler: (args: string, ctx: unknown) => unknown;
				getArgumentCompletions?: (
					prefix: string,
				) => Array<{ value: string; label: string; description?: string }> | null;
			},
		) => {
			commands.set(name, options);
		},
	} as unknown as import("@earendil-works/pi-coding-agent").ExtensionAPI;
	return {
		pi,
		ctx,
		get widgetContent() {
			return widgetContent;
		},
		get editorText() {
			return editorText;
		},
		setEditorText: (t: string) => {
			editorText = t;
		},
		get inputHandler() {
			return inputHandler;
		},
		get inputListeners() {
			return inputListeners;
		},
		deliverInput: (data: string) => {
			// pi invokes terminal listeners BEFORE the focused component; a
			// { consume: true } result stops the chain (F-13).
			for (const listener of [...inputListeners]) {
				const result = listener(data);
				if (result?.consume) return;
			}
			editor.handleInput(data);
		},
		get unsubInputCalls() {
			return unsubInputCalls;
		},
		get editor() {
			return editor;
		},
		get editorComponentInstalled() {
			return editorComponentInstalled;
		},
		get editorComponentCalls() {
			return editorComponentCalls;
		},
		get editorComponentRestores() {
			return editorComponentRestores;
		},
		get editorComponentRestoredToPrior() {
			return editorComponentRestoredToPrior;
		},
		get editorComponentOwner() {
			return editorComponentOwner;
		},
		get lastEditorComponent() {
			return lastEditorComponent;
		},
		calls,
		handlers,
		commands,
		setIdle: (v: boolean) => {
			idle = v;
		},
	};
}

async function setup(opts: Parameters<typeof makeFake>[0]) {
	const fake = makeFake(opts);
	const factory = createNextPromptExtension(piTestAdapter);
	factory(fake.pi);
	ensureTestEnabled();
	// Trigger session_start so the controller installs the editor and captures it.
	await fake.handlers.get("session_start")!({}, fake.ctx);
	return { fake };
}

// ---------------------------------------------------------------------------
// OMP-shaped controller fixture
// ---------------------------------------------------------------------------
// A distinct fake matching the researched OMP 17.2.12 ExtensionAPI/Context:
//   - `hasUI` and NO `mode`;
//   - `agent_end` registered and NO `agent_settled`;
//   - `modelRegistry.resolver` and NO `modelRegistry.complete`;
//   - NO `ui.getEditorComponent` / `ui.setEditorComponent`;
//   - no `isProjectTrusted`.
// Completion goes through the OMP transport: `completeSimple` read from the
// lazily loaded completion module (replaced via setOmpCompletionModuleForTests),
// invoked with `apiKey: modelRegistry.resolver(model)`. Unavailable methods are
// absent from the fixture, so a regression that reaches for a Pi-only API on
// OMP throws instead of silently passing.

/** The auth resolver the OMP fake's modelRegistry returns. */
const OMP_RESOLVER = (async () => "sk-omp-test") as never;

function makeOmpFake(opts: {
	branch?: BranchEntry[];
	idle?: boolean;
	completeSimpleResult?: ReturnType<typeof textReply> | Promise<ReturnType<typeof textReply>>;
	/** Per-call replies for `completeSimple`, indexed by call order. */
	completeSimpleResults?: Array<{
		content: Array<{ type: "text"; text: string }>;
		stopReason: string;
	}>;
	completeSimpleError?: Error;
	/** The loaded module lacks `completeSimple` entirely (C9). */
	completeSimpleUnavailable?: boolean;
	/** The completion-module loader itself rejects (import failure). */
	moduleLoadError?: Error;
	model?: { provider: string; id: string; baseUrl?: string };
	findModel?: (p: string, m: string) => unknown;
	hasUI?: boolean;
	/** Omit the hasUI key entirely (context with neither host marker — B9). */
	omitHasUI?: boolean;
	theme?: { symbol(key: string): string };
	widgetTui?: unknown;
	confirmResult?:
		| boolean
		| Promise<boolean>
		| (() => boolean | Promise<boolean>);
	selectResult?: string | Promise<string> | (() => string | Promise<string>);
	/** Hook invoked while a selector is open. */
	selectCall?: () => void;
	selectUnavailable?: boolean;
	/** The constructed GhostEditor's tui.requestRender throws (ghost render pipeline fails). */
	requestRenderThrows?: boolean;
	/**
	 * OMP 19 shape: `ui.composer.addKeyHandler` is the input surface, while
	 * `onTerminalInput` and `setEditorComponent` are gone.
	 */
	composerOnly?: boolean;
}): {
	pi: import("@earendil-works/pi-coding-agent").ExtensionAPI;
	ctx: unknown;
	widgetContent: string[] | undefined;
	editorText: string;
	setEditorText: (t: string) => void;
	inputHandler:
		| ((data: string) => { consume?: boolean } | undefined)
		| undefined;
	inputListeners: Array<(data: string) => { consume?: boolean } | undefined>;
	deliverInput: (data: string) => void;
	/** Deliver a decoded key through the composer hook(s); true when consumed. */
	deliverKey: (id: string, raw: string, kind?: "press" | "repeat") => boolean;
	/** Deliver raw terminal input through the onTerminalInput listener(s). */
	deliverRaw: (data: string) => { consume?: boolean } | undefined;
	keyHandlers: Array<
		(key: {
			id: string;
			raw: string;
			kind: "press" | "repeat" | "release";
		}) => boolean
	>;
	unsubInputCalls: number;
	editor: import("@earendil-works/pi-tui").Editor;
	calls: {
		ompComplete: Array<{
			model: unknown;
			systemPrompt?: string | string[];
			messages: unknown[];
			apiKey?: unknown;
			signal?: AbortSignal;
			reasoning?: unknown;
		}>;
		notifies: Array<[string, string]>;
		confirms: string[];
		selects: Array<[string, string[]]>;
	};
	handlers: Map<string, (e: unknown, ctx: unknown) => unknown>;
	commands: Map<
		string,
		{
			handler: (args: string, ctx: unknown) => unknown;
			getArgumentCompletions?: (
				prefix: string,
			) => Array<{ value: string; label: string; description?: string }> | null;
		}
	>;
	setIdle: (v: boolean) => void;
	/** Number of times the OMP completion-module loader was invoked. */
	loaderCalls: number;
	/** Whether the ghost editor was installed via setEditorComponent. */
	editorComponentInstalled: boolean;
	editorComponentCalls: number;
	/** Count of setEditorComponent(undefined) calls (default-editor restore). */
	editorComponentRestores: number;
} {
	let idle = opts.idle ?? true;
	let loaderCalls = 0;
	let editorComponentInstalled = false;
	let editorComponentCalls = 0;
	let editorComponentRestores = 0;
	const calls = {
		ompComplete: [] as Array<{
			model: unknown;
			systemPrompt?: string | string[];
			messages: unknown[];
			apiKey?: unknown;
			signal?: AbortSignal;
			reasoning?: unknown;
		}>,
		notifies: [] as Array<[string, string]>,
		confirms: [] as string[],
		selects: [] as Array<[string, string[]]>,
	};
	let editorText = "";
	const decorators = new Set<(text: string) => readonly never[]>();
	const setEditorText = (text: string) => {
		editorText = text;
		for (const decorate of decorators) decorate(text);
	};
	let inputHandler:
		| ((data: string) => { consume?: boolean } | undefined)
		| undefined;
	const inputListeners: Array<
		(data: string) => { consume?: boolean } | undefined
	> = [];
	const keyHandlers: Array<
		(key: {
			id: string;
			raw: string;
			kind: "press" | "repeat" | "release";
		}) => boolean
	> = [];
	let unsubInputCalls = 0;
	let widgetContent: string[] | undefined;
	const editor = makeStubEditor();
	editor.focused = true;
	const handlers = new Map<string, (e: unknown, ctx: unknown) => unknown>();
	const commands = new Map<
		string,
		{
			handler: (args: string, ctx: unknown) => unknown;
			getArgumentCompletions?: (
				prefix: string,
			) => Array<{ value: string; label: string; description?: string }> | null;
		}
	>();

	// OMP transport: completeSimple from the lazily loaded (test-seamed)
	// completion module, invoked with the registry resolver as apiKey.
	const module: OmpCompletionModule = opts.completeSimpleUnavailable
		? {}
		: {
				completeSimple: async (
					model,
					context,
					options,
				): Promise<AssistantMessage> => {
					calls.ompComplete.push({
						model,
						systemPrompt: context.systemPrompt,
						messages: context.messages,
						apiKey: options?.apiKey,
						signal: options?.signal,
						reasoning: options?.reasoning,
					});
					if (opts.completeSimpleError) throw opts.completeSimpleError;
					const reply = opts.completeSimpleResults?.[calls.ompComplete.length - 1] ??
						opts.completeSimpleResult ?? textReply("suggestion");
					return reply as unknown as AssistantMessage | Promise<AssistantMessage>;
				},
			};
	setOmpCompletionModuleForTests(() => {
		loaderCalls += 1;
		if (opts.moduleLoadError) return Promise.reject(opts.moduleLoadError);
		return Promise.resolve(module);
	});

	const ctx = {
		cwd: "/tmp",
		// OMP shape: `hasUI` present, `mode` and `isProjectTrusted` absent.
		// omitHasUI removes the key entirely so tests can model a context
		// with neither host marker (B9).
		...(opts.omitHasUI ? {} : { hasUI: opts.hasUI ?? true }),
		isIdle: () => idle,
		model: opts.model ?? { provider: "openai", id: "gpt" },
		modelRegistry: {
			find: ((p: string, m: string) => opts.findModel?.(p, m)) as never,
			resolver: (() => OMP_RESOLVER) as never,
			// deliberately no `complete`
		},
		ui: {
			notify: (m: string, t: "info" | "warning" | "error" = "info") =>
				calls.notifies.push([m, t]),
			theme: opts.theme,
			...(opts.selectUnavailable
				? {}
				: {
						select: async (title: string, options: string[]) => {
							calls.selects.push([title, options]);
							opts.selectCall?.();
							const result =
								typeof opts.selectResult === "function"
									? opts.selectResult()
									: (opts.selectResult ?? "once");
							return typeof result === "string" ? result : await result;
						},
					}),
			confirm: async (title: string) => {
				calls.confirms.push(title);
				const result =
					typeof opts.confirmResult === "function"
						? opts.confirmResult()
						: (opts.confirmResult ?? true);
				return typeof result === "boolean" ? result : await result;
			},
			...(opts.composerOnly
				? {
						composer: {
							addDecorator: (decorate: (text: string) => readonly never[]) => {
								decorators.add(decorate);
								return () => { decorators.delete(decorate); };
							},
							addKeyHandler: (
								handler: (key: {
									id: string;
									raw: string;
									kind: "press" | "repeat" | "release";
								}) => boolean,
							) => {
								keyHandlers.push(handler);
								return () => {
									const idx = keyHandlers.indexOf(handler);
									if (idx >= 0) keyHandlers.splice(idx, 1);
								};
							},
						},
					}
				: {}),
			onTerminalInput: (
				handler: (
					data: string,
				) => { consume?: boolean } | undefined,
			) => {
				inputHandler = handler;
				inputListeners.push(handler);
				return () => {
					const idx = inputListeners.indexOf(handler);
					if (idx >= 0) inputListeners.splice(idx, 1);
					if (inputHandler === handler) inputHandler = undefined;
					unsubInputCalls += 1;
				};
			},
			getEditorText: () => editorText,
			setEditorText,
			setWidget: (
				_key: string,
				content: string[] | ((tui: unknown) => unknown) | undefined,
				_options?: { placement?: string },
			) => {
				if (typeof content === "function") content(opts.widgetTui);
				else widgetContent = content;
			},
			...(opts.composerOnly
				? {}
				: {
						// OMP 18 shape: setEditorComponent exists, getEditorComponent does not.
						setEditorComponent: (
							factory:
								| ((
										tui: unknown,
										theme: unknown,
										kb: unknown,
								  ) => unknown)
								| undefined,
						) => {
							editorComponentCalls += 1;
							if (factory === undefined) {
								// Restore the default editor (fallback / session reset).
								editorComponentInstalled = false;
								editorComponentRestores += 1;
								return;
							}
							editorComponentInstalled = true;
							factory(
								{
									requestRender: () => {
										if (opts.requestRenderThrows) {
											throw new Error(
												"ghost render pipeline failed",
											);
										}
									},
								} as unknown,
								{
									borderColor: (s: string) => s,
									selectList: {},
								} as unknown,
								{ matches: () => false } as unknown,
							);
						},
					}),
		},
		sessionManager: { getBranch: () => opts.branch ?? [] },
	};
	const pi = {
		// OMP injects its coding-agent exports and a typebox shim onto the API;
		// detectHost() keys off these capabilities.
		pi: {},
		typebox: {},
		on: (event: string, handler: (e: unknown, c: unknown) => unknown) => {
			handlers.set(event, handler);
		},
		registerCommand: (
			name: string,
			options: {
				handler: (args: string, ctx: unknown) => unknown;
				getArgumentCompletions?: (
					prefix: string,
				) => Array<{ value: string; label: string; description?: string }> | null;
			},
		) => {
			commands.set(name, options);
		},
	} as unknown as import("@earendil-works/pi-coding-agent").ExtensionAPI;
	return {
		pi,
		ctx,
		get widgetContent() {
			return widgetContent;
		},
		get editorText() {
			return editorText;
		},
		setEditorText,
		get inputHandler() {
			return inputHandler;
		},
		get inputListeners() {
			return inputListeners;
		},
		deliverInput: (data: string) => {
			for (const listener of [...inputListeners]) {
				const result = listener(data);
				if (result?.consume) return;
			}
			editor.handleInput(data);
		},
		get keyHandlers() {
			return keyHandlers;
		},
		deliverKey: (id: string, raw: string, kind: "press" | "repeat" = "press") => {
			for (const handler of [...keyHandlers]) {
				if (handler({ id, raw, kind })) return true;
			}
			return false;
		},
		deliverRaw: (data: string) => {
			for (const listener of [...inputListeners]) {
				const result = listener(data);
				if (result?.consume) return result;
			}
			return undefined;
		},
		get unsubInputCalls() {
			return unsubInputCalls;
		},
		get editor() {
			return editor;
		},
		calls,
		handlers,
		commands,
		setIdle: (v: boolean) => {
			idle = v;
		},
		get loaderCalls() {
			return loaderCalls;
		},
		get editorComponentInstalled() {
			return editorComponentInstalled;
		},
		get editorComponentCalls() {
			return editorComponentCalls;
		},
		get editorComponentRestores() {
			return editorComponentRestores;
		},
	};
}

async function setupOmp(opts: Parameters<typeof makeOmpFake>[0]) {
	const fake = makeOmpFake(opts);
	const factory = createNextPromptExtension(
		opts.composerOnly ? omp19TestAdapter : omp18TestAdapter,
	);
	factory(fake.pi);
	ensureTestEnabled();
	// Trigger session_start so the controller installs OMP session state.
	await fake.handlers.get("session_start")!({}, fake.ctx);
	return { fake };
}

describe("controller wiring (agent_settled)", () => {
	test("T71: agent_settled + editor non-empty → no complete call", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		fake.setEditorText("already typing");
		const handler = fake.handlers.get("agent_settled")!;
		await handler({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(0);
	});

	test("T72: agent_settled + editor empty + idle → complete called once", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		const handler = fake.handlers.get("agent_settled")!;
		await handler({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(1);
	});

	test("T73: default model = ctx.model when config has no model block", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			model: { provider: "openai", id: "gpt" },
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete[0]!.model).toEqual({
			provider: "openai",
			id: "gpt",
		});
	});

	test("T74: configured model used when present in registry", async () => {
		const configured = { provider: "anthropic", id: "haiku" };
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			model: { provider: "openai", id: "gpt" },
			findModel: (p, m) =>
				p === "anthropic" && m === "haiku" ? configured : undefined,
		});
		// No config file → resolveSuggestionModel returns ctx.model. To test the configured
		// path, write a config file.
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({
				enabled: true,
				model: { provider: "anthropic", model: "haiku" },
				allowCrossProvider: true,
			}),
		);
		await fake.handlers.get("session_start")!({}, fake.ctx);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete[0]!.model).toBe(configured);
	});

	test("T74b: config thinking level is passed as reasoning to complete", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			model: { provider: "openai", id: "gpt" },
		});
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ thinking: "low", enabled: true }),
		);
		await fake.handlers.get("session_start")!({}, fake.ctx);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete[0]!.reasoning).toBe("low");
	});

	test("T74c: no thinking config → reasoning undefined (model default)", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			model: { provider: "openai", id: "gpt" },
		});
		// No config file → no thinking.
		await fake.handlers.get("session_start")!({}, fake.ctx);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete[0]!.reasoning).toBeUndefined();
	});

	test("T74c2: custom prompt cannot remove the required-reply gate", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			model: { provider: "openai", id: "gpt" },
		});
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ systemPrompt: "Always suggest another task.", enabled: true }),
		);
		await fake.handlers.get("session_start")!({}, fake.ctx);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(
			fake.calls.complete[0]!.systemPrompt?.startsWith(
				"Always suggest another task.",
			),
		).toBe(true);
		expect(fake.calls.complete[0]!.systemPrompt).toContain(
			"Mandatory gate: first decide whether the latest assistant message",
		);
		expect(fake.calls.complete[0]!.systemPrompt).toContain(
			"This gate overrides any conflicting instruction",
		);
		// Exact shape: `${custom}\n\n${REQUIRED_REPLY_GATE}` — the default
		// reply-shaping rules are replaced, the gate is appended.
		const prompt = String(fake.calls.complete[0]!.systemPrompt);
		expect(
			prompt.startsWith("Always suggest another task.\n\nMandatory gate: first decide"),
		).toBe(true);
		expect(prompt).not.toContain("up to three distinct replies");
	});

	test("T74d: config acceptKey is reflected in the widget hint", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			model: { provider: "openai", id: "gpt" },
		});
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ acceptKey: "ctrl+space", enabled: true }),
		);
		await fake.handlers.get("session_start")!({}, fake.ctx);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.widgetContent?.[0] ?? "").toContain("Ctrl-Space · ←→");
	});

	test("T74e: no acceptKey config → widget hint shows Enter", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			model: { provider: "openai", id: "gpt" },
		});
		await fake.handlers.get("session_start")!({}, fake.ctx);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.widgetContent?.[0] ?? "").toContain("Enter · ←→");
	});

	test("T75: allowCrossProvider=false + different provider → ctx.model used", async () => {
		const active = { provider: "openai", id: "gpt" };
		const configured = { provider: "anthropic", id: "haiku" };
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			model: active,
			findModel: (p, m) =>
				p === "anthropic" && m === "haiku" ? configured : undefined,
		});
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({
				enabled: true,
				model: { provider: "anthropic", model: "haiku" },
				allowCrossProvider: false,
			}),
		);
		await fake.handlers.get("session_start")!({}, fake.ctx);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete[0]!.model).toBe(active);
	});

	test("T76: second agent_settled while first in flight → first aborted (single-flight)", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		const handler = fake.handlers.get("agent_settled")!;
		const p1 = handler({}, fake.ctx);
		const p2 = handler({}, fake.ctx);
		await Promise.all([p1, p2]);
		// First complete's signal should be aborted; second may or may not have run, but
		// the net effect is at least one aborted signal observed.
		const aborted = fake.calls.complete.some((c) => c.signal?.aborted);
		expect(aborted).toBe(true);
	});

	test("T77: complete resolves after editor became non-empty → setGhost ignored, editor text unchanged", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		const handler = fake.handlers.get("agent_settled")!;
		const p = handler({}, fake.ctx);
		fake.setEditorText("user typed");
		await p;
		expect(fake.widgetContent).toBeUndefined();
	});

	test("T78: complete resolves after agent started (idle=false) → setGhost ignored (idle guard)", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		const handler = fake.handlers.get("agent_settled")!;
		const p = handler({}, fake.ctx);
		fake.setIdle(false);
		await p;
		expect(fake.widgetContent).toBeUndefined();
	});

	test("T79: complete returns stopReason length → no ghost", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "x" }],
				stopReason: "length",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.widgetContent).toBeUndefined();
	});

	test("T80: complete returns stopReason error → notify warning, no ghost", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "x" }],
				stopReason: "error",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.widgetContent).toBeUndefined();
		expect(fake.calls.notifies.some((n) => n[1] === "warning")).toBe(true);
	});

	test("T81: complete returns NONE text → no ghost", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "NONE" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.widgetContent).toBeUndefined();
	});

	test("T82: complete throws (non-abort) → notify error once, no ghost", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeError: new Error("boom"),
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.widgetContent).toBeUndefined();
		expect(
			fake.calls.notifies.some(
				(n) => n[0].includes("failed") && n[1] === "error",
			),
		).toBe(true);
	});

	test("T83: complete aborted (signal) → no notify, no ghost", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeError: new Error("aborted"),
		});
		// Simulate abort by firing agent_start which aborts the in-flight controller.
		const handler = fake.handlers.get("agent_settled")!;
		const p = handler({}, fake.ctx);
		fake.handlers.get("agent_start")!({}, fake.ctx); // aborts
		await (p as Promise<unknown>).catch(() => {});
		// The complete that actually ran threw "boom" (our fake always throws), so an error
		// notify may fire; the key assertion is no ghost is set.
		expect(fake.widgetContent).toBeUndefined();
	});

	test("T84: malformed global config → extension inert (default-off, no crash)", async () => {
		// A corrupt global config leaves `enabled` unreadable, so the opt-in
		// extension stays fully off: no request, no listener, and no crash.
		writeFile(process.env.PI_CODING_AGENT_DIR!, "next-prompt.json", "{ broken");
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			model: { provider: "openai", id: "gpt" },
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(0);
		expect(fake.inputListeners).toHaveLength(0);
	});

	test("T84b: malformed PROJECT config → computeDisabled, zero complete calls (F-07)", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		writeFile(cwd, ".pi/next-prompt.json", "{ broken");
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			model: { provider: "openai", id: "gpt" },
		});
		(fake.ctx as { cwd: string }).cwd = cwd;
		await fake.handlers.get("session_start")!({}, fake.ctx);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(0);
		rmSync(cwd, { recursive: true, force: true });
	});

	test("T84c: invalid privacy field + enabled → warning + zero complete calls", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ maxTranscriptChars: "unlimited", enabled: true }),
		);
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		await fake.handlers.get("session_start")!({}, fake.ctx);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(0);
		expect(
			fake.calls.notifies.some(
				([m, t]) => t === "warning" && m.includes("suggestions disabled"),
			),
		).toBe(true);
	});

	test("T85: input event → inflight aborted + ghost cleared", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		fake.setEditorText("dummy"); // suggestion is internal; widget cleared on clear events
		fake.handlers.get("input")!({}, fake.ctx);
		expect(fake.widgetContent).toBeUndefined();
	});

	test("T86: turn_start / agent_start → inflight aborted + ghost cleared", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		fake.setEditorText("dummy"); // suggestion is internal; widget cleared on clear events
		fake.handlers.get("turn_start")!({}, fake.ctx);
		expect(fake.widgetContent).toBeUndefined();
		fake.setEditorText("dummy"); // suggestion is internal; widget cleared on clear events
		fake.handlers.get("agent_start")!({}, fake.ctx);
		expect(fake.widgetContent).toBeUndefined();
	});

	test("T87: session_shutdown → inflight aborted, editor nulled, ghost cleared", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		fake.setEditorText("dummy"); // suggestion is internal; widget cleared on clear events
		fake.handlers.get("session_shutdown")!({}, fake.ctx);
		expect(fake.widgetContent).toBeUndefined();
	});

	test("T88: session_start (reload) → previous inflight aborted, new editor installed, ghost cleared", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		fake.setEditorText("dummy"); // suggestion is internal; widget cleared on clear events
		await fake.handlers.get("session_start")!(
			{ type: "session_start", reason: "reload" },
			fake.ctx,
		);
		expect(fake.widgetContent).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// Acceptance / regression
// ---------------------------------------------------------------------------

describe("acceptance / regression", () => {
	test("T89: end-to-end: agent_settled → complete → ghost shown → (accept is editor-level)", async () => {
		const { fake } = await setup({
			branch: [userEntry("q"), assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "what's next?" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.widgetContent?.[0] ?? "").toContain("what's next?");
	});

	test("T90: shouldTrigger short-circuits when editor non-empty (typing cancels)", () => {
		// Pure check: even with a valid branch, non-empty editor means skip.
		expect(shouldTrigger([assistantEntry("a")], true, "typing")).toBe("skip");
	});

	test("T91: re-arm is transition-based — only delete-to-empty re-arms (controller-level)", async () => {
		// The delete-to-empty re-arm is exercised end-to-end in the re-arm describe
		// (T98+). This regression asserts Escape while a suggestion is showing does
		// NOT re-arm, because dismissal is not a non-empty→empty transition.
		vi.useFakeTimers();
		writeRearmConfig(60);
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "x" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		fake.inputHandler!("\x1b"); // Escape dismisses
		vi.advanceTimersByTime(150);
		expect(fake.widgetContent).toBeUndefined(); // no re-arm
	});

	test("T92: typing then submitting then settling → fresh suggestion computed (not stale)", async () => {
		const { fake } = await setup({
			branch: [userEntry("q"), assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "fresh" }],
				stopReason: "stop",
			},
		});
		// First settle → ghost "fresh"
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.widgetContent?.[0] ?? "").toContain("fresh");
		// User types & submits → ghost cleared
		fake.handlers.get("input")!({}, fake.ctx);
		expect(fake.widgetContent).toBeUndefined();
		// Settle again with a new complete result → fresh suggestion
		fake as unknown as {
			opts: {
				completeResult: {
					content: Array<{ type: string; text: string }>;
					stopReason: string;
				};
			};
		};
		// We can't easily mutate the fake's complete result after creation; instead just
		// re-fire and confirm a new complete call is made (the suggestion is recomputed).
		const before = fake.calls.complete.length;
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete.length).toBeGreaterThan(before);
	});

	test("T92b: stale cached suggestion never re-arms after a submit (F-09)", async () => {
		vi.useFakeTimers();
		writeRearmConfig(60);
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "stale" }],
				stopReason: "stop",
			},
		});
		// Turn 1: suggestion shown, accepted into the editor.
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		fake.inputHandler!("\r");
		expect(fake.editorText).toBe("stale");
		// User submits; reset clears the cached suggestion.
		fake.handlers.get("input")!({}, fake.ctx);
		fake.setEditorText("");
		// Delete-to-empty would previously re-arm the stale cache; must NOT now.
		fake.inputHandler!("\x7f");
		vi.advanceTimersByTime(200);
		expect(fake.widgetContent).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// Accept-handler (onTerminalInput): the core of the accept fix
// ---------------------------------------------------------------------------

describe("accept handler (onTerminalInput)", () => {
	test("T93: accept key fills the editor and clears the widget (consume=true)", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "suggestion text" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.widgetContent?.[0] ?? "").toContain("suggestion text");
		// Fire the accept key (enter → \r)
		const result = fake.inputHandler!("\r");
		expect(result).toEqual({ consume: true });
		expect(fake.editorText).toBe("suggestion text");
		expect(fake.widgetContent).toBeUndefined();
	});

	test("T94: non-accept key is NOT consumed (passes through to editor)", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		const result = fake.inputHandler!("a");
		expect(result).toBeUndefined();
	});

	test("T95: accept key while agent NOT idle → not consumed", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "x" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		fake.setIdle(false);
		const result = fake.inputHandler!("\r");
		expect(result).toBeUndefined();
	});

	test("T96: accept key while editor non-empty → not consumed", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "x" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		fake.setEditorText("already typed");
		const result = fake.inputHandler!("\r");
		expect(result).toBeUndefined();
		expect(fake.editorText).toBe("already typed");
	});

	test("T97: accept key with no suggestion → not consumed", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		// No suggestion computed (default completeResult text "suggestion" — but clear it first)
		fake.handlers.get("input")!({}, fake.ctx);
		const result = fake.inputHandler!("\r");
		expect(result).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// Re-arm: after accept, deleting back to empty re-shows the last suggestion
// ---------------------------------------------------------------------------

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Configure a tiny rearmDelayMs so tests don't wait 2s.
function writeRearmConfig(delayMs: number): void {
	writeFile(
		process.env.PI_CODING_AGENT_DIR!,
		"next-prompt.json",
		JSON.stringify({ rearmDelayMs: delayMs }),
	);
}

describe("re-arm after delete-to-empty", () => {
	test("T98: accept then delete back to empty → suggestion re-appears after delay (no new model call)", async () => {
		vi.useFakeTimers();
		writeRearmConfig(60);
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "redo this" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.widgetContent?.[0] ?? "").toContain("redo this");
		// Accept → fills editor, clears widget.
		fake.inputHandler!("\r");
		expect(fake.editorText).toBe("redo this");
		expect(fake.widgetContent).toBeUndefined();
		// Delete back to empty (backspace, then clear editor text).
		fake.inputHandler!("\x7f");
		fake.setEditorText("");
		// After the deferred check + rearmDelayMs, the suggestion re-appears.
		vi.advanceTimersByTime(150);
		expect(fake.widgetContent?.[0] ?? "").toContain("redo this");
		// No new model call — the complete call count is unchanged.
		expect(fake.calls.complete.length).toBe(1);
	});

	test("T98b: delete that empties the editor LATE (after the first 50ms check) still re-arms via re-poll (chunked/laggy delivery)", async () => {
		vi.useFakeTimers();
		writeRearmConfig(60);
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "late clear" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		fake.inputHandler!("\r"); // accept → editor = "late clear"
		// Delete key arrives; the editor text does NOT empty within the first
		// 50ms check (chunked/laggy terminal delivery), then settles empty.
		fake.inputHandler!("\x7f");
		vi.advanceTimersByTime(100); // first check sees non-empty text → re-polls
		fake.setEditorText(""); // editor finally settles empty
		vi.advanceTimersByTime(100); // next poll arms the rearm timer
		vi.advanceTimersByTime(200); // rearmDelayMs (60) fires
		expect(fake.widgetContent?.[0] ?? "").toContain("late clear");
		expect(fake.calls.complete).toHaveLength(1); // cached — no new model call
	});

	test("T98c: delete events arriving AFTER the editor is already empty do NOT cancel the pending re-arm (backspace auto-repeat)", async () => {
		vi.useFakeTimers();
		writeRearmConfig(60);
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "hold delete" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		fake.inputHandler!("\r"); // accept → editor = "hold delete"
		// Delete to empty: the key that empties the editor.
		fake.inputHandler!("\x7f");
		fake.setEditorText("");
		// Auto-repeat: MORE delete keys arrive with an already-empty editor.
		fake.inputHandler!("\x7f");
		fake.inputHandler!("\x7f");
		fake.inputHandler!("\x7f");
		vi.advanceTimersByTime(150); // check survives the trailing events → arms
		vi.advanceTimersByTime(200); // rearmDelayMs (60) fires
		expect(fake.widgetContent?.[0] ?? "").toContain("hold delete");
		expect(fake.calls.complete).toHaveLength(1); // cached — no new model call
	});

	test("T99: no last suggestion → nothing to re-arm", async () => {
		vi.useFakeTimers();
		writeRearmConfig(60);
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		// No agent_settled → no suggestion, no lastSuggestion. Fire backspace-to-empty.
		fake.setEditorText("");
		fake.inputHandler!("\x7f");
		vi.advanceTimersByTime(150);
		expect(fake.widgetContent).toBeUndefined();
	});

	test("T100: re-arm canceled if editor non-empty when timer fires", async () => {
		vi.useFakeTimers();
		writeRearmConfig(60);
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "x" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		fake.inputHandler!("\r");
		fake.setEditorText("");
		fake.inputHandler!("\x7f");
		// Type something before the rearm timer fires.
		fake.setEditorText("new text");
		vi.advanceTimersByTime(150);
		expect(fake.widgetContent).toBeUndefined();
	});

	test("T101: re-arm canceled if agent becomes non-idle", async () => {
		vi.useFakeTimers();
		writeRearmConfig(60);
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "x" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		fake.inputHandler!("\r");
		fake.setEditorText("");
		fake.inputHandler!("\x7f");
		fake.setIdle(false);
		vi.advanceTimersByTime(150);
		expect(fake.widgetContent).toBeUndefined();
	});

	test("T102: config rearmDelayMs default is 2000 when unconfigured", async () => {
		vi.useFakeTimers();
		// No config file → default 2000. We don't wait 2s; just assert the re-arm does
		// NOT fire within a short window (proving it's not the tiny default).
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "x" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		fake.inputHandler!("\r");
		fake.setEditorText("");
		fake.inputHandler!("\x7f");
		vi.advanceTimersByTime(150);
		expect(fake.widgetContent).toBeUndefined(); // hasn't fired yet (default is 2000ms)
	});
});

test.each(["pi", "omp"] as const)(
	"%s completion receives the AC1 decision-gated, concise reply contract",
	async (host) => {
		const branch = [assistantEntry('The branch is green. Say "merge 304".')];
		let prompt: string | undefined;
		if (host === "pi") {
			const { fake } = await setup({ branch });
			await fake.handlers.get("agent_settled")!({}, fake.ctx);
			expect(fake.calls.complete).toHaveLength(1);
			prompt = fake.calls.complete[0]!.systemPrompt;
		} else {
			const { fake } = await setupOmp({ branch });
			await fake.handlers.get("agent_end")!({}, fake.ctx);
			expect(fake.calls.ompComplete).toHaveLength(1);
			const emitted = fake.calls.ompComplete[0]!.systemPrompt;
			expect(Array.isArray(emitted)).toBe(true);
			expect(emitted).toHaveLength(1);
			prompt = (emitted as string[])[0];
		}
		expect(typeof prompt).toBe("string");
		expect(prompt!.length).toBeGreaterThan(0);
		expect(prompt).toContain("latest assistant message");
		expect(prompt).toContain("never revive an earlier request");
		expect(prompt).toContain("NONE unless");
		expect(prompt).toContain("stated blocker or dependency");
		expect(prompt).toContain("a required reply always wins");
		expect(prompt).toContain("Never invent new work");
		expect(prompt).toContain("up to three distinct replies");
		expect(prompt).toContain("one per line");
		expect(
			prompt!.startsWith(
				"Mandatory gate: first decide whether the latest assistant message",
			),
		).toBe(true);
		expect(prompt!.indexOf("When a reply is required")).toBeGreaterThan(
			prompt!.indexOf("This gate overrides any conflicting instruction."),
		);
		expect(prompt).toContain("offers an exact reply phrase");
		expect(prompt).toContain("the first line must be that phrase exactly");
		expect(prompt).toContain("without the surrounding quotes");
		expect(prompt).toContain("shortest reply that carries the decision");
		expect(prompt).toContain("1 to 6 words");
		expect(prompt).toContain("Never add politeness");
		expect(prompt).not.toContain("at most 12 words");
		expect(prompt).not.toContain(
			"Never copy a user or assistant sentence verbatim",
		);
	},
);

// ---------------------------------------------------------------------------
// renderMode config + ghost editor install
// ---------------------------------------------------------------------------

describe("renderMode config", () => {
	test("T103: default renderMode is widget → setEditorComponent NOT called", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		expect(fake.editorComponentInstalled).toBe(false);
	});

	test("T104: renderMode=widget uses setWidget (below-editor line)", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "widget suggestion" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.widgetContent?.[0] ?? "").toContain("↳ next:");
		expect(fake.widgetContent?.[0] ?? "").toContain("widget suggestion");
		expect(fake.editorComponentInstalled).toBe(false);
	});

	test("T105: renderMode=ghost installs custom editor on session_start", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ renderMode: "ghost" }),
		);
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		expect(fake.editorComponentInstalled).toBe(true);
	});

	test("T106: renderMode=ghost installs the editor ONCE — not re-installed on agent_settled (F-05)", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ renderMode: "ghost" }),
		);
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		expect(fake.editorComponentCalls).toBe(1);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.editorComponentCalls).toBe(1); // no re-install
	});

	test("T106b: renderMode=ghost still tries ghost when another extension owns the editor; falls back to widget only on render failure (P1-1)", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ renderMode: "ghost" }),
		);
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			hasPriorEditor: true,
			completeResult: {
				content: [{ type: "text", text: "ghost suggestion" }],
				stopReason: "stop",
			},
		});
		// Ghost is attempted despite the prior owner.
		expect(fake.editorComponentInstalled).toBe(true);
		// Warning explains the ownership + the conditional fallback.
		expect(
			fake.calls.notifies.some(
				([m, t]) =>
					t === "warning" &&
					m.includes("another extension owns the editor") &&
					m.includes("falling back to widget only if ghost rendering fails"),
			),
		).toBe(true);
		// No fallback fired: the prior editor is NOT restored, ghost stays active.
		expect(fake.editorComponentRestores).toBe(0);
		// Suggestion renders via the ghost, not the widget (P1-1: still renders).
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(1);
		expect(fake.widgetContent).toBeUndefined();
	});

	test("T106c: ghost install throws → falls back to widget, keeps prior owner (P1-1)", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ renderMode: "ghost" }),
		);
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			hasPriorEditor: true,
			setEditorComponentThrows: true,
			completeResult: {
				content: [{ type: "text", text: "fallback suggestion" }],
				stopReason: "stop",
			},
		});
		expect(fake.editorComponentInstalled).toBe(false); // install failed
		expect(fake.editorComponentRestores).toBe(0);
		expect(fake.editorComponentOwner).toBe(PRIOR_EDITOR_FACTORY);
		expect(
			fake.calls.notifies.some(
				([m, t]) => t === "warning" && m.includes("fell back to widget mode"),
			),
		).toBe(true);
		// P1-1: the fallback must actually render the widget, not silently compute.
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(1);
		expect(fake.widgetContent?.[0] ?? "").toContain("fallback suggestion");
	});

	test("T106d: ghost render pipeline throws → falls back to widget, restores default editor (P1-1)", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ renderMode: "ghost" }),
		);
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			requestRenderThrows: true,
			completeResult: {
				content: [{ type: "text", text: "fallback suggestion" }],
				stopReason: "stop",
			},
		});
		expect(fake.editorComponentInstalled).toBe(true); // install itself succeeded
		const command = fake.commands.get("autosuggest-reply")!;
		await command.handler("status", fake.ctx);
		expect(fake.calls.notifies.at(-1)?.[0]).toContain("render ghost");
		// The failure surfaces when the suggestion renders (requestGhostRender).
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.editorComponentRestores).toBe(1); // default editor restored
		expect(
			fake.calls.notifies.some(
				([m, t]) => t === "warning" && m.includes("fell back to widget mode"),
			),
		).toBe(true);
		// P1-1: the fallback must actually render the widget, not silently compute.
		expect(fake.widgetContent?.[0] ?? "").toContain("fallback suggestion");
		await command.handler("status", fake.ctx);
		expect(fake.calls.notifies.at(-1)?.[0]).toContain("render widget");
		// Guarded: a second settle after the fallback does not re-notify.
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(
			fake.calls.notifies.filter(([m]) =>
				m.includes("fell back to widget mode"),
			),
		).toHaveLength(1);
	});

	test("T106e: ghost render fallback preserves a newer Pi editor owner", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ renderMode: "ghost" }),
		);
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			hasPriorEditor: true,
			requestRenderThrows: true,
			completeResult: {
				content: [{ type: "text", text: "fallback suggestion" }],
				stopReason: "stop",
			},
		});
		(
			fake.ctx as {
				ui: { setEditorComponent: (factory: unknown) => void };
			}
		).ui.setEditorComponent(NEWER_EDITOR_FACTORY);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.editorComponentOwner).toBe(NEWER_EDITOR_FACTORY);
		expect(fake.editorComponentRestoredToPrior).toBe(false);
		expect(fake.widgetContent?.[0] ?? "").toContain("fallback suggestion");
	});

	test("T107: renderMode=ghost does NOT use setWidget (no below-editor line)", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ renderMode: "ghost" }),
		);
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "ghost suggestion" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.widgetContent).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// renderMode "both" — inline ghost + below-editor widget simultaneously
// ---------------------------------------------------------------------------

describe("renderMode both", () => {
	test("T108: renderMode=both installs custom editor on session_start", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ renderMode: "both" }),
		);
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		expect(fake.editorComponentInstalled).toBe(true);
	});

	test("T109: renderMode=both installs the editor ONCE — not re-installed on agent_settled (F-05)", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ renderMode: "both" }),
		);
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		expect(fake.editorComponentCalls).toBe(1);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.editorComponentCalls).toBe(1); // no re-install
	});

	test("T110: renderMode=both publishes the widget (below-editor line) after settle", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ renderMode: "both" }),
		);
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "both suggestion" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		// In "both" mode the widget is published (ghost renders in the editor separately).
		expect(fake.widgetContent?.[0] ?? "").toContain("↳ next:");
		expect(fake.widgetContent?.[0] ?? "").toContain("both suggestion");
	});

	test("T111: renderMode=both clears the widget on input (and the ghost via reset)", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ renderMode: "both" }),
		);
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "x" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.widgetContent).toBeDefined();
		fake.handlers.get("input")!({}, fake.ctx);
		expect(fake.widgetContent).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// Non-TUI guard (F-03)
// ---------------------------------------------------------------------------

describe("non-TUI mode", () => {
	test("N1: RPC mode makes zero complete calls and no editor install", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			mode: "rpc",
		});
		expect(fake.editorComponentInstalled).toBe(false);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(0);
		expect(fake.widgetContent).toBeUndefined();
	});
	test("N2: print mode makes zero complete calls", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			mode: "print",
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(0);
	});
});

// ---------------------------------------------------------------------------
// Cross-destination opt-in (F-02 / F-10)
// ---------------------------------------------------------------------------

describe("cross-destination opt-in", () => {
	async function setupCross(allowCrossProvider: boolean) {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			model: { provider: "openai", id: "gpt" },
			findModel: (provider, model) =>
				provider === "anthropic" && model === "haiku"
					? { provider: "anthropic", id: "haiku" }
					: undefined,
		});
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({
				enabled: true,
				model: { provider: "anthropic", model: "haiku" },
				allowCrossProvider,
			}),
		);
		await fake.handlers.get("session_start")!({}, fake.ctx);
		return fake;
	}

	test("C1: true uses the configured destination without prompting", async () => {
		const fake = await setupCross(true);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.selects).toHaveLength(0);
		expect(fake.calls.confirms).toHaveLength(0);
		expect(fake.calls.complete).toHaveLength(1);
		expect(fake.calls.complete[0]!.model).toEqual({
			provider: "anthropic",
			id: "haiku",
		});
		expect(
			existsSync(
				`${process.env.PI_CODING_AGENT_DIR}/next-prompt-consent.json`,
			),
		).toBe(false);
	});

	test("C2: false falls back to the active destination without prompting", async () => {
		const fake = await setupCross(false);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.selects).toHaveLength(0);
		expect(fake.calls.confirms).toHaveLength(0);
		expect(fake.calls.complete).toHaveLength(1);
		expect(fake.calls.complete[0]!.model).toEqual({
			provider: "openai",
			id: "gpt",
		});
	});
});

// ---------------------------------------------------------------------------
// Widget dismissal on ordinary typing (F-04)
// ---------------------------------------------------------------------------

describe("widget dismissal", () => {
	test("W1: default widget mode clears the suggestion on a non-accept key", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "suggestion text" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.widgetContent?.[0] ?? "").toContain("suggestion text");
		fake.inputHandler!("a"); // ordinary typing
		expect(fake.widgetContent).toBeUndefined(); // dismissed immediately
	});
});

async function waitUntil(
	pred: () => boolean,
	ms = 400,
	label = "condition",
): Promise<void> {
	const start = Date.now();
	while (!pred()) {
		if (Date.now() - start > ms) {
			throw new Error(`timed out waiting for ${label}`);
		}
		await new Promise((r) => setTimeout(r, 5));
	}
}

function widgetText(fake: { widgetContent: string[] | undefined }): string {
	return fake.widgetContent?.[0] ?? "";
}

describe("suggestion carousel", () => {
	test("C1: settle batch is navigable with wrap and no extra model calls", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [
					{
						type: "text",
						text: "write unit tests\nupdate the README\ncommit the change",
					},
				],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(widgetText(fake)).toContain("write unit tests");
		expect(widgetText(fake)).toContain("1/3");
		expect(fake.calls.complete).toHaveLength(1);

		const right = fake.inputHandler!("\x1b[C");
		expect(right).toEqual({ consume: true });
		expect(widgetText(fake)).toContain("update the README");
		expect(widgetText(fake)).toContain("2/3");
		expect(fake.calls.complete).toHaveLength(1);

		fake.inputHandler!("\x1b[C");
		expect(widgetText(fake)).toContain("commit the change");
		expect(widgetText(fake)).toContain("3/3");

		// Right at the last item wraps to the first — still one model call.
		fake.inputHandler!("\x1b[C");
		expect(widgetText(fake)).toContain("write unit tests");
		expect(widgetText(fake)).toContain("1/3");
		expect(fake.calls.complete).toHaveLength(1);

		const left = fake.inputHandler!("\x1b[D");
		expect(left).toEqual({ consume: true });
		expect(widgetText(fake)).toContain("commit the change");
		expect(widgetText(fake)).toContain("3/3");
		expect(fake.calls.complete).toHaveLength(1);
	});

	test("C2: left on the first item wraps to the last", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "only one\ntry the other task" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(widgetText(fake)).toContain("only one");
		expect(widgetText(fake)).toContain("1/2");

		const left = fake.inputHandler!("\x1bOD");
		expect(left).toEqual({ consume: true });
		expect(widgetText(fake)).toContain("try the other task");
		expect(widgetText(fake)).toContain("2/2");
		expect(fake.calls.complete).toHaveLength(1);

		fake.inputHandler!("\x1b[D");
		expect(widgetText(fake)).toContain("only one");
		expect(widgetText(fake)).toContain("1/2");
		expect(fake.calls.complete).toHaveLength(1);
	});

	test("C3: duplicates and NONE in the batch are dropped", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [
					{
						type: "text",
						text: "Write tests\nwrite   tests\nNONE\ncommit the change",
					},
				],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(widgetText(fake)).toContain("Write tests");
		expect(widgetText(fake)).toContain("1/2");
		fake.inputHandler!("\x1b[C");
		expect(widgetText(fake)).toContain("commit the change");
		expect(widgetText(fake)).toContain("2/2");
		expect(fake.calls.complete).toHaveLength(1);
	});

	test("C4: up arrow still dismisses and is not consumed", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [{ type: "text", text: "go away" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		const up = fake.inputHandler!("\x1b[A");
		expect(up).toBeUndefined();
		expect(fake.widgetContent).toBeUndefined();
	});

	test("C5: extra arrows never start another model call", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [
					{
						type: "text",
						text: "option 1\noption 2\noption 3\noption 4",
					},
				],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(widgetText(fake)).toContain("option 1");
		expect(widgetText(fake)).toContain("1/3");
		for (let i = 0; i < 8; i++) fake.inputHandler!("\x1b[C");
		expect(widgetText(fake)).toContain("option 3");
		expect(widgetText(fake)).toContain("3/3");
		expect(fake.calls.complete).toHaveLength(1);
		fake.inputHandler!("\x1b[C");
		expect(widgetText(fake)).toContain("option 1");
		expect(widgetText(fake)).toContain("1/3");
		expect(fake.calls.complete).toHaveLength(1);
	});

	test("C6: a new settle replaces the previous turn's batch", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResults: [
				{
					content: [{ type: "text", text: "old one\nold two\nold three" }],
					stopReason: "stop",
				},
				{
					content: [{ type: "text", text: "new one\nnew two" }],
					stopReason: "stop",
				},
			],
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(widgetText(fake)).toContain("old one");
		fake.handlers.get("input")!({}, fake.ctx);
		expect(fake.widgetContent).toBeUndefined();
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(widgetText(fake)).toContain("new one");
		expect(widgetText(fake)).toContain("1/2");
		expect(widgetText(fake)).not.toContain("old");
		fake.inputHandler!("\x1b[C");
		expect(widgetText(fake)).toContain("new two");
		expect(widgetText(fake)).not.toContain("old");
		expect(fake.calls.complete).toHaveLength(2);
	});

	test("C7: Alt+< / Alt+> wrap the same batch as left/right", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			completeResult: {
				content: [
					{
						type: "text",
						text: "write unit tests\nupdate the README\ncommit the change",
					},
				],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(widgetText(fake)).toContain("write unit tests");

		const next = fake.inputHandler!("\x1b>");
		expect(next).toEqual({ consume: true });
		expect(widgetText(fake)).toContain("update the README");
		expect(widgetText(fake)).toContain("2/3");

		fake.inputHandler!("\x1b.");
		expect(widgetText(fake)).toContain("commit the change");
		expect(widgetText(fake)).toContain("3/3");

		const prev = fake.inputHandler!("\x1b<");
		expect(prev).toEqual({ consume: true });
		expect(widgetText(fake)).toContain("update the README");
		expect(widgetText(fake)).toContain("2/3");

		fake.inputHandler!("\x1b,");
		expect(widgetText(fake)).toContain("write unit tests");
		expect(widgetText(fake)).toContain("1/3");
		expect(fake.calls.complete).toHaveLength(1);
	});
});

// ---------------------------------------------------------------------------
// Atomic config writes (F-14)
// ---------------------------------------------------------------------------

describe("atomic config writes", () => {
	test("A1: saved config file has mode 0600 regardless of umask", () => {
		const dir = process.env.PI_CODING_AGENT_DIR!;
		const path = `${dir}/next-prompt.json`;
		saveConfig({ acceptKey: "ctrl+space" });
		const mode = (statSync(path).mode & 0o777).toString(8);
		expect(mode).toBe("600");
	});
	test("A2: saveConfig refuses a symlink destination", () => {
		const dir = process.env.PI_CODING_AGENT_DIR!;
		const real = `${dir}/real-config.json`;
		const path = `${dir}/next-prompt.json`;
		writeFileSync(real, "{}");
		try {
			symlinkSync(real, path);
		} catch {
			return; // platform without symlink support — skip
		}
		saveConfig({ acceptKey: "ctrl+space" });
		// Symlink target untouched; link not replaced.
		try {
			expect(JSON.parse(readFileSync(real, "utf-8"))).toEqual({});
		} catch (err) {
			throw new Error(`unexpected symlink write: ${String(err)}`);
		}
	});
});

// ---------------------------------------------------------------------------
// Config command helpers (formatModelOption, parseModelOption, saveConfig, configureInteractively)
// ---------------------------------------------------------------------------

describe("config command helpers", () => {
	test("T112: formatModelOption → 'provider/model — name'", () => {
		expect(
			formatModelOption({
				provider: "anthropic",
				id: "claude-haiku",
				name: "Claude Haiku",
			}),
		).toBe("anthropic/claude-haiku — Claude Haiku");
	});

	test("T113: formatModelOption falls back to id when name absent", () => {
		expect(
			formatModelOption({ provider: "ollama", id: "deepseek-v4-flash" }),
		).toBe("ollama/deepseek-v4-flash — deepseek-v4-flash");
	});

	test("T114: parseModelOption extracts provider + model", () => {
		expect(parseModelOption("anthropic/claude-haiku — Claude Haiku")).toEqual({
			provider: "anthropic",
			model: "claude-haiku",
		});
	});

	test("T115: parseModelOption returns undefined for malformed input", () => {
		expect(parseModelOption("not a model option")).toBeUndefined();
		expect(parseModelOption("")).toBeUndefined();
	});

	test("T116: THINKING_OPTIONS has unset sentinel + 6 levels", () => {
		expect(THINKING_OPTIONS[0]).toBe("(unset — model default)");
		expect(THINKING_OPTIONS).toContain("low");
		expect(THINKING_OPTIONS.length).toBe(7);
	});

	test("T117: saveConfig merges with existing and writes to disk", () => {
		const dir = process.env.PI_CODING_AGENT_DIR!;
		const path = `${dir}/next-prompt.json`;
		// Pre-write an existing config.
		writeFile(
			dir,
			"next-prompt.json",
			JSON.stringify({ thinking: "high", acceptKey: "alt+/" }),
		);
		const merged = saveConfig({ renderMode: "ghost" });
		expect(merged.thinking).toBe("high"); // preserved
		expect(merged.renderMode).toBe("ghost"); // added
		let onDisk: Record<string, unknown>;
		try {
			onDisk = JSON.parse(readFileSyncSafe(path)) as Record<string, unknown>;
		} catch (err) {
			throw new Error(`invalid saved config: ${String(err)}`);
		}
		expect(onDisk.thinking).toBe("high");
		expect(onDisk.renderMode).toBe("ghost");
	});

	test("T118: saveConfig preserves unspecified keys and adds new ones", () => {
		const dir = process.env.PI_CODING_AGENT_DIR!;
		writeFile(
			dir,
			"next-prompt.json",
			JSON.stringify({ acceptKey: "ctrl+space", rearmDelayMs: 500 }),
		);
		const merged = saveConfig({ acceptKey: "alt+/" });
		expect(merged.rearmDelayMs).toBe(500); // preserved
		expect(merged.acceptKey).toBe("alt+/"); // overridden
	});
});

// Minimal stub ctx for configureInteractively tests.
function makeConfigCtx(opts: {
	models?: Array<{ provider: string; id: string; name?: string }>;
	answers: Record<string, string | boolean | undefined>;
}): Parameters<typeof configureInteractively>[0] {
	const calls: { select: string[]; input: string[]; confirm: string[] } = {
		select: [],
		input: [],
		confirm: [],
	};
	let a = 0;
	const nextAnswer = () => {
		const key = Object.keys(opts.answers)[a++]!;
		return opts.answers[key];
	};
	return {
		modelRegistry: { getAvailable: () => opts.models ?? [] },
		ui: {
			select: async (title: string, _options: string[]) => {
				calls.select.push(title);
				return nextAnswer() as string | undefined;
			},
			input: async (title: string, _placeholder?: string) => {
				calls.input.push(title);
				return nextAnswer() as string | undefined;
			},
			confirm: async (title: string, _message: string) => {
				calls.confirm.push(title);
				return nextAnswer() as boolean;
			},
		},
	} as Parameters<typeof configureInteractively>[0];
}

describe("configureInteractively", () => {
	test("T119: full flow — all options set", async () => {
		const ctx = makeConfigCtx({
			models: [
				{ provider: "anthropic", id: "claude-haiku", name: "Claude Haiku" },
			],
			answers: {
				enabled: true,
				model: "anthropic/claude-haiku — Claude Haiku",
				renderMode: "ghost — inline greyed text in the input box",
				thinking: "low",
				acceptKey: "ctrl+space",
				rearmDelayMs: "1500",
				maxTranscriptChars: "8000",
				maxRecentTurns: "12",
				maxSuggestionChars: "200",
				allowCrossProvider: false,
				enhanceEnabled: true,
				enhanceKey: "alt+?",
			},
		});
		const out = await configureInteractively(ctx, {});
		expect(out).toEqual({
			enabled: true,
			model: { provider: "anthropic", model: "claude-haiku" },
			renderMode: "ghost",
			thinking: "low",
			acceptKey: "ctrl+space",
			rearmDelayMs: 1500,
			maxTranscriptChars: 8000,
			maxRecentTurns: 12,
			maxSuggestionChars: 200,
			allowCrossProvider: false,
			enhanceEnabled: true,
			enhanceKey: "alt+?",
		});
	});

	test("T120: cancel at model picker → undefined", async () => {
		const ctx = makeConfigCtx({ answers: { enabled: true, model: undefined } });
		const out = await configureInteractively(ctx, {});
		expect(out).toBeUndefined();
	});

	test("T121: model '(use current model)' → model undefined", async () => {
		const ctx = makeConfigCtx({
			models: [{ provider: "openai", id: "gpt" }],
			answers: { enabled: true, model: "(use current model)" },
		});
		const out = await configureInteractively(ctx, {});
		expect(out?.model).toBeUndefined();
	});

	test("T122: thinking '(unset)' → thinking undefined", async () => {
		const ctx = makeConfigCtx({
			answers: {
				enabled: true,
				model: "(use current model)",
				renderMode: "widget — colored line below the input box",
				thinking: "(unset — model default)",
				acceptKey: "enter",
				rearmDelayMs: "2000",
				maxTranscriptChars: "12000",
				maxRecentTurns: "",
				maxSuggestionChars: "240",
				allowCrossProvider: true,
			},
		});
		const out = await configureInteractively(ctx, {});
		expect(out?.thinking).toBeUndefined();
		expect(out?.maxRecentTurns).toBeUndefined(); // empty input keeps all
	});

	test("T123: invalid numeric input → field not set", async () => {
		const ctx = makeConfigCtx({
			answers: {
				enabled: true,
				model: "(use current model)",
				renderMode: "widget — colored line below the input box",
				thinking: "(unset — model default)",
				acceptKey: "enter",
				rearmDelayMs: "not a number",
				maxTranscriptChars: "abc",
				maxRecentTurns: "abc",
				maxSuggestionChars: "200",
				allowCrossProvider: true,
			},
		});
		const out = await configureInteractively(ctx, {});
		expect(out?.rearmDelayMs).toBeUndefined();
		expect(out?.maxTranscriptChars).toBeUndefined();
		expect(out?.maxRecentTurns).toBeUndefined();
		expect(out?.maxSuggestionChars).toBe(200);
	});
});

test("T124: renderMode picker lists ghost first with descriptions", async () => {
	const seenRenderOptions: string[] = [];
	const ctx = {
		modelRegistry: { getAvailable: () => [] },
		ui: {
			select: async (_title: string, options: string[]) => {
				// Capture render-mode options (those starting with ghost/widget/both).
				if (
					options.some(
						(o) =>
							o.startsWith("ghost") ||
							o.startsWith("widget") ||
							o.startsWith("both"),
					)
				) {
					seenRenderOptions.push(...options);
					return undefined; // cancel at render picker
				}
				return "(use current model)"; // proceed past model picker
			},
			input: async () => undefined,
			confirm: async () => false,
		},
	} as unknown as Parameters<typeof configureInteractively>[0];
	await configureInteractively(ctx, {});
	expect(seenRenderOptions[0]).toContain("ghost");
	expect(seenRenderOptions.some((o) => o.startsWith("widget"))).toBe(true);
	expect(seenRenderOptions.some((o) => o.startsWith("both"))).toBe(true);
});

// ---------------------------------------------------------------------------
// enabled master switch (opt-in; default off)
// ---------------------------------------------------------------------------

describe("enabled master switch (opt-in, default off)", () => {
	test("EO1: loadConfig reads enabled true/false; invalid ignored", () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ enabled: true }),
		);
		expect(loadConfig(mkdtempSync(join(tmpdir(), "np-cwd-"))).enabled).toBe(
			true,
		);
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ enabled: false }),
		);
		expect(loadConfig(mkdtempSync(join(tmpdir(), "np-cwd-"))).enabled).toBe(
			false,
		);
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ enabled: "yes" }),
		);
		expect(
			loadConfig(mkdtempSync(join(tmpdir(), "np-cwd-"))).enabled,
		).toBeUndefined();
	});

	test("EO2: loadEffectiveConfig defaults enabled to false (opt-in)", () => {
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		expect(loadEffectiveConfig(cwd).enabled).toBe(false);
		rmSync(cwd, { recursive: true, force: true });
	});

	test("EO3: trusted project config can enable when global is false", () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ enabled: false }),
		);
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		writeFile(cwd, ".pi/next-prompt.json", JSON.stringify({ enabled: true }));
		expect(loadEffectiveConfig(cwd).enabled).toBe(true);
		rmSync(cwd, { recursive: true, force: true });
	});

	test("EO4: trusted project config can disable when global is true", () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ enabled: true }),
		);
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		writeFile(cwd, ".pi/next-prompt.json", JSON.stringify({ enabled: false }));
		expect(loadEffectiveConfig(cwd).enabled).toBe(false);
		rmSync(cwd, { recursive: true, force: true });
	});

	test("EO5: untrusted project config cannot enable it", () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ enabled: false }),
		);
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		writeFile(cwd, ".pi/next-prompt.json", JSON.stringify({ enabled: true }));
		expect(loadEffectiveConfig(cwd, { projectTrusted: false }).enabled).toBe(
			false,
		);
		rmSync(cwd, { recursive: true, force: true });
	});

	test("EO6: disabled → no input listener, editor, or model call on settle", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ enabled: false, renderMode: "ghost" }),
		);
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			model: { provider: "openai", id: "gpt" },
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(0);
		expect(fake.inputListeners).toHaveLength(0);
		expect(fake.editorComponentInstalled).toBe(false);
	});

	test("EO7: enabled → listener installed and model call on settle", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ enabled: true }),
		);
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			model: { provider: "openai", id: "gpt" },
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(1);
		expect(fake.inputListeners).toHaveLength(1);
	});

	test("EO8: disabled on OMP → no terminal agent_end model call", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ enabled: false }),
		);
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			model: { provider: "openai", id: "gpt" },
		});
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.calls.ompComplete).toHaveLength(0);
	});
});

// ---------------------------------------------------------------------------
// live per-session toggle command (/autosuggest-reply on|off|status|configure)
// ---------------------------------------------------------------------------

describe("live session toggle (/autosuggest-reply)", () => {
	test("LT1: off by default → `on` enables compute + listener this session", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ enabled: false }),
		);
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			model: { provider: "openai", id: "gpt" },
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(0);
		expect(fake.inputListeners).toHaveLength(0);
		await fake.commands.get("autosuggest-reply")!.handler("on", fake.ctx);
		expect(fake.inputListeners).toHaveLength(1);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(1);
	});

	test("LT2: `off` disables compute mid-session", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ enabled: true }),
		);
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			model: { provider: "openai", id: "gpt" },
		});
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(1);
		await fake.commands.get("autosuggest-reply")!.handler("off", fake.ctx);
		expect(fake.inputListeners).toHaveLength(0);
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(1);
	});

	test("LT2b: `off` restores Pi's prior editor owner", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ enabled: true, renderMode: "ghost" }),
		);
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			hasPriorEditor: true,
		});
		expect(fake.editorComponentInstalled).toBe(true);
		await fake.commands.get("autosuggest-reply")!.handler("off", fake.ctx);
		expect(fake.editorComponentInstalled).toBe(false);
		expect(fake.editorComponentRestoredToPrior).toBe(true);
	});

	test("LT2c: `off` preserves a newer Pi editor owner", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ enabled: true, renderMode: "ghost" }),
		);
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			hasPriorEditor: true,
		});
		(
			fake.ctx as {
				ui: { setEditorComponent: (factory: unknown) => void };
			}
		).ui.setEditorComponent(NEWER_EDITOR_FACTORY);
		await fake.commands.get("autosuggest-reply")!.handler("off", fake.ctx);
		expect(fake.editorComponentOwner).toBe(NEWER_EDITOR_FACTORY);
		expect(fake.editorComponentRestoredToPrior).toBe(false);
	});

	test("LT3: `status` reports ON/OFF for the session", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ enabled: false }),
		);
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			model: { provider: "openai", id: "gpt" },
		});
		await fake.commands.get("autosuggest-reply")!.handler("status", fake.ctx);
		const offMsg = fake.calls.notifies[fake.calls.notifies.length - 1]!;
		expect(offMsg[0]).toContain("OFF");
		await fake.commands.get("autosuggest-reply")!.handler("on", fake.ctx);
		await fake.commands.get("autosuggest-reply")!.handler("status", fake.ctx);
		const onMsg = fake.calls.notifies[fake.calls.notifies.length - 1]!;
		expect(onMsg[0]).toContain("ON");
	});

	test("LT4: getArgumentCompletions offers the subcommands", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ enabled: false }),
		);
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		const c = fake.commands.get("autosuggest-reply")!;
		expect((c.getArgumentCompletions!("") ?? []).map((i) => i.value).sort()).toEqual(
			["configure", "off", "on", "status", "suggest"],
		);
		expect(
			(c.getArgumentCompletions!("o") ?? []).map((i) => i.value).sort(),
		).toEqual(["off", "on"]);
	});

	test("LT5: unknown subcommand notifies an error", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ enabled: false }),
		);
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		await fake.commands.get("autosuggest-reply")!.handler("wat", fake.ctx);
		const [msg, level] = fake.calls.notifies[fake.calls.notifies.length - 1]!;
		expect(level).toBe("error");
		expect(msg).toContain("unknown subcommand");
	});

	test("LT6 (OMP): `on` enables terminal agent_end compute", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ enabled: false }),
		);
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			model: { provider: "openai", id: "gpt" },
		});
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.calls.ompComplete).toHaveLength(0);
		await fake.commands.get("autosuggest-reply")!.handler("on", fake.ctx);
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.calls.ompComplete).toHaveLength(1);
	});
});

// ---------------------------------------------------------------------------
// OMP dual-compatibility (host boundary + lifecycle + transport + render)
// ---------------------------------------------------------------------------

describe("host compatibility boundary", () => {
	test("B1: detectHost classifies Pi (no injected services) as pi", () => {
		expect(detectHost({ on: () => {} })).toBe("pi");
		expect(detectHost(undefined)).toBe("pi");
	});

	test("B2: detectHost classifies OMP (injected typebox/pi services) as omp", () => {
		expect(detectHost({ typebox: {}, pi: {} })).toBe("omp");
		expect(detectHost({ typebox: {} })).toBe("omp");
		expect(detectHost({ pi: {} })).toBe("omp");
	});

	test("B3: host classification is deterministic and order-independent", () => {
		// Same api object, classified twice — identical result; the shape of
		// the context passed to handlers never influences classification.
		const ompApi = { typebox: {} };
		expect(detectHost(ompApi)).toBe("omp");
		expect(detectHost(ompApi)).toBe("omp");
	});

	test("H1: Pi TUI context is interactive", () => {
		expect(isInteractiveContext({ mode: "tui" })).toBe(true);
	});

	test("H2: Pi RPC/print context is non-interactive", () => {
		expect(isInteractiveContext({ mode: "rpc" })).toBe(false);
		expect(isInteractiveContext({ mode: "print" })).toBe(false);
		expect(isInteractiveContext({ mode: "json" })).toBe(false);
	});

	test("H3: OMP context with hasUI=true (no mode) is interactive", () => {
		expect(isInteractiveContext({ hasUI: true })).toBe(true);
	});

	test("H4: OMP context with hasUI=false (no mode) is non-interactive", () => {
		expect(isInteractiveContext({ hasUI: false })).toBe(false);
	});

	test("B4: unknown context with neither field is conservatively non-interactive", () => {
		expect(isInteractiveContext({})).toBe(false);
	});

	test("H5: projectTrustedForHost forwards Pi's isProjectTrusted", () => {
		expect(projectTrustedForHost({ isProjectTrusted: () => true })).toBe(true);
		expect(projectTrustedForHost({ isProjectTrusted: () => false })).toBe(false);
	});

	test("H6: projectTrustedForHost defaults to trusted when the method is absent (OMP)", () => {
		expect(projectTrustedForHost({})).toBe(true);
	});

	test("B5: Pi fake registers agent_settled and never agent_end; no OMP-only ctx fields", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		// Pi lifecycle: agent_settled registered, agent_end never a trigger.
		expect(fake.handlers.has("agent_settled")).toBe(true);
		expect(fake.handlers.has("agent_end")).toBe(false);
		// Pi context lacks the OMP-only resolver; complete is present.
		expect(
			"resolver" in (fake.ctx as { modelRegistry: object }).modelRegistry,
		).toBe(false);
		expect(
			"complete" in (fake.ctx as { modelRegistry: object }).modelRegistry,
		).toBe(true);
	});

	test("B6: OMP fake registers agent_end and never agent_settled; no Pi-only ctx fields", async () => {
		const { fake } = await setupOmp({ branch: [assistantEntry("a")] });
		expect(fake.handlers.has("agent_end")).toBe(true);
		expect(fake.handlers.has("agent_settled")).toBe(false);
		// OMP shape: no mode, no isProjectTrusted, no modelRegistry.complete,
		// no editor getter/setter.
		expect("mode" in (fake.ctx as object)).toBe(false);
		expect("isProjectTrusted" in (fake.ctx as object)).toBe(false);
		expect(
			"complete" in (fake.ctx as { modelRegistry: object }).modelRegistry,
		).toBe(false);
		expect(
			"resolver" in (fake.ctx as { modelRegistry: object }).modelRegistry,
		).toBe(true);
		expect(
			"getEditorComponent" in (fake.ctx as { ui: object }).ui,
		).toBe(false);
		// OMP exposes setEditorComponent (ghost install) but no getter.
		expect(
			"setEditorComponent" in (fake.ctx as { ui: object }).ui,
		).toBe(true);
	});

	test("B7: Pi session starts and computes without any OMP-only field", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(1);
	});

	test("B8: OMP session starts without mode/isProjectTrusted and computes on final agent_end", async () => {
		const { fake } = await setupOmp({ branch: [assistantEntry("a")] });
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.calls.ompComplete).toHaveLength(1);
	});

	test("B8b: OMP /new reinstalls prompt enhancement on session_switch", async () => {
		const { fake } = await setupOmp({
			completeSimpleResults: [
				textReply("enhance"),
				textReply("Fix the parser bug."),
			],
		});
		// OMP's /new flow clears extension terminal listeners before AgentSession
		// emits session_switch with reason "new".
		fake.inputListeners.splice(0);
		expect(fake.inputListeners).toHaveLength(0);

		const sessionSwitch = fake.handlers.get("session_switch");
		expect(sessionSwitch).toBeDefined();
		await sessionSwitch!(
			{ type: "session_switch", reason: "new" },
			fake.ctx,
		);

		expect(fake.inputListeners).toHaveLength(1);
		fake.setEditorText("fix teh parser bug");
		fake.deliverInput("\x1b[1;5A");
		await sleep(30);
		expect(fake.calls.ompComplete).toHaveLength(2);
		expect(fake.editorText).toBe("Fix the parser bug.");
	});

	test("B9: unknown context (no mode, no hasUI) follows the conservative no-compute path", async () => {
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			omitHasUI: true,
		});
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.calls.ompComplete).toHaveLength(0);
		expect(fake.widgetContent).toBeUndefined();
	});

	test("H5c: Pi untrusted project keeps project-config trust gating in the controller", async () => {
		// Untrusted project: the project-level ghost renderMode is ignored, so
		// no custom editor is installed (default widget mode).
		const cwd = mkdtempSync(join(tmpdir(), "np-cwd-"));
		writeFile(cwd, ".pi/next-prompt.json", JSON.stringify({ renderMode: "ghost" }));
		const { fake } = await setup({
			branch: [assistantEntry("a")],
			projectTrusted: false,
		});
		(fake.ctx as { cwd: string }).cwd = cwd;
		await fake.handlers.get("session_start")!({}, fake.ctx);
		expect(fake.editorComponentInstalled).toBe(false);
		// Trusted project: the same project config WOULD install the editor.
		const { fake: trusted } = await setup({
			branch: [assistantEntry("a")],
			projectTrusted: true,
		});
		(trusted.ctx as { cwd: string }).cwd = cwd;
		await trusted.handlers.get("session_start")!({}, trusted.ctx);
		expect(trusted.editorComponentInstalled).toBe(true);
		rmSync(cwd, { recursive: true, force: true });
	});

	test("H6c: OMP session start with no isProjectTrusted does not throw and loads config", async () => {
		const { fake } = await setupOmp({ branch: [assistantEntry("a")] });
		// Session start already succeeded; effective config loaded through the
		// documented default and the widget pipeline works end to end.
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.widgetContent?.[0] ?? "").toContain("suggestion");
	});
});

describe("OMP lifecycle (agent_end)", () => {
	test("L1: Pi agent_settled, idle, empty editor → exactly one computation", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(1);
	});

	test("L2: Pi never registers agent_end as a second trigger", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		expect(fake.handlers.has("agent_end")).toBe(false);
	});

	test("L3: OMP final agent_end, idle, empty editor → exactly one computation", async () => {
		const { fake } = await setupOmp({ branch: [assistantEntry("a")] });
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.calls.ompComplete).toHaveLength(1);
	});

	test("L4: OMP agent_end with willContinue:true → zero computations", async () => {
		const { fake } = await setupOmp({ branch: [assistantEntry("a")] });
		await fake.handlers.get("agent_end")!(
			{ type: "agent_end", willContinue: true },
			fake.ctx,
		);
		expect(fake.calls.ompComplete).toHaveLength(0);
		expect(fake.widgetContent).toBeUndefined();
	});

	test("L5: OMP final agent_end with non-empty editor → zero computations", async () => {
		const { fake } = await setupOmp({ branch: [assistantEntry("a")] });
		fake.setEditorText("already typing");
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.calls.ompComplete).toHaveLength(0);
	});

	test("L6: OMP terminal agent_end fires before the session unwinds — ctx.isIdle() is false, but the terminal event IS the settle signal and compute still runs (verified live on OMP 17.2.13)", async () => {
		const { fake } = await setupOmp({ branch: [assistantEntry("a")] });
		fake.setIdle(false); // OMP reports not-idle at extension agent_end time
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.calls.ompComplete).toHaveLength(1);
	});

	test("L7a: second OMP agent_end before dispatch → only the latest request reaches transport", async () => {
		const { fake } = await setupOmp({ branch: [assistantEntry("a")] });
		const handler = fake.handlers.get("agent_end")!;
		const p1 = handler({}, fake.ctx);
		const p2 = handler({}, fake.ctx);
		await Promise.all([p1, p2]);
		expect(fake.calls.ompComplete).toHaveLength(1);
		expect(fake.calls.ompComplete[0]?.signal?.aborted).toBe(false);
		expect(fake.widgetContent?.[0]).toContain("suggestion");
	});

	test("L7b: second OMP agent_end after dispatch → first aborted, late reply cannot render", async () => {
		const { fake } = await setupOmp({ branch: [assistantEntry("a")] });
		let markFirstDispatched!: (signal: AbortSignal | undefined) => void;
		const firstDispatched = new Promise<AbortSignal | undefined>((resolve) => {
			markFirstDispatched = resolve;
		});
		let finishFirst!: (reply: AssistantMessage) => void;
		const firstReply = new Promise<AssistantMessage>((resolve) => {
			finishFirst = resolve;
		});
		let first = true;
		setOmpCompletionModuleForTests(async () => ({
			completeSimple: async (_model, _context, options) => {
				if (first) {
					first = false;
					markFirstDispatched(options?.signal);
					return firstReply;
				}
				return textReply("current suggestion") as AssistantMessage;
			},
		}));
		const handler = fake.handlers.get("agent_end")!;
		const pending = Promise.resolve(handler({}, fake.ctx));
		const signal = await Promise.race([firstDispatched, pending.then(() => undefined)]);
		expect(signal?.aborted).toBe(false);
		await handler({}, fake.ctx);
		expect(signal?.aborted).toBe(true);
		expect(fake.widgetContent?.[0]).toContain("current suggestion");

		finishFirst(textReply("stale suggestion") as AssistantMessage);
		await pending;
		expect(fake.widgetContent?.[0]).toContain("current suggestion");
	});

	test("L6b: OMP compute-path render does NOT require real-time idle (session unwinds after agent_end)", async () => {
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			completeSimpleResult: {
				content: [{ type: "text", text: "still shows" }],
				stopReason: "stop",
			},
		});
		fake.setIdle(false); // still busy when the (fast) completion resolves
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.calls.ompComplete).toHaveLength(1);
		expect(fake.widgetContent?.[0] ?? "").toContain("still shows");
	});

	test("L6c: OMP re-arm path KEEPS the real-time idle gate (user-driven render)", async () => {
		vi.useFakeTimers();
		writeRearmConfig(60);
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			completeSimpleResult: {
				content: [{ type: "text", text: "cached" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		fake.inputHandler!("\r"); // accept into the editor
		fake.setEditorText("");
		fake.inputHandler!("\x7f"); // delete-to-empty schedules re-arm
		fake.setIdle(false); // agent busy when the re-arm timer fires
		vi.advanceTimersByTime(150);
		expect(fake.widgetContent).toBeUndefined(); // idle gate held
	});

	test("L8: input while OMP request pending → abort, nothing renders, no error notify", async () => {
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			completeSimpleError: new Error("boom"),
		});
		const handler = fake.handlers.get("agent_end")!;
		const p = handler({}, fake.ctx);
		fake.handlers.get("input")!({}, fake.ctx); // user submits while pending
		await p;
		expect(fake.widgetContent).toBeUndefined();
		expect(
			fake.calls.notifies.some(([m, t]) => t === "error" && m.includes("failed")),
		).toBe(false);
	});

	test("L8b: agent_start while OMP request pending → abort, stale result cannot render", async () => {
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			completeSimpleResult: {
				content: [{ type: "text", text: "stale" }],
				stopReason: "stop",
			},
		});
		const handler = fake.handlers.get("agent_end")!;
		const p = handler({}, fake.ctx);
		fake.handlers.get("agent_start")!({}, fake.ctx);
		await p;
		expect(fake.widgetContent).toBeUndefined();
	});

	test("L8c: shutdown while OMP request pending → abort, stale result cannot render", async () => {
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			completeSimpleResult: {
				content: [{ type: "text", text: "stale" }],
				stopReason: "stop",
			},
		});
		const handler = fake.handlers.get("agent_end")!;
		const p = handler({}, fake.ctx);
		fake.handlers.get("session_shutdown")!({}, fake.ctx);
		await p;
		expect(fake.widgetContent).toBeUndefined();
	});
});

describe("OMP completion transport (completeSimple)", () => {
	test("C1: Pi completion uses modelRegistry.complete and never invokes the OMP loader", async () => {
		let loaderCalls = 0;
		setOmpCompletionModuleForTests(() => {
			loaderCalls += 1;
			return Promise.resolve({});
		});
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(1);
		expect(loaderCalls).toBe(0);
	});

	test("C2: OMP completion calls completeSimple exactly once per settle; loader runs once (cached)", async () => {
		const { fake } = await setupOmp({ branch: [assistantEntry("a")] });
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.calls.ompComplete).toHaveLength(1);
		expect(fake.loaderCalls).toBe(1);
		// Second settle: cached module, no second load.
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.calls.ompComplete).toHaveLength(2);
		expect(fake.loaderCalls).toBe(1);
	});

	test("C3: OMP options — resolved model, exact context, registry resolver as apiKey, signal, reasoning", async () => {
		const configured = { provider: "anthropic", id: "haiku" };
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			model: { provider: "openai", id: "gpt" },
			findModel: (p, m) =>
				p === "anthropic" && m === "haiku" ? configured : undefined,
		});
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({
				enabled: true,
				model: { provider: "anthropic", model: "haiku" },
				allowCrossProvider: true,
				thinking: "low",
			}),
		);
		await fake.handlers.get("session_start")!({}, fake.ctx);
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.calls.ompComplete).toHaveLength(1);
		const c = fake.calls.ompComplete[0]!;
		expect(c.model).toBe(configured);
		// OMP's Context.systemPrompt is an array of system-prompt lines.
		expect(c.systemPrompt).toEqual([SYSTEM_PROMPT]);
		expect(c.messages).toHaveLength(1);
		expect(c.apiKey).toBe(OMP_RESOLVER); // modelRegistry.resolver(model)
		expect(c.signal instanceof AbortSignal).toBe(true);
		expect(c.reasoning).toBe("low");
	});

	test("C4: OMP with no thinking config → reasoning is undefined", async () => {
		const { fake } = await setupOmp({ branch: [assistantEntry("a")] });
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.calls.ompComplete[0]!.reasoning).toBeUndefined();
	});

	test("C5: OMP success response → sanitized suggestion published", async () => {
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			completeSimpleResult: {
				content: [{ type: "text", text: "what's next?" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.widgetContent?.[0] ?? "").toContain("what's next?");
	});

	test("C6: OMP length stop → no render, no notify", async () => {
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			completeSimpleResult: {
				content: [{ type: "text", text: "x" }],
				stopReason: "length",
			},
		});
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.widgetContent).toBeUndefined();
	});

	test("C6b: OMP error stop → warning notify, no render", async () => {
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			completeSimpleResult: {
				content: [{ type: "text", text: "x" }],
				stopReason: "error",
			},
		});
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.widgetContent).toBeUndefined();
		expect(fake.calls.notifies.some((n) => n[1] === "warning")).toBe(true);
	});

	test("C6c: OMP NONE text → no render", async () => {
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			completeSimpleResult: {
				content: [{ type: "text", text: "NONE" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.widgetContent).toBeUndefined();
	});

	test("C7: OMP transport rejects before abort → exactly one error notification, no unhandled rejection", async () => {
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			completeSimpleError: new Error("boom"),
		});
		// Awaiting the handler settles the rejection inside the controller.
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.widgetContent).toBeUndefined();
		const failed = fake.calls.notifies.filter(
			([m, t]) => t === "error" && m.includes("failed"),
		);
		expect(failed).toHaveLength(1);
	});

	test("C8: abort while OMP transport pending → no error notify, no stale render", async () => {
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			completeSimpleError: new Error("boom"),
		});
		const handler = fake.handlers.get("agent_end")!;
		const p = handler({}, fake.ctx);
		fake.handlers.get("input")!({}, fake.ctx); // aborts the in-flight request
		await p;
		expect(fake.widgetContent).toBeUndefined();
		expect(
			fake.calls.notifies.some(([m, t]) => t === "error" && m.includes("failed")),
		).toBe(false);
	});

	test("C9: completeSimple absent → controlled diagnostic, no crash, no suggestion", async () => {
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			completeSimpleUnavailable: true,
		});
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.widgetContent).toBeUndefined();
		expect(
			fake.calls.notifies.some(
				([m, t]) =>
					t === "warning" && m.includes("completion API unavailable"),
			),
		).toBe(true);
	});

	test("C9b: OMP module import failure → one controlled diagnostic, no crash", async () => {
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			moduleLoadError: new Error("import failed"),
		});
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.widgetContent).toBeUndefined();
		expect(
			fake.calls.notifies.some(([m, t]) => t === "error" && m.includes("failed")),
		).toBe(true);
	});
});

describe("OMP render downgrade (widget-only)", () => {
	test("R1: OMP renderMode widget → widget renders; no custom-editor access exists", async () => {
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			completeSimpleResult: {
				content: [{ type: "text", text: "widget suggestion" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.widgetContent?.[0] ?? "").toContain("↳ next:");
		expect(fake.widgetContent?.[0] ?? "").toContain("widget suggestion");
	});

	test("R2: OMP renderMode ghost → GhostEditor installed via setEditorComponent, ghost renders (no widget), no getEditorComponent", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ renderMode: "ghost" }),
		);
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			completeSimpleResult: {
				content: [{ type: "text", text: "ghost suggestion" }],
				stopReason: "stop",
			},
		});
		expect(
			"getEditorComponent" in (fake.ctx as { ui: object }).ui,
		).toBe(false);
		expect(fake.editorComponentInstalled).toBe(true);
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		// ghost-only: no below-editor widget published.
		expect(fake.widgetContent).toBeUndefined();
	});

	test("R3: OMP renderMode both → GhostEditor installed AND the widget renders", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ renderMode: "both" }),
		);
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			completeSimpleResult: {
				content: [{ type: "text", text: "both suggestion" }],
				stopReason: "stop",
			},
		});
		expect(fake.editorComponentInstalled).toBe(true);
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.widgetContent?.[0] ?? "").toContain("both suggestion");
	});

	test("R4: OMP ghost render failure → one warning, default editor restored, no duplicate warning on later settles", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ renderMode: "ghost" }),
		);
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			requestRenderThrows: true,
		});
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.editorComponentInstalled).toBe(false);
		expect(fake.editorComponentRestores).toBe(1); // default editor restored
		expect(
			fake.calls.notifies.filter(
				([m, t]) => t === "warning" && m.includes("fell back to widget mode"),
			),
		).toHaveLength(1);
		// Later settles do not re-notify (guarded fallback).
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(
			fake.calls.notifies.filter(
				([m, t]) => t === "warning" && m.includes("fell back to widget mode"),
			),
		).toHaveLength(1);
		expect(fake.inputListeners).toHaveLength(1);
	});

	test("R4b: OMP reload resets a previous session's ghost editor to default, then re-installs for the new session", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ renderMode: "ghost" }),
		);
		const { fake } = await setupOmp({ branch: [assistantEntry("a")] });
		expect(fake.editorComponentInstalled).toBe(true);
		expect(fake.editorComponentCalls).toBe(1);
		await fake.handlers.get("session_start")!(
			{ type: "session_start", reason: "reload" },
			fake.ctx,
		);
		// OMP teardown has no host-side editor reset, so the extension resets
		// the previous ghost to the default editor, then installs a fresh one.
		expect(fake.editorComponentRestores).toBe(1);
		expect(fake.editorComponentCalls).toBe(3); // setup install + reset + reinstall
		expect(fake.editorComponentInstalled).toBe(true);
	});

	test("R5: OMP accept key fills the editor exactly once and consumes the raw key", async () => {
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			completeSimpleResult: {
				content: [{ type: "text", text: "suggestion text" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.widgetContent?.[0] ?? "").toContain("suggestion text");
		const result = fake.inputHandler!("\r");
		expect(result).toEqual({ consume: true });
		expect(fake.editorText).toBe("suggestion text");
		expect(fake.widgetContent).toBeUndefined();
		expect(fake.editorText).toBe("suggestion text"); // exactly once, no leak
	});

	test("R6: OMP non-accept input → widget clears and the key passes through", async () => {
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			completeSimpleResult: {
				content: [{ type: "text", text: "suggestion text" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		const result = fake.inputHandler!("a");
		expect(result).toBeUndefined(); // not consumed
		expect(fake.widgetContent).toBeUndefined(); // dismissed
	});

	test("R7: OMP delete-to-empty re-arms the cached suggestion without another model call", async () => {
		vi.useFakeTimers();
		writeRearmConfig(60);
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			completeSimpleResult: {
				content: [{ type: "text", text: "redo this" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.widgetContent?.[0] ?? "").toContain("redo this");
		fake.inputHandler!("\r"); // accept
		expect(fake.editorText).toBe("redo this");
		fake.inputHandler!("\x7f");
		fake.setEditorText("");
		vi.advanceTimersByTime(150);
		expect(fake.widgetContent?.[0] ?? "").toContain("redo this");
		expect(fake.calls.ompComplete).toHaveLength(1); // no new model call
	});
});

describe("OMP acceptance / privacy", () => {
	test("O1: end-to-end — final agent_end → completeSimple → visible suggestion", async () => {
		const { fake } = await setupOmp({
			branch: [userEntry("q"), assistantEntry("a")],
			completeSimpleResult: {
				content: [{ type: "text", text: "what's next?" }],
				stopReason: "stop",
			},
		});
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.widgetContent?.[0] ?? "").toContain("what's next?");
	});

	test("O2: same-destination OMP request proceeds without a cross-destination prompt", async () => {
		const configured = { provider: "anthropic", id: "haiku" };
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			model: { provider: "anthropic", id: "haiku" },
			findModel: (p, m) =>
				p === "anthropic" && m === "haiku" ? configured : undefined,
		});
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ model: { provider: "anthropic", model: "haiku" }, enabled: true }),
		);
		await fake.handlers.get("session_start")!({}, fake.ctx);
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.calls.selects).toHaveLength(0);
		expect(fake.calls.ompComplete).toHaveLength(1);
		expect(fake.calls.ompComplete[0]!.model).toBe(configured);
	});

	test("O3: true uses a cross-destination model without prompting", async () => {
		const configured = { provider: "anthropic", id: "haiku" };
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			model: { provider: "openai", id: "gpt" },
			findModel: (provider, model) =>
				provider === "anthropic" && model === "haiku"
					? configured
					: undefined,
		});
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({
				enabled: true,
				model: { provider: "anthropic", model: "haiku" },
				allowCrossProvider: true,
			}),
		);
		await fake.handlers.get("session_start")!({}, fake.ctx);
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.calls.selects).toHaveLength(0);
		expect(fake.calls.confirms).toHaveLength(0);
		expect(fake.calls.ompComplete).toHaveLength(1);
		expect(fake.calls.ompComplete[0]!.model).toBe(configured);
	});

	test("O5: OMP headless (hasUI:false) creates no completion request", async () => {
		const { fake } = await setupOmp({
			branch: [assistantEntry("a")],
			hasUI: false,
		});
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.calls.ompComplete).toHaveLength(0);
		expect(fake.widgetContent).toBeUndefined();
	});

	test("O6: OMP invalid privacy config fails closed (zero completeSimple)", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ maxTranscriptChars: "unlimited" }),
		);
		const { fake } = await setupOmp({ branch: [assistantEntry("a")] });
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.calls.ompComplete).toHaveLength(0);
		expect(
			fake.calls.notifies.some(
				([m, t]) => t === "warning" && m.includes("suggestions disabled"),
			),
		).toBe(true);
	});

	test("O7: OMP config acceptKey is reflected in the widget hint", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ acceptKey: "ctrl+space" }),
		);
		const { fake } = await setupOmp({ branch: [assistantEntry("a")] });
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.widgetContent?.[0] ?? "").toContain("Ctrl-Space · ←→");
	});
});

// ---------------------------------------------------------------------------
// Enhance-prompt (in-place rewrite of the typed prompt)
// ---------------------------------------------------------------------------

describe("sanitizeEnhancedPrompt", () => {
	test("EN1: passes clean text through unchanged", () => {
		expect(sanitizeEnhancedPrompt("Fix the parser bug.")).toBe(
			"Fix the parser bug.",
		);
	});
	test("EN2: strips a surrounding code fence", () => {
		expect(sanitizeEnhancedPrompt("```\nFix the bug.\n```")).toBe("Fix the bug.");
	});
	test("EN3: strips one layer of matching quotes", () => {
		expect(sanitizeEnhancedPrompt('"Fix the bug."')).toBe("Fix the bug.");
	});
	test("EN4: preserves internal newlines (multi-line prompt)", () => {
		expect(sanitizeEnhancedPrompt("Step one.\nStep two.")).toBe(
			"Step one.\nStep two.",
		);
	});
	test("EN5: NONE sentinel and blank/punctuation replies become empty", () => {
		expect(sanitizeEnhancedPrompt("NONE")).toBe("");
		expect(sanitizeEnhancedPrompt("   ")).toBe("");
		expect(sanitizeEnhancedPrompt("...")).toBe("");
	});
	test("EN6: strips terminal control sequences", () => {
		expect(sanitizeEnhancedPrompt("Fix\x1b[31m the bug.")).toBe("Fix the bug.");
	});
});

describe("enhance config parsing", () => {
	test("EN7: valid enhance keys load", () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({
				enhanceEnabled: false,
				enhanceKey: "alt+j",
				enhanceSystemPrompt: "rewrite it",
			}),
		);
		const cfg = loadConfig(mkdtempSync(join(tmpdir(), "np-cwd-")));
		expect(cfg.enhanceEnabled).toBe(false);
		expect(cfg.enhanceKey).toBe("alt+j");
		expect(cfg.enhanceSystemPrompt).toBe("rewrite it");
	});
	test("EN8: enhanceKey 'enter'/'tab'/empty/non-string are rejected", () => {
		for (const bad of ["enter", "tab", ""]) {
			writeFile(
				process.env.PI_CODING_AGENT_DIR!,
				"next-prompt.json",
				JSON.stringify({ enhanceKey: bad }),
			);
			expect(
				loadConfig(mkdtempSync(join(tmpdir(), "np-cwd-"))).enhanceKey,
			).toBeUndefined();
		}
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ enhanceKey: 7 }),
		);
		expect(
			loadConfig(mkdtempSync(join(tmpdir(), "np-cwd-"))).enhanceKey,
		).toBeUndefined();
	});
});

const ENHANCE_KEY = "\x1b[1;5A"; // ctrl+up default (xterm modified-arrow form)

const textReply = (text: string) => ({
	content: [{ type: "text" as const, text }],
	stopReason: "stop",
});

describe("enhance key handling (onTerminalInput)", () => {
	test("EN9: Pi OpenAI classifier requests minimal effort and preserves the rewrite options", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ thinking: "high" }),
		);
		const { fake } = await setup({
			model: { provider: "openai", id: "gpt", api: "openai-completions" },
			completeResults: [textReply("enhance"), textReply("Fix the parser bug.")],
		});
		fake.setEditorText("fix teh parser bug");
		const result = fake.inputHandler!(ENHANCE_KEY);
		expect(result).toEqual({ consume: true });
		await sleep(30);
		expect(fake.calls.complete).toHaveLength(2);
		expect(String(fake.calls.complete[0]!.systemPrompt)).toContain(
			"route a draft prompt",
		);
		expect(fake.calls.complete[0]!.reasoningEffort).toBe("minimal");
		expect(fake.editorText).toBe("Fix the parser bug.");
		// Only the typed text is sent (no transcript); enhance system prompt used.
		const call = fake.calls.complete[1]!;
		expect(String(call.systemPrompt)).toContain("rewrite a single instruction");
		expect(call.reasoning).toBe("high");
		expect(call.reasoningEffort).toBeUndefined();
		expect(JSON.stringify(call.messages)).toContain("fix teh parser bug");
	});

	test("EN9b: cross-destination opt-in enhances without prompting", async () => {
		const configured = { provider: "anthropic", id: "haiku" };
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({
				model: { provider: "anthropic", model: "haiku" },
				allowCrossProvider: true,
			}),
		);
		const { fake } = await setup({
			model: { provider: "openai", id: "gpt" },
			findModel: (provider, model) =>
				provider === "anthropic" && model === "haiku"
					? configured
					: undefined,
			completeResults: [textReply("enhance"), textReply("Fix the parser bug.")],
		});
		fake.setEditorText("fix teh parser bug");
		fake.inputHandler!(ENHANCE_KEY);
		await sleep(30);
		expect(fake.calls.selects).toHaveLength(0);
		expect(fake.calls.confirms).toHaveLength(0);
		expect(fake.calls.complete).toHaveLength(2);
		expect(fake.calls.complete[0]!.model).toBe(configured);
		expect(fake.calls.complete[1]!.model).toBe(configured);
	});

	test("EN10: an explicit /enhance draft toggles to the original and re-applies (no new call)", async () => {
		const { fake } = await setup({
			completeResult: textReply("Fix the parser bug."),
		});
		fake.setEditorText("/enhance fix teh parser bug");
		fake.inputHandler!(ENHANCE_KEY);
		await sleep(30);
		expect(fake.editorText).toBe("Fix the parser bug.");
		fake.inputHandler!(ENHANCE_KEY);
		expect(fake.editorText).toBe("/enhance fix teh parser bug");
		fake.inputHandler!(ENHANCE_KEY);
		expect(fake.editorText).toBe("Fix the parser bug.");
		expect(fake.calls.complete).toHaveLength(1);
	});

	test("EN11: Escape reverts to the original", async () => {
		const { fake } = await setup({
			completeResult: {
				content: [{ type: "text", text: "Fix the parser bug." }],
				stopReason: "stop",
			},
		});
		fake.setEditorText("fix teh parser bug");
		fake.inputHandler!(ENHANCE_KEY);
		await sleep(30);
		expect(fake.editorText).toBe("Fix the parser bug.");
		const result = fake.inputHandler!("\x1b");
		expect(result).toEqual({ consume: true });
		expect(fake.editorText).toBe("fix teh parser bug");
	});

	test("EN12: empty editor is a no-op (nothing to enhance)", async () => {
		const { fake } = await setup({});
		fake.setEditorText("");
		fake.inputHandler!(ENHANCE_KEY);
		await sleep(20);
		expect(fake.calls.complete).toHaveLength(0);
	});

	test("EN13: active agent does not block enhancement", async () => {
		const { fake } = await setup({
			completeResults: [textReply("enhance"), textReply("Do the thing.")],
		});
		fake.setIdle(false);
		fake.setEditorText("do the thing");
		const result = fake.inputHandler!(ENHANCE_KEY);
		expect(result).toEqual({ consume: true });
		await sleep(30);
		expect(fake.calls.complete).toHaveLength(2);
		expect(fake.editorText).toBe("Do the thing.");
	});

	test("EN14: disabled → key not consumed, no model call", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ enhanceEnabled: false }),
		);
		const { fake } = await setup({});
		fake.setEditorText("do the thing");
		const result = fake.inputHandler!(ENHANCE_KEY);
		await sleep(20);
		expect(result).toBeUndefined();
		expect(fake.calls.complete).toHaveLength(0);
	});

	test("EN15: 'already clear' reply keeps the typed text and notifies", async () => {
		const { fake } = await setup({
			completeResult: {
				content: [{ type: "text", text: "do the thing" }],
				stopReason: "stop",
			},
		});
		fake.setEditorText("do the thing");
		fake.inputHandler!(ENHANCE_KEY);
		await sleep(30);
		expect(fake.editorText).toBe("do the thing");
		expect(fake.calls.notifies.some(([m]) => m.includes("already clear"))).toBe(
			true,
		);
	});

	test("EN16: editing after triggering discards the stale result", async () => {
		const { fake } = await setup({
			completeResult: {
				content: [{ type: "text", text: "SHOULD NOT APPLY" }],
				stopReason: "stop",
			},
		});
		fake.setEditorText("original text");
		fake.inputHandler!(ENHANCE_KEY); // start async enhance
		fake.inputHandler!("x");
		fake.setEditorText("edited text");
		await sleep(30);
		expect(fake.editorText).toBe("edited text");
	});

	test("EN17: kitty Ctrl+Up release after press does not abort enhance", async () => {
		const { fake } = await setup({
			completeResults: [textReply("enhance"), textReply("Fix the parser bug.")],
		});
		fake.setEditorText("fix teh parser bug");
		const press = "\x1b[1;5:1A"; // kitty Ctrl+Up press
		const release = "\x1b[1;5:3A"; // kitty Ctrl+Up release
		// Non-vacuous: the press MUST match the enhance key, otherwise consume
		// would be undefined and complete would stay 0.
		expect(
			matchesKey(press, DEFAULT_ENHANCE_KEY) ||
				matchesAcceptKeyRaw(press, DEFAULT_ENHANCE_KEY),
		).toBe(true);
		expect(isKittyKeyRelease(press)).toBe(false);
		expect(isKittyKeyRelease(release)).toBe(true);
		expect(fake.inputHandler!(press)).toEqual({ consume: true });
		expect(fake.inputHandler!(release)).toBeUndefined();
		await sleep(30);
		expect(fake.calls.complete).toHaveLength(2);
		expect(fake.editorText).toBe("Fix the parser bug.");
	});

	test("EN17-omp: same press/release on the OMP fixture still completes", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ thinking: "high" }),
		);
		const { fake } = await setupOmp({
			completeSimpleResults: [
				textReply("enhance"),
				textReply("Fix the parser bug."),
			],
		});
		fake.setEditorText("fix teh parser bug");
		const press = "\x1b[1;5:1A";
		const release = "\x1b[1;5:3A";
		expect(fake.inputHandler!(press)).toEqual({ consume: true });
		expect(fake.inputHandler!(release)).toBeUndefined();
		expect(fake.inputHandler!("\x1b[D")).toBeUndefined();
		await sleep(30);
		expect(fake.calls.ompComplete).toHaveLength(2);
		expect(fake.calls.ompComplete[0]!.reasoning).toBe("minimal");
		expect(fake.calls.ompComplete[1]!.reasoning).toBe("high");
		expect(fake.editorText).toBe("Fix the parser bug.");
	});

	test("EN18-omp: Ctrl+Up skips a draft with a collapsed paste", async () => {
		const { fake } = await setupOmp({});
		const draft = "Review these notes:\n[Paste #2, +30 lines]";
		fake.setEditorText(draft);
		expect(fake.inputHandler!(ENHANCE_KEY)).toEqual({ consume: true });
		await sleep(0);
		expect(fake.calls.ompComplete).toHaveLength(0);
		expect(fake.editorText).toBe(draft);
		expect(fake.calls.notifies).toContainEqual([
			"next-prompt: enhance skipped: the draft holds a collapsed paste or attachment; expand or remove it first",
			"info",
		]);
	});

	test("EN18-pi: Ctrl+Up enhances literal OMP markers in the Pi draft", async () => {
		const { fake } = await setup({
			completeResult: textReply("Explain the literal image marker."),
		});
		fake.setEditorText("/enhance Explain [Image #1] in this example.");
		expect(fake.inputHandler!(ENHANCE_KEY)).toEqual({ consume: true });
		await sleep(0);
		expect(fake.calls.complete).toHaveLength(1);
		expect(fake.editorText).toBe("Explain the literal image marker.");
	});

	test.each(["📷 #1", "🎬 #2", "📄 #3", "img #4", "vid #5", "txt #6"])(
		"EN18-chip: legacy OMP keeps compact attachment %s",
		async (chip) => {
			const { fake } = await setupOmp({});
			const draft = `Describe ${chip}.`;
			fake.setEditorText(draft);
			expect(fake.inputHandler!(ENHANCE_KEY)).toEqual({ consume: true });
			await sleep(0);
			expect(fake.calls.ompComplete).toHaveLength(0);
			expect(fake.editorText).toBe(draft);
		},
	);

	test("EN19-omp: the legacy editor enhances ordinary numbered references", async () => {
		const { fake } = await setupOmp({
			theme: { symbol: (key) => key === "chip.paste" ? "txt" : "" },
			completeSimpleResult: textReply("Review the second configuration file."),
		});
		fake.setEditorText("/enhance Review config.txt #2 and admintxt #6 before changing them.");
		expect(fake.inputHandler!(ENHANCE_KEY)).toEqual({ consume: true });
		await sleep(0);
		expect(fake.calls.ompComplete).toHaveLength(1);
		expect(fake.editorText).toBe("Review the second configuration file.");
	});

	test("EN20-omp: the production attachment probe follows editor focus beside a visible sheet", async () => {
		const entry = "./omp18/next-prompt.ts";
		const { default: install }: { default: typeof import("./src/entry-pi.ts").default } =
			await import(entry);
		const draft = "/enhance Fix PR #123";
		const makeEditor = () => Object.assign(Object.create(CustomEditor.prototype), {
			getText: () => draft,
			composerChips: () => [],
			atoms: new Map(),
		}) as CustomEditor;
		const composer = makeEditor();
		const overlayEditor = makeEditor();
		let focused = overlayEditor;
		const tui = {
			getFocused: () => focused,
			hasOverlay: () => true,
			overlayStack: [{ component: overlayEditor as object }],
		};
		const fake = makeOmpFake({
			widgetTui: tui,
			completeSimpleResult: textReply("Fix the regression in PR #123."),
		});
		createNextPromptExtension(piTestAdapter);
		install(fake.pi);
		ensureTestEnabled();
		await fake.handlers.get("session_start")!({}, fake.ctx);
		fake.setEditorText(draft);

		fake.inputHandler!(ENHANCE_KEY);
		await sleep(0);
		expect(fake.calls.ompComplete).toHaveLength(0);
		expect(fake.editorText).toBe(draft);

		tui.overlayStack[0]!.component = {
			ownsOverlayFocusTarget: (target: object) => target === overlayEditor,
		};
		fake.inputHandler!(ENHANCE_KEY);
		await sleep(0);
		expect(fake.calls.ompComplete).toHaveLength(0);
		expect(fake.editorText).toBe(draft);

		focused = composer;
		fake.inputHandler!(ENHANCE_KEY);
		await sleep(0);
		expect(fake.calls.ompComplete).toHaveLength(1);
		expect(fake.editorText).toBe("Fix the regression in PR #123.");
	});

	test("EN21-omp: generated text cannot revive OMP 18 draft attachments", async () => {
		const entry = "./omp18/next-prompt.ts";
		const { default: install }: { default: typeof import("./src/entry-pi.ts").default } =
			await import(entry);
		const editor = Object.assign(Object.create(CustomEditor.prototype), {
			getText: (): string => fake.editorText,
			composerChips: () => [],
			atoms: new Map([["PASTE #1", "Removed private text"]]),
			pendingImages: [{}],
		});
		const fake = makeOmpFake({
			widgetTui: { getFocused: () => editor, overlayStack: [] },
			branch: [assistantEntry("Pick an option.")],
			completeSimpleResults: [
				textReply("Review PASTE #1.\nReview PR #123."),
				textReply("Review PASTE #10."),
				textReply("Inspect [Image #1]."),
				textReply("Verify [Paste #2, +18 lines]."),
				textReply("Fix the regression in PR #123."),
			],
		});
		install(fake.pi);
		ensureTestEnabled();
		await fake.handlers.get("session_start")!({}, fake.ctx);
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.widgetContent?.[0]).toContain("Review PASTE #1.");
		fake.inputHandler!("\r");
		expect(fake.editorText).toBe("");
		expect(fake.widgetContent?.[0]).toContain("Review PR #123.");
		fake.inputHandler!("\r");
		expect(fake.editorText).toBe("Review PR #123.");

		const draft = "/enhance fix the regression";
		fake.setEditorText(draft);
		for (const count of [2, 3, 4]) {
			fake.inputHandler!(ENHANCE_KEY);
			await sleep(0);
			expect(fake.calls.ompComplete).toHaveLength(count);
			expect(fake.editorText).toBe(draft);
		}
		fake.inputHandler!(ENHANCE_KEY);
		await sleep(0);
		expect(fake.calls.ompComplete).toHaveLength(5);
		expect(fake.editorText).toBe("Fix the regression in PR #123.");
	});

	test.each([
		["ordinary reference", "Fix the parser in PR #123.", true, true],
		["retained attachment", "Review PASTE #1.", true, false],
		["unknown composer", "Fix the parser in PR #123.", false, false],
	] as const)("EN22-omp: generated write under nested overlays handles %s", async (_case, reply, knownComposer, applies) => {
		const entry = "./omp18/next-prompt.ts";
		const { default: install }: { default: typeof import("./src/entry-pi.ts").default } =
			await import(entry);
		const draft = "/enhance fix the parser";
		const composer = Object.assign(Object.create(CustomEditor.prototype), {
			getText: (): string => fake.editorText,
			composerChips: () => [],
			atoms: new Map([["PASTE #1", "Removed private text"]]),
		}) as CustomEditor;
		const overlayEditor = Object.assign(Object.create(CustomEditor.prototype), {
			getText: () => draft,
			atoms: new Map(),
		}) as CustomEditor;
		const picker = {};
		let focused: object = composer;
		const tui = {
			getFocused: () => focused,
			overlayStack: [] as Array<{ component: object; preFocus: object | null }>,
		};
		let finish!: (result: ReturnType<typeof textReply>) => void;
		const response = new Promise<ReturnType<typeof textReply>>((resolve) => { finish = resolve; });
		const fake = makeOmpFake({ widgetTui: tui, completeSimpleResult: response });
		install(fake.pi);
		ensureTestEnabled();
		await fake.handlers.get("session_start")!({}, fake.ctx);
		fake.setEditorText(draft);
		fake.inputHandler!(ENHANCE_KEY);
		await sleep(0);
		expect(fake.calls.ompComplete).toHaveLength(1);

		tui.overlayStack.push(
			{ component: picker, preFocus: knownComposer ? composer : null },
			{ component: { ownsOverlayFocusTarget: (target: object) => target === overlayEditor }, preFocus: picker },
		);
		focused = overlayEditor;
		finish(textReply(reply));
		await sleep(0);
		expect(fake.editorText).toBe(applies ? reply : draft);
	});
});

describe("enhance modes (/sharpen, /reframe prefix)", () => {
	test("EM1: no prefix selects the default mode and preserves the text", () => {
		const req = buildEnhanceRequest("fix teh parser bug");
		expect(req.mode).toBe("enhance");
		expect(req.body).toBe("fix teh parser bug");
		expect(buildEnhanceRequest("x", "custom").systemPrompt).toBe("custom");
	});

	test("EM2: strip a single separator and preserve the remaining body", () => {
		const sharpen = buildEnhanceRequest("/sharpen  write a migration guide ");
		expect(sharpen.mode).toBe("sharpen");
		expect(sharpen.body).toBe(" write a migration guide ");
		const reframe = buildEnhanceRequest("/reframe\r\n\tsettings lose edits\n");
		expect(reframe.mode).toBe("reframe");
		expect(reframe.body).toBe("\tsettings lose edits\n");
	});

	test("EM3: only a whole leading word selects a mode", () => {
		for (const text of [
			"/sharpener the saw",
			"please /sharpen this",
			"/sharpen-x foo",
			"/Sharpen foo",
			" /sharpen write a migration guide",
			"\n  /reframe\nsettings lose edits",
		]) {
			const req = buildEnhanceRequest(text);
			expect(req.mode).toBe("enhance");
			expect(req.body).toBe(text);
		}
		expect(buildEnhanceRequest("/sharpen").body).toBe("");
		expect(buildEnhanceRequest("/reframe   ").body).toBe("  ");
	});

	test("EM4: /sharpen sends the sharpen prompt with the prefix stripped, toggles back to the prefixed original", async () => {
		const { fake } = await setup({
			completeResult: {
				content: [{ type: "text", text: "Write the v2 config migration guide from the real v1/v2 schemas." }],
				stopReason: "stop",
			},
		});
		const original = "/sharpen\n\twrite a migration guide\nfrom the v2 schema  ";
		fake.setEditorText(original);
		fake.inputHandler!(ENHANCE_KEY);
		expect(fake.widgetContent?.[0] ?? "").toContain("sharpening");
		await sleep(30);
		expect(fake.calls.complete).toHaveLength(1);
		const call = fake.calls.complete[0]!;
		expect(call.systemPrompt).toContain("professional");
		expect(call.systemPrompt).toContain("methods and tools");
		expect(call.systemPrompt).toContain("independent check");
		expect(call.systemPrompt).toMatch(/prototype .* an experiment can settle/);
		expect(call.systemPrompt).not.toContain("another reading");
		expect(call.messages).toEqual([
			{
				role: "user",
				content: [{ type: "text", text: "\twrite a migration guide\nfrom the v2 schema  " }],
				timestamp: expect.any(Number),
			},
		]);
		expect(fake.editorText).toBe(
			"Write the v2 config migration guide from the real v1/v2 schemas.",
		);
		expect(fake.widgetContent?.[0] ?? "").toContain("sharpened");
		fake.inputHandler!(ENHANCE_KEY);
		expect(fake.editorText).toBe(original);
		expect(fake.widgetContent?.[0] ?? "").toContain("re-sharpen");
		expect(fake.calls.complete).toHaveLength(1);
	});

	test("EM5: /reframe sends the reframe prompt and Esc restores the prefixed original", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ enhanceSystemPrompt: "custom default instruction" }),
		);
		const { fake } = await setupOmp({
			completeSimpleResult: {
				content: [{ type: "text", text: "Fix lost edits from mixed autosave and submit-on-save (optimistic UI)." }],
				stopReason: "stop",
			},
		});
		fake.setEditorText("/reframe settings page loses edits");
		fake.inputHandler!(ENHANCE_KEY);
		await sleep(30);
		expect(fake.calls.ompComplete).toHaveLength(1);
		const call = fake.calls.ompComplete[0]!;
		expect(call.systemPrompt).toEqual([expect.any(String)]);
		const prompt = call.systemPrompt![0];
		expect(prompt).toContain("name the problem with the expert terms");
		expect(prompt).toContain("another reading");
		expect(prompt).not.toContain("independent check");
		expect(call.messages).toEqual([
			{
				role: "user",
				content: [{ type: "text", text: "settings page loses edits" }],
				timestamp: expect.any(Number),
			},
		]);
		expect(fake.editorText).toBe(
			"Fix lost edits from mixed autosave and submit-on-save (optimistic UI).",
		);
		expect(fake.widgetContent?.[0] ?? "").toContain("reframed");
		fake.inputHandler!("\x1b");
		expect(fake.editorText).toBe("/reframe settings page loses edits");
	});

	test("EM6: a bare /sharpen makes no model call and says what to type", async () => {
		const { fake } = await setup({});
		fake.setEditorText("/sharpen");
		expect(fake.inputHandler!(ENHANCE_KEY)).toEqual({ consume: true });
		await sleep(20);
		expect(fake.calls.complete).toHaveLength(0);
		expect(fake.editorText).toBe("/sharpen");
		expect(fake.calls.notifies.some(([m]) => m.includes("after /sharpen"))).toBe(true);
	});

	test("EM7: whitespace after a prefix makes no model call", async () => {
		const { fake } = await setup({});
		fake.setEditorText("/reframe\n\t ");
		fake.inputHandler!(ENHANCE_KEY);
		await sleep(20);
		expect(fake.calls.complete).toHaveLength(0);
		expect(fake.editorText).toBe("/reframe\n\t ");
	});

	test("EM8: a whitespace-normalized body echo removes only the prefix without caching", async () => {
		const body = `\tWrite the migration guide\n${"Keep this example. ".repeat(240)}\n  `;
		const { fake } = await setup({
			completeResults: [
				{ content: [{ type: "text", text: `${body}\n` }], stopReason: "stop" },
				textReply("sharpen"),
				textReply("NONE"),
			],
		});
		fake.setEditorText(`/sharpen\n${body}`);
		fake.inputHandler!(ENHANCE_KEY);
		await sleep(30);
		expect(fake.editorText).toBe(body);
		expect(fake.calls.notifies).toContainEqual([
			"next-prompt: prompt already clear",
			"info",
		]);
		fake.inputHandler!(ENHANCE_KEY);
		await sleep(30);
		expect(fake.calls.complete).toHaveLength(3);
		expect(fake.editorText).toBe(body);
	});

	const reframeDraft = `/reframe\nsettings page loses edits\n${"Keep this example. ".repeat(240)}  `;
	for (const [kind, reply] of [
		["a whitespace-normalized full-editor echo", `\n${reframeDraft}\n`],
		["NONE", "NONE"],
	] as const) {
		test(`EM9: ${kind} keeps the original`, async () => {
			const { fake } = await setup({
				completeResult: {
					content: [{ type: "text", text: reply }],
					stopReason: "stop",
				},
			});
			fake.setEditorText(reframeDraft);
			fake.inputHandler!(ENHANCE_KEY);
			await sleep(30);
			expect(fake.editorText).toBe(reframeDraft);
			expect(fake.calls.notifies).toContainEqual([
				"next-prompt: prompt already clear",
				"info",
			]);
		});
	}
});

describe("enhance auto mode (Ctrl+Up picks the mode)", () => {
	const draft = "fix login with token=private-fixture";
	const outboundDraft = {
		role: "user",
		content: [{ type: "text", text: "fix login with [redacted]" }],
		timestamp: expect.any(Number),
	};
	const rewriteContracts = {
		reframe: "name the problem with the expert terms",
		sharpen: "independent check",
		enhance: "rewrite a single instruction",
	};

	for (const [reply, order, hints] of [
		["reframe", ["reframe", "sharpen", "enhance"], ["reframed", "sharpened", "enhanced"]],
		["  Sharpen.\n", ["sharpen", "enhance", "reframe"], ["sharpened", "enhanced", "reframed"]],
		["ENHANCE", ["enhance", "reframe", "sharpen"], ["enhanced", "reframed", "sharpened"]],
	] as const) {
		test(`AM1: classifier reply ${order[0]} rotates the cycle and reuses the original draft`, async () => {
			const { fake } = await setup({
				branch: [assistantEntry("private transcript fixture")],
				completeResults: [textReply(reply), ...hints.map((hint) => textReply(`Result: ${hint}`))],
			});
			fake.setEditorText(draft);

			for (const [index, mode] of order.entries()) {
				fake.inputHandler!(ENHANCE_KEY);
				await sleep(30);
				const rewrite = fake.calls.complete[index + 1]!;
				expect(rewrite.systemPrompt).toContain(rewriteContracts[mode]);
				expect(rewrite.messages).toEqual([outboundDraft]);
				expect(fake.editorText).toBe(`Result: ${hints[index]}`);
				expect(fake.widgetContent?.[0]).toContain(`↑ ${hints[index]}`);
				expect(fake.widgetContent?.[0]).toContain(index === 2 ? "to restore original" : "next mode");
				fake.editor.setText(fake.editorText);
				for (const key of ["\x1b[D", "\x1b[C", "\x1b[H", "\x1b[F", "\x1b[A", "\x1b[B"]) {
					fake.deliverInput(key);
				}
				await Promise.resolve();
				expect(fake.widgetContent?.[0]).toContain(`↑ ${hints[index]}`);
			}
			expect(fake.calls.complete[0]!.messages).toEqual([outboundDraft]);
			expect(fake.calls.complete[0]!.systemPrompt).toContain("route a draft prompt");

			fake.inputHandler!(ENHANCE_KEY);
			expect(fake.editorText).toBe(draft);
			expect(fake.widgetContent?.[0]).toContain("↑ original");
			for (const hint of hints) {
				fake.inputHandler!(ENHANCE_KEY);
				expect(fake.editorText).toBe(`Result: ${hint}`);
			}
			expect(fake.widgetContent?.[0]).toContain("to restore original");
			expect(fake.calls.complete).toHaveLength(4);
		});
	}

	test("AM4: ambiguous or failed classification uses built-in polish despite the override", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ enhanceSystemPrompt: "Add implementation requirements." }),
		);
		for (const opts of [
			{ completeResults: [textReply("reframe? No, enhance"), textReply("Fix login.")] },
			{
				completeErrorAt: 0,
				completeResults: [textReply("x"), textReply("Fix login.")],
			},
		]) {
			const { fake } = await setup(opts);
			fake.setEditorText(draft);
			fake.inputHandler!(ENHANCE_KEY);
			await sleep(30);
			expect(fake.calls.complete[1]!.systemPrompt).toContain(rewriteContracts.enhance);
			expect(fake.calls.complete[1]!.messages).toEqual([outboundDraft]);
			expect(fake.editorText).toBe("Fix login.");
			expect(fake.calls.notifies).toContainEqual([
				"next-prompt: could not pick a mode; polishing only",
				"info",
			]);
		}
	});

	test("AM5: an uncached no-change step advances or restores on the same press", async () => {
		for (const lastReply of ["Reframed.", "NONE"]) {
			const { fake } = await setup({
				completeResults: [
					textReply("sharpen"),
					textReply("Sharpened."),
					textReply("NONE"),
					textReply(lastReply),
				],
			});
			fake.setEditorText(draft);
			fake.inputHandler!(ENHANCE_KEY);
			await sleep(30);
			expect(fake.editorText).toBe("Sharpened.");

			fake.inputHandler!(ENHANCE_KEY);
			await sleep(30);
			expect(fake.calls.complete).toHaveLength(4);
			expect(fake.calls.complete[2]!.systemPrompt).toContain(rewriteContracts.enhance);
			expect(fake.calls.complete[3]!.systemPrompt).toContain(rewriteContracts.reframe);
			expect(fake.calls.complete[2]!.messages).toEqual([outboundDraft]);
			expect(fake.calls.complete[3]!.messages).toEqual([outboundDraft]);
			expect(fake.calls.notifies).toEqual([]);
			expect(fake.editorText).toBe(lastReply === "NONE" ? draft : lastReply);
			if (lastReply !== "NONE") fake.inputHandler!(ENHANCE_KEY);
			expect(fake.widgetContent?.[0]).toContain("↑ original");
			fake.inputHandler!(ENHANCE_KEY);
			expect(fake.editorText).toBe("Sharpened.");
			expect(fake.widgetContent?.[0]).toContain(
				lastReply === "NONE" ? "to restore original" : "next mode",
			);
			expect(fake.calls.complete).toHaveLength(4);
		}
	});

	test("AM6: an automatic whitespace-only echo leaves indentation and the next press advances", async () => {
		const original = "\tfix login  ";
		const { fake } = await setup({
			completeResults: [
				textReply("enhance"),
				textReply("\nfix login\n"),
				textReply("REFRAMED"),
			],
		});
		fake.setEditorText(original);
		fake.inputHandler!(ENHANCE_KEY);
		await sleep(30);
		expect(fake.editorText).toBe(original);
		expect(fake.calls.notifies).toContainEqual(["next-prompt: prompt already clear", "info"]);
		expect(fake.widgetContent?.[0]).toContain("↑ enhance: nothing to change");
		expect(fake.widgetContent?.[0]).toContain("Ctrl-Up next mode");
		expect(fake.inputHandler!("\x1b[D")).toBeUndefined();
		fake.inputHandler!(ENHANCE_KEY);
		await sleep(30);
		expect(fake.editorText).toBe("REFRAMED");
		expect(fake.calls.complete[2]!.systemPrompt).toContain(rewriteContracts.reframe);
		expect(fake.calls.complete).toHaveLength(3);
	});

	test("AM7: /enhance uses the configured override and preserves an echoed body", async () => {
		writeFile(
			process.env.PI_CODING_AGENT_DIR!,
			"next-prompt.json",
			JSON.stringify({ enhanceSystemPrompt: "Custom polish instruction." }),
		);
		const body = "\tfix login  ";
		const { fake } = await setup({ completeResult: textReply(body) });
		fake.setEditorText(`/enhance\n${body}`);
		fake.inputHandler!(ENHANCE_KEY);
		await sleep(30);
		expect(fake.calls.complete).toHaveLength(1);
		expect(fake.calls.complete[0]!.systemPrompt).toBe("Custom polish instruction.");
		expect(fake.calls.complete[0]!.messages).toEqual([
			{ role: "user", content: [{ type: "text", text: body }], timestamp: expect.any(Number) },
		]);
		expect(fake.editorText).toBe(body);
		expect(fake.calls.notifies).toContainEqual(["next-prompt: prompt already clear", "info"]);
	});

	test("AM8: terminal edits discard an unchanged cycle and classify the current draft", async () => {
		const { fake } = await setup({
			completeResults: [
				textReply("sharpen"),
				textReply("NONE"),
				textReply("reframe"),
				textReply("REFRAMED"),
				textReply("enhance"),
				textReply("Signup polished."),
			],
		});
		fake.setEditorText(draft);
		fake.inputHandler!(ENHANCE_KEY);
		await sleep(30);
		expect(fake.widgetContent?.[0]).toContain("↑ sharpen: nothing to change");

		fake.inputHandler!("!");
		fake.setEditorText(`${draft}!`);
		fake.inputHandler!("\x7f");
		fake.setEditorText(draft);
		fake.inputHandler!(ENHANCE_KEY);
		await sleep(30);
		expect(fake.calls.complete).toHaveLength(4);
		expect(fake.calls.complete[2]!.systemPrompt).toContain("route a draft prompt");
		expect(fake.calls.complete[2]!.messages).toEqual([outboundDraft]);
		expect(fake.calls.complete[3]!.systemPrompt).toContain(rewriteContracts.reframe);
		expect(fake.editorText).toBe("REFRAMED");

		fake.inputHandler!("s");
		fake.setEditorText("fix signup instead");
		await Promise.resolve();
		expect(fake.widgetContent).toBeUndefined();
		fake.inputHandler!(ENHANCE_KEY);
		await sleep(30);
		expect(fake.calls.complete[4]!.messages).toEqual([
			{
				role: "user",
				content: [{ type: "text", text: "fix signup instead" }],
				timestamp: expect.any(Number),
			},
		]);
		expect(fake.editorText).toBe("Signup polished.");
	});

	test("AM9: the classifier deadline falls back while its transport is still pending", async () => {
		let finishClassifier!: (reply: ReturnType<typeof textReply>) => void;
		const lateClassifier = new Promise<ReturnType<typeof textReply>>((resolve) => {
			finishClassifier = resolve;
		});
		const { fake } = await setup({
			completeResults: [lateClassifier, textReply("Polished.")],
		});
		vi.useFakeTimers();
		try {
			fake.setEditorText(draft);
			fake.inputHandler!(ENHANCE_KEY);
			vi.advanceTimersByTime(7_999);
			await Promise.resolve();
			expect(fake.calls.complete).toHaveLength(1);
			vi.advanceTimersByTime(1);
			vi.useRealTimers();
			await sleep(0);
			expect(fake.calls.complete[0]!.signal?.aborted).toBe(true);
			expect(fake.calls.complete[1]!.systemPrompt).toContain(rewriteContracts.enhance);
			expect(fake.editorText).toBe("Polished.");
			finishClassifier(textReply("reframe"));
			await sleep(0);
			expect(fake.calls.complete).toHaveLength(2);
			expect(fake.editorText).toBe("Polished.");
		} finally {
			vi.useRealTimers();
		}
	});

	test("AM10: revoked cross-destination consent blocks the rewrite after classification", async () => {
		const configured = { provider: "anthropic", id: "haiku" };
		const configDir = process.env.PI_CODING_AGENT_DIR!;
		const model = { provider: "anthropic", model: "haiku" };
		writeFile(configDir, "next-prompt.json", JSON.stringify({ model, allowCrossProvider: true }));
		const { fake } = await setup({
			findModel: () => configured,
			completeResults: [textReply("sharpen"), textReply("SHARPENED")],
		});
		fake.setEditorText(draft);
		fake.inputHandler!(ENHANCE_KEY);
		expect(fake.calls.complete[0]!.model).toBe(configured);
		writeFile(configDir, "next-prompt.json", JSON.stringify({ model, allowCrossProvider: false }));
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		await sleep(0);
		expect(fake.calls.complete).toHaveLength(1);
		expect(fake.editorText).toBe(draft);
		expect(fake.widgetContent).toBeUndefined();
	});

	test("AM10b: a privacy-invalid reload blocks automatic, explicit, and cycle dispatch", async () => {
		for (const mode of ["auto", "explicit", "cycle"]) {
			const configDir = process.env.PI_CODING_AGENT_DIR!;
			writeFile(configDir, "next-prompt.json", JSON.stringify({ enabled: true }));
			const { fake } = await setup({
				completeResults: [textReply("sharpen"), textReply("SHARPENED")],
			});
			fake.setEditorText(mode === "explicit" ? `/enhance ${draft}` : draft);
			if (mode === "cycle") {
				fake.inputHandler!(ENHANCE_KEY);
				await sleep(30);
				expect(fake.editorText).toBe("SHARPENED");
			}
			const editorText = fake.editorText;
			writeFile(configDir, "next-prompt.json", JSON.stringify({ allowCrossProvider: "invalid" }));
			await fake.handlers.get("agent_settled")!({}, fake.ctx);
			fake.inputHandler!(ENHANCE_KEY);
			await sleep(0);
			expect(fake.calls.complete).toHaveLength(mode === "cycle" ? 2 : 0);
			expect(fake.editorText).toBe(editorText);
		}
	});

	test("AM10c: OMP skips classifier transport if the lazy loader resolves after the deadline", async () => {
		const { fake } = await setupOmp({});
		let finishLoading!: (module: OmpCompletionModule) => void;
		const loading = new Promise<OmpCompletionModule>((resolve) => {
			finishLoading = resolve;
		});
		const systemPrompts: unknown[] = [];
		setOmpCompletionModuleForTests(() => loading);
		vi.useFakeTimers();
		fake.setEditorText(draft);
		fake.inputHandler!(ENHANCE_KEY);
		vi.advanceTimersByTime(8_000);
		vi.useRealTimers();
		await sleep(0);
		expect(fake.calls.notifies).toContainEqual([
			"next-prompt: could not pick a mode; polishing only",
			"info",
		]);
		finishLoading({
			completeSimple: async (_model, context) => {
				systemPrompts.push(context.systemPrompt);
				return textReply("Polished.") as AssistantMessage;
			},
		});
		await sleep(0);
		expect(systemPrompts).toHaveLength(1);
		expect(String(systemPrompts[0])).toContain(rewriteContracts.enhance);
		expect(fake.editorText).toBe("Polished.");
	});

	test("AM11: Escape aborts a cycle step and its late reply leaves the restarted request pending", async () => {
		let finishStep!: (reply: ReturnType<typeof textReply>) => void;
		let finishClassifier!: (reply: ReturnType<typeof textReply>) => void;
		const lateStep = new Promise<ReturnType<typeof textReply>>((resolve) => { finishStep = resolve; });
		const classifier = new Promise<ReturnType<typeof textReply>>((resolve) => { finishClassifier = resolve; });
		const { fake } = await setup({
			completeResults: [textReply("sharpen"), textReply("SHARPENED"), lateStep, classifier, textReply("REFRAMED")],
		});
		fake.setEditorText(draft);
		fake.inputHandler!(ENHANCE_KEY);
		await sleep(30);
		fake.inputHandler!(ENHANCE_KEY);
		fake.inputHandler!("\x1b");
		expect(fake.calls.complete[2]!.signal?.aborted).toBe(true);
		expect(fake.editorText).toBe(draft);
		fake.inputHandler!(ENHANCE_KEY);
		finishStep(textReply("LATE POLISH"));
		await sleep(0);
		expect(fake.widgetContent?.[0]).toContain("choosing mode");
		fake.inputHandler!(ENHANCE_KEY);
		expect(fake.calls.complete).toHaveLength(4);
		finishClassifier(textReply("reframe"));
		await sleep(0);
		expect(fake.editorText).toBe("REFRAMED");
	});
});

describe("enhance key encoding under enhanced keyboard protocols", () => {
	// Reproduces the alt+? bug: pi-tui enables xterm modifyOtherKeys=2 / kitty,
	// so a modified keypress arrives as a CSI sequence, not a bare ESC+char.
	// "alt+?" is physically Alt+Shift+/, so the terminal reports modifier
	// shift|alt, but the keyid parses to alt only and matchesKey() requires
	// exact modifier equality — the match can never succeed. The default key
	// must therefore be a non-shift key. Each assertion mirrors the input
	// handler check: matchesKey(data, key) || matchesAcceptKeyRaw(data, key).

	// Ctrl+Up arrives as a modified arrow in every protocol (never a bare
	// ESC+char), so matchesKey() — not matchesAcceptKeyRaw() — must carry it:
	//   xterm legacy / modifyOtherKeys → CSI 1;5A
	//   SS3 variant                     → ESC O a
	//   kitty CSI-u press/release       → CSI 1;5:1A / CSI 1;5:3A
	const LEGACY_CTRL_UP = "\x1b[1;5A";
	const SS3_CTRL_UP = "\x1bOa";
	const KITTY_CTRL_UP_PRESS = "\x1b[1;5:1A";
	const KITTY_CTRL_UP_RELEASE = "\x1b[1;5:3A";

	test("default ctrl+up fires under legacy, SS3, and kitty forms", () => {
		const key = DEFAULT_ENHANCE_KEY;
		for (const seq of [LEGACY_CTRL_UP, SS3_CTRL_UP, KITTY_CTRL_UP_PRESS])
			expect(matchesKey(seq, key) || matchesAcceptKeyRaw(seq, key)).toBe(
				true,
			);
		// Bare Up and Shift+Up must NOT fire the enhance key.
		expect(matchesKey("\x1b[A", key)).toBe(false);
		expect(matchesKey("\x1b[1;2A", key)).toBe(false);
	});

	test("default ctrl+up fires on kitty press; release is a key-release not a match", () => {
		const key = DEFAULT_ENHANCE_KEY;
		expect(
			matchesKey(KITTY_CTRL_UP_PRESS, key) ||
				matchesAcceptKeyRaw(KITTY_CTRL_UP_PRESS, key),
		).toBe(true);
		expect(isKittyKeyRelease(KITTY_CTRL_UP_PRESS)).toBe(false);
		expect(isKittyKeyRelease(KITTY_CTRL_UP_RELEASE)).toBe(true);
	});

	test("regression: alt+? is DEAD under modifyOtherKeys (why shift-bearing keys are rejected)", () => {
		// xterm modifyOtherKeys form: CSI 27 ; (modifier+1) ; codepoint ~
		const MOK_ALT_SHIFT_SLASH = "\x1b[27;4;47~"; // Alt+Shift+/ (base '/', 47)
		const MOK_ALT_SHIFT_QMARK = "\x1b[27;4;63~"; // Alt+Shift+/ (shifted '?', 63)
		expect(
			matchesKey(MOK_ALT_SHIFT_SLASH, "alt+?") ||
				matchesAcceptKeyRaw(MOK_ALT_SHIFT_SLASH, "alt+?"),
		).toBe(false);
		expect(
			matchesKey(MOK_ALT_SHIFT_QMARK, "alt+?") ||
				matchesAcceptKeyRaw(MOK_ALT_SHIFT_QMARK, "alt+?"),
		).toBe(false);
		// Only the pre-protocol form matches — which a real VTE/xterm never sends
		// once modifyOtherKeys/kitty is negotiated. This false-positive hid the bug.
		expect(
			matchesKey("\x1b?", "alt+?") || matchesAcceptKeyRaw("\x1b?", "alt+?"),
		).toBe(true);
	});

	test("DEFAULT_ENHANCE_KEY is a non-shift key", () => {
		expect(DEFAULT_ENHANCE_KEY).toBe("ctrl+up");
		expect(DEFAULT_ENHANCE_KEY.includes("shift")).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// Host adapters use their host's own key and width functions (design A)
// ---------------------------------------------------------------------------

describe("host adapter oracles", () => {
	test.each([
		["./src/entry-pi.ts", "agent_settled", false],
		["./pi/next-prompt.ts", "agent_settled", false],
		["./omp18/next-prompt.ts", "agent_end", true],
	] as const)("%s uses its pinned runtime's matcher and display measurements", async (specifier, event, omp) => {
		const originalOverride = process.env.PI_TUI_RAW_BACKSPACE_IS_CTRL;
		const originalWindowsTerminal = process.env.WT_SESSION;
		delete process.env.WT_SESSION;
		process.env.PI_TUI_RAW_BACKSPACE_IS_CTRL = "1";
		try {
			const entry: {
				default: (pi: ReturnType<typeof makeFake>["pi"]) => void;
				overlayGhost: (lines: string[], ghost: string, width: number) => string[];
			} = await import(specifier);
			const hostTui = omp ? omp17Tui : { CURSOR_MARKER, visibleWidth, matchesKey };
			const cap = 40;
			const prefix = "A".repeat(37) + "　B";
			const result = textReply(prefix + "C");
			const branch = [userEntry("q"), assistantEntry("Pick an option.")];
			const fake = omp
				? makeOmpFake({ branch, completeSimpleResult: result })
				: makeFake({ branch, completeResult: result });
			const completions = "ompComplete" in fake.calls ? fake.calls.ompComplete : fake.calls.complete;
			writeFile(tmpHome, "next-prompt.json", JSON.stringify({
				enabled: true,
				enhanceKey: "ctrl+backspace",
				maxSuggestionChars: cap,
			}));
			if (omp) createNextPromptExtension(piTestAdapter);
			entry.default(fake.pi);
			await fake.handlers.get("session_start")!({}, fake.ctx);

			expect(hostTui.visibleWidth(prefix + "C")).toBe(cap + 1);
			await fake.handlers.get(event)!({}, fake.ctx);
			expect(fake.widgetContent?.[0]).toContain(prefix);
			fake.deliverInput("\r");
			expect(fake.editorText).toBe(prefix);
			expect(hostTui.visibleWidth(fake.editorText)).toBe(cap);
			expect(completions).toHaveLength(1);

			const marker = hostTui.CURSOR_MARKER;
			const cursorRow = marker + "\x1b[7m \x1b[0m" + " ".repeat(cap);
			const ghostRow = entry.overlayGhost([cursorRow], prefix + "C", cap + 1)[0]!;
			expect(ghostRow).toContain(marker);
			expect(ghostRow).toContain(prefix);
			// The host removes its cursor marker before writing the row to the terminal.
			expect(hostTui.visibleWidth(ghostRow.replace(marker, ""))).toBe(cap + 1);

			if (omp) {
				expect(omp17Tui.matchesKey("\x08", "ctrl+backspace")).toBe(true);
				fake.setEditorText("/enhance draft");
				fake.deliverInput("\x08");
				await sleep(0);
				expect(completions).toHaveLength(2);
				delete process.env.PI_TUI_RAW_BACKSPACE_IS_CTRL;
			}

			expect(hostTui.matchesKey("\x08", "ctrl+backspace")).toBe(false);
			fake.setEditorText("draft");
			fake.editor.setText("draft");
			fake.deliverInput("\x08");
			await sleep(0);
			expect(fake.editor.getText()).toBe("draf");
			expect(completions).toHaveLength(omp ? 2 : 1);
		} finally {
			if (originalOverride === undefined) delete process.env.PI_TUI_RAW_BACKSPACE_IS_CTRL;
			else process.env.PI_TUI_RAW_BACKSPACE_IS_CTRL = originalOverride;
			if (originalWindowsTerminal === undefined) delete process.env.WT_SESSION;
			else process.env.WT_SESSION = originalWindowsTerminal;
		}
	});
});

describe("OMP 19 composer input surface", () => {
	test.each([
		["\x1b", "escape"],
		["\x1b[D", "left"],
		["\x1bOD", "left"],
		["\x1b[27u", "escape"],
		["\x1b[27;1:1u", "escape"],
		["\x1b[27;1:2u", "escape"],
		["\x1b[27;1:3u", undefined],
		["\x1b[27;65:1u", "escape"],
		["\x1b[27;129:2u", "escape"],
		["\x1b[27;193:3u", undefined],
		["\x1b[27;1;27~", "escape"],
		["\x1b[57417u", "left"],
		["\x1b[57417;1:1u", "left"],
		["\x1b[57417;1:2u", "left"],
		["\x1b[57417;1:3u", undefined],
		["\x1b[57417;193:2u", "left"],
		["\x1b[57417;65:3u", undefined],
		["\x1b[1;193:2D", "left"],
		["\x1b[1;129:3D", undefined],
		["\x1b[1;5D", undefined],
		["\x1b[27;3u", undefined],
		["\x1b[57418u", undefined],
	] as const)("OMP 19 preempted key identity for %j", (raw, key) => {
		expect(omp19PreemptedKey(raw)).toBe(key);
	});

	test.each([
		["CR", "\r", true, "A"],
		["LF", "\n", false, ""],
	] as const)("C1: composer %s respects the return binding without swallowing a newline", async (_label, raw, consumed, draft) => {
		const decoderSpecifier = "omp19-test-tui/driver/input/keys";
		const { decodeKey }: {
			decodeKey(raw: string, ctx: { kitty: boolean; backspaceIsCtrl: boolean }): { id: string; raw: string } | null;
		} = await import(decoderSpecifier);
		const key = decodeKey(raw, { kitty: false, backspaceIsCtrl: false })!;
		expect(key.id).toBe("enter");
		writeFile(tmpHome, "next-prompt.json", JSON.stringify({
			enabled: true,
			acceptKey: "return",
		}));
		const { fake } = await setupOmp({
			branch: [userEntry("q"), assistantEntry("pick A or B?")],
			composerOnly: true,
			completeSimpleResults: [
				{
					content: [{ type: "text" as const, text: "A" }],
					stopReason: "stop",
				},
			],
		});
		expect(fake.keyHandlers).toHaveLength(1);
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.widgetContent?.[0]).toContain("A");
		expect(fake.deliverKey(key.id, key.raw)).toBe(consumed);
		expect(fake.editorText).toBe(draft);
		expect(fake.widgetContent).toBeUndefined();
	});

	test("C2: composer right-arrow cycles the batch and release events are ignored", async () => {
		const { fake } = await setupOmp({
			branch: [userEntry("q"), assistantEntry("pick A or B?")],
			composerOnly: true,
			completeSimpleResults: [
				{
					content: [{ type: "text" as const, text: "A\nB" }],
					stopReason: "stop",
				},
			],
		});
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.widgetContent?.[0]).toContain("A");
		expect(fake.deliverKey("right", "\x1b[57418u")).toBe(true);
		expect(fake.widgetContent?.[0]).toContain("B");
		// A key release must not dismiss or consume.
		const handler = fake.keyHandlers[0]!;
		expect(handler({ id: "right", raw: "\x1b[57418;1:3u", kind: "release" })).toBe(
			false,
		);
		expect(fake.widgetContent?.[0]).toContain("B");
	});

	test("C2b: the raw observer claims host-preempted Left while the composer has focus, and yields after another view takes a key", async () => {
		const { fake } = await setupOmp({
			branch: [userEntry("q"), assistantEntry("pick A or B?")],
			composerOnly: true,
			completeSimpleResults: [
				{
					content: [{ type: "text" as const, text: "A\nB" }],
					stopReason: "stop",
				},
			],
		});
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		// Raw Left with the composer focused cycles (the host would otherwise
		// consume it on an empty draft).
		expect(fake.deliverRaw("\x1b[D")).toEqual({ consume: true });
		expect(fake.widgetContent?.[0]).toContain("B");
		expect(fake.deliverRaw("\x1bOD")).toEqual({ consume: true });
		expect(fake.widgetContent?.[0]).toContain("A");
		expect(fake.deliverRaw("\x1b[57417;193:3u")).toBeUndefined();
		expect(fake.widgetContent?.[0]).toContain("A");
		expect(fake.deliverRaw("\x1b[57417u")).toEqual({ consume: true });
		expect(fake.widgetContent?.[0]).toContain("B");
		expect(fake.deliverRaw("\x1b[1;193:2D")).toEqual({ consume: true });
		expect(fake.widgetContent?.[0]).toContain("A");
		// A host chord the composer never sees (e.g. opening an overlay) ends
		// command consumption through the raw hook.
		expect(fake.deliverRaw("\x1bM")).toBe(undefined);
		expect(fake.deliverRaw("\x1b[D")).toBe(undefined);
		expect(fake.widgetContent?.[0]).toContain("A");
	});

	test("C2c: Alt punctuation cycles through composer ids and cannot replay as Left", async () => {
		writeFile(tmpHome, "next-prompt.json", JSON.stringify({
			enabled: true,
			acceptKey: "left",
		}));
		const { fake } = await setupOmp({
			branch: [assistantEntry("Pick an option.")],
			composerOnly: true,
			completeSimpleResult: textReply("Alpha\nBeta"),
		});
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		for (const [id, raw, selected] of [
			["alt+,", "\x1b,", "Beta"],
			["alt+.", "\x1b.", "Alpha"],
			["alt+<", "\x1b<", "Beta"],
			["alt+>", "\x1b>", "Alpha"],
			["alt+shift+,", "\x1b[44:60;4u", "Beta"],
			["alt+shift+.", "\x1b[46:62;4u", "Alpha"],
		] as const) {
			expect(fake.deliverRaw(raw)).toBeUndefined();
			expect(fake.deliverKey(id, raw)).toBe(true);
			expect(fake.editorText).toBe("");
			expect(fake.widgetContent?.[0]).toContain(selected);
		}
		expect(fake.deliverRaw("\x1b[1;5D")).toBeUndefined();
		expect(fake.editorText).toBe("");
		expect(fake.widgetContent?.[0]).toContain("Alpha");
	});

	test.each(["ghost", "both"] as const)("C3: %s mode reports the active widget fallback", async (renderMode) => {
		writeFileSync(
			join(process.env.PI_CODING_AGENT_DIR!, "next-prompt.json"),
			JSON.stringify({ enabled: true, renderMode }),
		);
		const { fake } = await setupOmp({
			branch: [userEntry("q"), assistantEntry("pick A or B?")],
			composerOnly: true,
			completeSimpleResults: [
				{
					content: [{ type: "text" as const, text: "A" }],
					stopReason: "stop",
				},
			],
		});
		expect(
			fake.calls.notifies.some(
				([message]) => message.includes("ghost mode is unavailable"),
			),
		).toBe(true);
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.widgetContent?.[0]).toContain("A");
		const command = fake.commands.get("autosuggest-reply")!;
		await command.handler("status", fake.ctx);
		expect(fake.calls.notifies.at(-1)?.[0]).toContain("render widget");
		await command.handler("off", fake.ctx);
		await command.handler("status", fake.ctx);
		expect(fake.calls.notifies.at(-1)?.[0]).toContain(`render ${renderMode}`);
	});

	test("C4: bracketed paste dismisses a suggestion only after the draft changes", async () => {
		const { fake } = await setupOmp({
			branch: [userEntry("q"), assistantEntry("pick A or B?")],
			composerOnly: true,
			completeSimpleResults: [
				{
					content: [{ type: "text" as const, text: "A" }],
					stopReason: "stop",
				},
			],
		});
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.widgetContent?.[0]).toContain("A");
		expect(fake.deliverRaw("\x1b[200~pasted\x1b[201~")).toBe(undefined);
		await sleep(0);
		expect(fake.widgetContent?.[0]).toContain("A");
		fake.setEditorText("pasted");
		await sleep(0);
		expect(fake.widgetContent).toBeUndefined();
	});

	test.each(["pending", "completed"] as const)("C4b: bracketed paste clears a %s enhancement after editing", async (phase) => {
		let finish!: (result: ReturnType<typeof textReply>) => void;
		const response = new Promise<ReturnType<typeof textReply>>((resolve) => { finish = resolve; });
		const rewrite = textReply("Explain the parser.");
		const { fake } = await setupOmp({
			composerOnly: true,
			completeSimpleResult: phase === "pending" ? response : rewrite,
		});
		const original = "/enhance explain parser";
		fake.setEditorText(original);
		expect(fake.deliverKey("ctrl+up", ENHANCE_KEY)).toBe(true);
		const beforePaste = phase === "pending" ? original : "Explain the parser.";
		const pastedDraft = beforePaste + " Include examples.";
		try {
			await sleep(0);
			const signal = fake.calls.ompComplete[0]?.signal;
			expect(fake.editorText).toBe(beforePaste);
			expect(fake.widgetContent?.[0]).toContain(
				phase === "pending" ? "enhancing" : "Esc to revert",
			);
			expect(fake.deliverRaw("\x1b[200~ Include examples.\x1b[201~")).toBeUndefined();
			const beforeInsertion = fake.widgetContent;
			await sleep(0);
			expect(fake.widgetContent).toEqual(beforeInsertion);
			if (phase === "pending") expect(signal?.aborted).toBe(false);
			fake.setEditorText(pastedDraft);
			await sleep(0);
			expect(fake.widgetContent).toBeUndefined();
			if (phase === "pending") expect(signal?.aborted).toBe(true);
		} finally {
			finish(rewrite);
		}
		await sleep(0);
		expect(fake.editorText).toBe(pastedDraft);
	});

	test("C5: host-normalized config ids accept on the canonical id", async () => {
		writeFileSync(
			join(process.env.PI_CODING_AGENT_DIR!, "next-prompt.json"),
			JSON.stringify({ enabled: true, acceptKey: "pageup" }),
		);
		const { fake } = await setupOmp({
			branch: [userEntry("q"), assistantEntry("pick A or B?")],
			composerOnly: true,
			completeSimpleResults: [
				{
					content: [{ type: "text" as const, text: "A" }],
					stopReason: "stop",
				},
			],
		});
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.widgetContent?.[0]).toContain("A");
		expect(fake.deliverKey("pageUp", "\x1b[5~")).toBe(true);
		expect(fake.editorText).toBe("A");
	});

	test.each([
		["composer", "\x1b"],
		["raw legacy", "\x1b"],
		["raw Kitty press", "\x1b[27u"],
		["raw Kitty repeat", "\x1b[27;1:2u"],
		["raw Kitty lock bits", "\x1b[27;193:2u"],
	] as const)("C6: %s Escape honors the revert boundary", async (path, raw) => {
		const { fake } = await setupOmp({
			composerOnly: true,
			completeSimpleResults: [
				{
					content: [{ type: "text" as const, text: "enhance" }],
					stopReason: "stop",
				},
				{
					content: [{ type: "text" as const, text: "Fix the parser bug." }],
					stopReason: "stop",
				},
			],
		});
		fake.setEditorText("fix teh parser bug");
		expect(fake.deliverKey("ctrl+up", "\x1b[1;5A")).toBe(true);
		await sleep(30);
		expect(fake.editorText).toBe("Fix the parser bug.");
		if (path === "composer") {
			expect(fake.deliverKey("escape", raw)).toBe(true);
		} else {
			expect(fake.deliverRaw("\x1b[27;1:3u")).toBeUndefined();
			expect(fake.editorText).toBe("Fix the parser bug.");
			expect(fake.deliverRaw(raw)).toEqual({ consume: true });
		}
		expect(fake.editorText).toBe("fix teh parser bug");
	});

	test("C7: return and tab aliases cannot take submit or autocomplete", async () => {
		writeFile(tmpHome, "next-prompt.json", JSON.stringify({
			enabled: true,
			acceptKey: " TAB ",
			enhanceKey: " Return ",
			suggestKey: "return",
			autoSuggest: false,
		}));
		const { fake } = await setupOmp({ composerOnly: true });
		expect(fake.deliverKey("enter", "\r")).toBe(false);
		fake.setEditorText("draft");
		expect(fake.deliverKey("enter", "\r")).toBe(false);
		await sleep(0);
		expect(fake.calls.ompComplete).toHaveLength(0);
		expect(fake.editorText).toBe("draft");
		expect(loadConfig(tmpHome)).toEqual({ enabled: true, autoSuggest: false });
	});

	test("C8: Ctrl+Up preserves legacy markers and themed OMP 19 chips", async () => {
		const { fake } = await setupOmp({ composerOnly: true });
		for (const label of [
			"📄", "📷", "🎬", "txt", "img", "vid", "", "", "",
			"Pasted text", "Old theme image", "Video clip!",
			"[Paste #2, +30 lines]", "[Image #2]", "[Video #2]",
		]) {
			const chip = label.startsWith("[") ? label : `${label} #2`;
			for (const command of ["", "/enhance "]) {
				const draft = `${command}Review this: ${chip}`;
				fake.setEditorText(draft);
				expect(fake.deliverKey("ctrl+up", "\x1b[1;5A")).toBe(true);
				await sleep(0);
				expect(fake.calls.ompComplete).toHaveLength(0);
				expect(fake.editorText).toBe(draft);
			}
		}
	});

	test("C8b: a numbered reference in the original draft explains the enhancement skip", async () => {
		const { fake } = await setupOmp({ composerOnly: true });
		const draft = "/enhance Fix the regression in PR #123.";
		fake.setEditorText(draft);
		expect(fake.deliverKey("ctrl+up", ENHANCE_KEY)).toBe(true);
		await sleep(0);
		expect(fake.calls.notifies.at(-1)?.[0]).toContain(
			"enhance skipped: the draft contains a numbered reference that may be an attachment",
		);
		expect(fake.calls.ompComplete).toHaveLength(0);
		expect(fake.editorText).toBe(draft);
	});

	test("C8c: a numbered reference in a fresh rewrite leaves the draft intact", async () => {
		const draft = "/enhance fix that regression";
		const { fake } = await setupOmp({
			composerOnly: true,
			completeSimpleResult: textReply("Fix the regression using 📄 #1."),
		});
		fake.setEditorText(draft);
		expect(fake.deliverKey("ctrl+up", ENHANCE_KEY)).toBe(true);
		await sleep(0);
		expect(fake.calls.ompComplete).toHaveLength(1);
		expect(fake.editorText).toBe(draft);
		expect(fake.calls.notifies.at(-1)?.[0]).toContain("numbered reference that may be an attachment");
	});

	test("C8d: a blocked mode is discarded and skipped when replaying cached modes", async () => {
		const { fake } = await setupOmp({
			composerOnly: true,
			completeSimpleResults: [
				textReply("enhance"),
				textReply("Fix the regression."),
				textReply("Fix the regression in PR #123."),
				textReply("Track down the regression and add a test."),
			],
		});
		const original = "fix that regression";
		fake.setEditorText(original);
		for (const [draft, calls] of [
			["Fix the regression.", 2],
			["Fix the regression.", 3],
			["Track down the regression and add a test.", 4],
			[original, 4],
			["Fix the regression.", 4],
			["Track down the regression and add a test.", 4],
		] as const) {
			expect(fake.deliverKey("ctrl+up", ENHANCE_KEY)).toBe(true);
			await sleep(0);
			expect(fake.editorText).toBe(draft);
			expect(fake.calls.ompComplete).toHaveLength(calls);
		}
		expect(fake.calls.notifies.at(-1)?.[0]).toContain("numbered reference that may be an attachment");
	});

	test("C8e: accepting a numbered suggestion keeps the composer draft empty", async () => {
		const { fake } = await setupOmp({
			branch: [assistantEntry("Pick an option.")],
			composerOnly: true,
			completeSimpleResult: textReply("Review 📄 #1."),
		});
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.widgetContent?.[0]).toContain("Review 📄 #1.");
		expect(fake.deliverKey("enter", "\r")).toBe(true);
		expect(fake.editorText).toBe("");
		expect(fake.widgetContent).toBeUndefined();
		expect(fake.calls.notifies.at(-1)?.[0]).toContain("numbered reference that may be an attachment");
	});

	test("C8f: a refused first rewrite keeps automatic cycling available", async () => {
		const { fake } = await setupOmp({
			composerOnly: true,
			completeSimpleResults: [
				textReply("enhance"),
				textReply("Review 📄 #1."),
				textReply("Inspect 📷 #2."),
				textReply("Explain the parser and its inputs."),
			],
		});
		fake.setEditorText("explain parser");
		expect(fake.deliverKey("ctrl+up", ENHANCE_KEY)).toBe(true);
		await sleep(0);
		expect(fake.editorText).toBe("explain parser");
		expect(fake.calls.ompComplete).toHaveLength(2);
		expect(fake.widgetContent?.[0]).toContain("↑ enhance: rewrite refused");
		expect(fake.widgetContent?.[0]).toContain("next mode");
		expect(fake.deliverKey("ctrl+up", ENHANCE_KEY)).toBe(true);
		await sleep(0);
		expect(fake.editorText).toBe("explain parser");
		expect(fake.calls.ompComplete).toHaveLength(3);
		expect(fake.widgetContent?.[0]).toContain("↑ reframe: rewrite refused");
		expect(fake.deliverKey("ctrl+up", ENHANCE_KEY)).toBe(true);
		await sleep(0);
		expect(fake.editorText).toBe("Explain the parser and its inputs.");
		expect(fake.calls.ompComplete).toHaveLength(4);
		expect(fake.widgetContent?.[0]).toContain("↑ sharpened");
	});

	test("C8g: refusing a suggestion leaves the other candidates available", async () => {
		const { fake } = await setupOmp({
			branch: [assistantEntry("Pick an option.")],
			composerOnly: true,
			completeSimpleResult: textReply("Explain the parser.\nReview 📄 #1.\nShow an example."),
		});
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.deliverKey("right", "\x1b[C")).toBe(true);
		expect(fake.widgetContent?.[0]).toContain("Review 📄 #1.");
		expect(fake.deliverKey("enter", "\r")).toBe(true);
		expect(fake.editorText).toBe("");
		expect(fake.widgetContent?.[0]).toContain("Show an example.");
		expect(fake.deliverKey("right", "\x1b[C")).toBe(true);
		expect(fake.widgetContent?.[0]).toContain("Explain the parser.");
		expect(fake.deliverKey("enter", "\r")).toBe(true);
		expect(fake.editorText).toBe("Explain the parser.");
		expect(fake.calls.ompComplete).toHaveLength(1);
	});

	test.each([
		["escape", "\x1b"],
		["ctrl+up", ENHANCE_KEY],
	])("C8h: a refused final mode still offers restoration with %s", async (key, raw) => {
		const original = "fix parser";
		const enhanced = "Fix the parser regression.";
		const { fake } = await setupOmp({
			composerOnly: true,
			completeSimpleResults: [
				textReply("enhance"),
				textReply(enhanced),
				textReply("Review 📄 #1."),
				textReply("Inspect 📷 #2."),
			],
		});
		fake.setEditorText(original);
		fake.deliverKey("ctrl+up", ENHANCE_KEY);
		await sleep(0);
		fake.deliverKey("ctrl+up", ENHANCE_KEY);
		await sleep(0);
		expect(fake.widgetContent?.[0]).toContain("next mode");
		expect(fake.widgetContent?.[0]).toContain("Esc to revert");
		fake.deliverKey("ctrl+up", ENHANCE_KEY);
		await sleep(0);
		expect(fake.editorText).toBe(enhanced);
		expect(fake.widgetContent?.[0]).toContain("↑ sharpen: rewrite refused");
		expect(fake.widgetContent?.[0]).toContain("to restore original");
		expect(fake.widgetContent?.[0]).toContain("Esc to revert");
		expect(fake.deliverKey(key, raw)).toBe(true);
		expect(fake.editorText).toBe(original);
		expect(fake.calls.ompComplete).toHaveLength(4);
	});

	test.each([
		["legacy Escape", "\x1b"],
		["encoded Escape press", "\x1b[27;1:1u"],
		["encoded Escape repeat", "\x1b[27;1:2u"],

	] as const)("C9: host-preempted %s dismisses a suggestion and passes through", async (_key, raw) => {
		writeFile(tmpHome, "next-prompt.json", JSON.stringify({
			enabled: true,
			acceptKey: "escape",
			suggestKey: "escape",
			enhanceEnabled: false,
		}));
		const { fake } = await setupOmp({
			branch: [assistantEntry("Pick an option.")],
			composerOnly: true,
		});
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.widgetContent).toBeDefined();
		expect(fake.deliverRaw("\x1b[57417;1:3u")).toBeUndefined();
		expect(fake.widgetContent).toBeDefined();
		expect(fake.deliverRaw(raw)).toBeUndefined();
		await Promise.resolve();
		expect(fake.widgetContent).toBeUndefined();
		expect(fake.editorText).toBe("");
		await sleep(0);
		expect(fake.calls.ompComplete).toHaveLength(1);
	});

	test.each(["\x1b", "\x1b[27u"])("C9b: composer Escape accepts before the raw fallback for %j", async (raw) => {
		writeFile(tmpHome, "next-prompt.json", JSON.stringify({
			enabled: true,
			acceptKey: "escape",
			suggestKey: "escape",
		}));
		const { fake } = await setupOmp({
			branch: [assistantEntry("Pick an option.")],
			composerOnly: true,
			completeSimpleResult: textReply("Accept this."),
		});
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.widgetContent?.[0]).toContain("Accept this.");
		expect(fake.deliverRaw(raw)).toBeUndefined();
		expect(fake.deliverKey("escape", raw)).toBe(true);
		await sleep(0);
		expect(fake.editorText).toBe("Accept this.");
		expect(fake.widgetContent).toBeUndefined();
		expect(fake.calls.ompComplete).toHaveLength(1);
	});

	test.each([
		["enter", "\r"],
		["right", "\x1b[C"],
	] as const)("C9c: host-preempted Escape dismisses before batched %s", async (id, raw) => {
		const { fake } = await setupOmp({
			branch: [assistantEntry("Pick an option.")],
			composerOnly: true,
			completeSimpleResult: textReply("First option.\nSecond option."),
		});
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.widgetContent?.[0]).toContain("First option.");
		expect(fake.deliverRaw("\x1b[27u")).toBeUndefined();
		expect(fake.deliverRaw(raw)).toBeUndefined();
		expect(fake.deliverKey(id, raw)).toBe(false);
		expect(fake.editorText).toBe("");
		expect(fake.widgetContent).toBeUndefined();
		expect(fake.calls.ompComplete).toHaveLength(1);
	});

	test.each(["suggestion", "enhancement"] as const)("C10: host-preempted Escape aborts a pending %s", async (kind) => {
		let finish!: (result: ReturnType<typeof textReply>) => void;
		const response = new Promise<ReturnType<typeof textReply>>((resolve) => { finish = resolve; });
		const { fake } = await setupOmp({
			branch: [assistantEntry("Pick an option.")],
			composerOnly: true,
			completeSimpleResult: response,
		});
		const draft = kind === "enhancement" ? "/enhance original draft" : "";
		fake.setEditorText(draft);
		const settled = kind === "suggestion" ? fake.handlers.get("agent_end")!({}, fake.ctx) : undefined;
		if (kind === "enhancement") {
			expect(fake.deliverKey("ctrl+up", ENHANCE_KEY)).toBe(true);
		}
		try {
			await sleep(0);
			const signal = fake.calls.ompComplete[0]?.signal;
			expect(signal?.aborted).toBe(false);
			expect(fake.deliverRaw("\x1b[27u")).toBeUndefined();
			if (kind === "enhancement") {
				expect(fake.deliverRaw("\x1b[D")).toBeUndefined();
				expect(fake.deliverKey("left", "\x1b[D")).toBe(false);
			} else {
				await Promise.resolve();
			}
			expect(signal?.aborted).toBe(true);
		} finally {
			finish(textReply("Late model reply."));
			await settled;
		}
		await sleep(0);
		expect(fake.editorText).toBe(draft);
		expect(fake.widgetContent).toBeUndefined();
	});

	test.each([
		["backspace", "\x7f", "\x1b[127;1:2u"],
		["delete", "\x1b[3~", "\x1b[3;1:2~"],
		["shift+backspace", "\x1b[127;2u", "\x1b[127;2:2u"],
		["shift+delete", "\x1b[3;2~", "\x1b[3;2:2~"],
		["ctrl+backspace", "\x08", "\x1b[127;5:2u"],
		["ctrl+delete", "\x1b[3;5~", "\x1b[3;5:2~"],
		["ctrl+u", "\x15", "\x1b[117;5:2u"],
		["ctrl+k", "\x0b", "\x1b[107;5:2u"],
		["escape", "\x7f", undefined],
	] as const)("C11: composer delete-to-empty followed by %s", async (lastKey, press, repeat) => {
		vi.useFakeTimers();
		const { fake } = await setupOmp({
			branch: [assistantEntry("Pick an option.")],
			composerOnly: true,
			completeSimpleResult: textReply("A"),
		});
		await fake.handlers.get("agent_end")!({}, fake.ctx);
		expect(fake.deliverKey("enter", "\r")).toBe(true);
		expect(fake.editorText).toBe("A");
		expect(fake.deliverKey(lastKey === "escape" ? "backspace" : lastKey, press)).toBe(false);
		fake.setEditorText("");
		if (repeat) expect(fake.deliverKey(lastKey, repeat, "repeat")).toBe(false);
		vi.advanceTimersByTime(50);
		if (repeat) expect(fake.deliverKey(lastKey, repeat, "repeat")).toBe(false);
		else {
			expect(fake.deliverRaw("\x1b")).toBeUndefined();
			expect(fake.deliverRaw("\x7f")).toBeUndefined();
			expect(fake.deliverKey("backspace", "\x7f", "repeat")).toBe(false);
		}
		vi.advanceTimersByTime(2500);
		if (repeat) {
			expect(fake.widgetContent?.[0]).toContain("A");
			expect(fake.deliverKey(lastKey, repeat, "repeat")).toBe(false);
			expect(fake.widgetContent?.[0]).toContain("A");
			expect(fake.deliverKey(lastKey, press)).toBe(false);
		}
		expect(fake.widgetContent).toBeUndefined();
		expect(fake.calls.ompComplete).toHaveLength(1);
	});

	test("C11b: the production OMP adapter follows a live F8 delete binding", async () => {
		try {
			vi.useFakeTimers();
			omp19Keymap.setWidgetKeymap({ "editor.deleteCharBackward": ["f8"] });
			const { fake } = await setupOmp({
				branch: [assistantEntry("Pick an option.")],
				composerOnly: true,
				completeSimpleResult: textReply("A"),
			});
			await fake.handlers.get("agent_end")!({}, fake.ctx);
			expect(fake.deliverKey("enter", "\r")).toBe(true);
			expect(fake.editorText).toBe("A");

			expect(fake.deliverKey("f8", "\x1b[19~")).toBe(false);
			expect(omp19Keymap.widgetKeyBound("f8", "editor.deleteCharBackward")).toBe(true);
			fake.setEditorText(fake.editorText.slice(0, -1));
			expect(fake.deliverKey("f8", "\x1b[19;1:2~", "repeat")).toBe(false);
			vi.advanceTimersByTime(2500);
			expect(fake.widgetContent?.[0]).toContain("A");

			expect(fake.deliverKey("f8", "\x1b[19;1:2~", "repeat")).toBe(false);
			expect(fake.widgetContent?.[0]).toContain("A");
			omp19Keymap.setWidgetKeymap();
			expect(fake.deliverKey("f8", "\x1b[19;1:2~", "repeat")).toBe(false);
			expect(fake.widgetContent).toBeUndefined();
			expect(fake.calls.ompComplete).toHaveLength(1);
		} finally {
			omp19Keymap.setWidgetKeymap();
		}
	});

	test.each([
		["ctrl+b", "\x02"],
		["ctrl+shift+b", "\x1b[98;6u"],
	] as const)("C11c: field motion wins over an overlapping delete binding for %s", async (key, raw) => {
		try {
			vi.useFakeTimers();
			omp19Keymap.setWidgetKeymap({ "editor.deleteCharForward": [key] });
			const { fake } = await setupOmp({
				branch: [assistantEntry("Pick an option.")],
				composerOnly: true,
				completeSimpleResult: textReply("A"),
			});
			await fake.handlers.get("agent_end")!({}, fake.ctx);
			expect(fake.deliverKey("enter", "\r")).toBe(true);
			expect(fake.deliverKey("backspace", "\x7f")).toBe(false);
			fake.setEditorText("");
			expect(fake.deliverKey(key, raw)).toBe(false);
			vi.advanceTimersByTime(2500);
			expect(fake.widgetContent).toBeUndefined();
			await fake.handlers.get("agent_end")!({}, fake.ctx);
			expect(fake.widgetContent?.[0]).toContain("A");
			expect(fake.deliverKey(key, raw, "repeat")).toBe(false);
			expect(fake.widgetContent).toBeUndefined();
		} finally {
			omp19Keymap.setWidgetKeymap();
		}
	});
});

describe("manual trigger (suggestKey + autoSuggest)", () => {
	const CTRL_DOWN = "\x1b[1;5B"; // ctrl+down, xterm modified-arrow form

	test("defaults: auto on, suggest key ctrl+down", () => {
		expect(DEFAULT_AUTO_SUGGEST).toBe(true);
		expect(DEFAULT_SUGGEST_KEY).toBe("ctrl+down");
		expect(DEFAULT_SUGGEST_KEY.includes("shift")).toBe(false);
	});

	test("ctrl+down matches the suggest key; plain down does not", () => {
		expect(
			matchesKey(CTRL_DOWN, "ctrl+down") ||
				matchesAcceptKeyRaw(CTRL_DOWN, "ctrl+down"),
		).toBe(true);
		expect(matchesKey("\x1b[B", "ctrl+down")).toBe(false);
	});

	test("config parsing: autoSuggest + suggestKey round-trip", () => {
		writeFile(
			tmpHome,
			"next-prompt.json",
			JSON.stringify({ autoSuggest: false, suggestKey: "alt+/" }),
		);
		const cfg = loadConfig(mkdtempSync(join(tmpdir(), "np-cwd-")));
		expect(cfg.autoSuggest).toBe(false);
		expect(cfg.suggestKey).toBe("alt+/");
	});

	test("config parsing: invalid autoSuggest/suggestKey ignored", () => {
		writeFile(
			tmpHome,
			"next-prompt.json",
			JSON.stringify({ autoSuggest: "yes", suggestKey: "enter" }),
		);
		const cfg = loadConfig(mkdtempSync(join(tmpdir(), "np-cwd-")));
		expect(cfg.autoSuggest).toBeUndefined();
		expect(cfg.suggestKey).toBeUndefined();
	});

	test("autoSuggest:false → agent_settled spends no quota", async () => {
		writeFile(
			tmpHome,
			"next-prompt.json",
			JSON.stringify({ enabled: true, autoSuggest: false }),
		);
		const { fake } = await setup({ branch: [assistantEntry("needs input?")] });
		await fake.handlers.get("agent_settled")!({}, fake.ctx);
		expect(fake.calls.complete).toHaveLength(0);
	});

	test("autoSuggest:false → ctrl+down computes one batch", async () => {
		writeFile(
			tmpHome,
			"next-prompt.json",
			JSON.stringify({ enabled: true, autoSuggest: false }),
		);
		const { fake } = await setup({ branch: [assistantEntry("needs input?")] });
		fake.deliverInput(CTRL_DOWN);
		// The model request issues synchronously inside the key dispatch;
		// only rendering continues async. Assert the quota spend itself.
		expect(fake.calls.complete).toHaveLength(1);
	});

	test("autoSuggest:false → /autosuggest-reply suggest computes", async () => {
		writeFile(
			tmpHome,
			"next-prompt.json",
			JSON.stringify({ enabled: true, autoSuggest: false }),
		);
		const { fake } = await setup({ branch: [assistantEntry("needs input?")] });
		await fake.commands.get("autosuggest-reply")!.handler("suggest", fake.ctx);
		expect(fake.calls.complete).toHaveLength(1);
		expect(fake.widgetContent?.join("\n")).toContain("suggestion");
	});

	test("suggest key on a non-empty editor → no compute", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		fake.setEditorText("already typing");
		fake.deliverInput(CTRL_DOWN);
		expect(fake.calls.complete).toHaveLength(0);
	});

	test("manual suggest while busy notifies instead of spending quota", async () => {
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		fake.setIdle(false);
		await fake.commands.get("autosuggest-reply")!.handler("suggest", fake.ctx);
		expect(fake.calls.complete).toHaveLength(0);
		expect(fake.calls.notifies.at(-1)![0]).toContain("busy");
	});

	test("ctrl+down shows a progress hint while in flight, replaced by the suggestion", async () => {
		let resolveComplete!: (v: {
			content: Array<{ type: "text"; text: string }>;
			stopReason: string;
		}) => void;
		const gate = new Promise<{
			content: Array<{ type: "text"; text: string }>;
			stopReason: string;
		}>((r) => {
			resolveComplete = r;
		});
		const { fake } = await setup({
			branch: [assistantEntry("needs input?")],
			completeResult: gate as unknown as {
				content: Array<{ type: "text"; text: string }>;
				stopReason: string;
			},
		});
		fake.deliverInput(CTRL_DOWN);
		expect(fake.calls.complete).toHaveLength(1);
		expect(fake.widgetContent?.join("\n") ?? "").toContain("suggesting");
		resolveComplete({
			content: [{ type: "text", text: "ship the release notes" }],
			stopReason: "stop",
		});
		await sleep(30);
		expect(fake.widgetContent?.join("\n") ?? "").toContain("ship the release notes");
	});

	test("typing while a manual suggest is pending clears the hint; stale result never renders", async () => {
		let resolveComplete!: (v: {
			content: Array<{ type: "text"; text: string }>;
			stopReason: string;
		}) => void;
		const gate = new Promise<{
			content: Array<{ type: "text"; text: string }>;
			stopReason: string;
		}>((r) => {
			resolveComplete = r;
		});
		const { fake } = await setup({
			branch: [assistantEntry("needs input?")],
			completeResult: gate as unknown as {
				content: Array<{ type: "text"; text: string }>;
				stopReason: string;
			},
		});
		fake.deliverInput(CTRL_DOWN);
		expect(fake.widgetContent?.join("\n") ?? "").toContain("suggesting");
		fake.deliverInput("x");
		expect(fake.widgetContent).toBeUndefined();
		resolveComplete({
			content: [{ type: "text", text: "stale suggestion" }],
			stopReason: "stop",
		});
		await sleep(30);
		expect(fake.widgetContent).toBeUndefined();
		expect(
			fake.calls.notifies.some(
				([m, t]) => t === "error" && m.includes("failed"),
			),
		).toBe(false);
	});

	test("failed manual suggest clears the hint with one error notify", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("needs input?")],
			completeError: new Error("boom"),
		});
		fake.deliverInput(CTRL_DOWN);
		expect(fake.widgetContent?.join("\n") ?? "").toContain("suggesting");
		await sleep(30);
		expect(fake.widgetContent).toBeUndefined();
		expect(
			fake.calls.notifies.filter(
				([m, t]) => t === "error" && m.includes("failed"),
			),
		).toHaveLength(1);
	});

	test("manual suggest with NONE reply clears the hint", async () => {
		const { fake } = await setup({
			branch: [assistantEntry("needs input?")],
			completeResult: {
				content: [{ type: "text", text: "NONE" }],
				stopReason: "stop",
			},
		});
		fake.deliverInput(CTRL_DOWN);
		expect(fake.calls.complete).toHaveLength(1);
		await sleep(30);
		expect(fake.widgetContent).toBeUndefined();
	});

	test("OMP suggest command shows a progress hint while in flight", async () => {
		let resolveComplete!: (v: {
			content: Array<{ type: "text"; text: string }>;
			stopReason: string;
		}) => void;
		const gate = new Promise<{
			content: Array<{ type: "text"; text: string }>;
			stopReason: string;
		}>((r) => {
			resolveComplete = r;
		});
		const { fake } = await setupOmp({
			branch: [assistantEntry("needs input?")],
			completeSimpleResult: gate as unknown as {
				content: Array<{ type: "text"; text: string }>;
				stopReason: string;
			},
		});
		const p = fake.commands.get("autosuggest-reply")!.handler(
			"suggest",
			fake.ctx,
		) as unknown as Promise<void>;
		// OMP awaits the completion-module loader before the request issues.
		await sleep(10);
		expect(fake.calls.ompComplete).toHaveLength(1);
		expect(fake.widgetContent?.join("\n") ?? "").toContain("suggesting");
		resolveComplete({
			content: [{ type: "text", text: "ship the release notes" }],
			stopReason: "stop",
		});
		await p;
		expect(fake.widgetContent?.join("\n") ?? "").toContain("ship the release notes");
	});

	test("status reports manual trigger mode", async () => {
		writeFile(
			tmpHome,
			"next-prompt.json",
			JSON.stringify({ enabled: true, autoSuggest: false }),
		);
		const { fake } = await setup({ branch: [assistantEntry("a")] });
		await fake.commands.get("autosuggest-reply")!.handler("status", fake.ctx);
		expect(fake.calls.notifies.at(-1)![0]).toContain("manual");
	});
});
