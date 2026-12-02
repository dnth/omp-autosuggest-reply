/**
 * next-prompt — pi single-file bundle (generated; do not edit).
 * Built by `bun run build:pi` from src/entry-pi.ts + src/core.ts.
 * Pi provides the @earendil-works/* imports at runtime.
 */
// @bun
var __require = import.meta.require;

// src/entry-pi.ts
import {
  CONFIG_DIR_NAME,
  CustomEditor,
  getAgentDir
} from "@earendil-works/pi-coding-agent";
import {
  CURSOR_MARKER,
  matchesKey,
  truncateToWidth,
  visibleWidth
} from "@earendil-works/pi-tui";

// src/core.ts
import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  lstatSync,
  renameSync,
  chmodSync,
  rmSync
} from "fs";
import { dirname, join } from "path";
var activeHost;
function currentHost() {
  if (!activeHost) {
    throw new Error("next-prompt: host adapter not configured");
  }
  return activeHost;
}
function canonicalKey(keyId) {
  return activeHost?.canonicalKeyId?.(keyId.trim()) ?? keyId;
}
var DEFAULT_ALLOW_CROSS_PROVIDER = false;
var DEFAULT_MAX_TRANSCRIPT = 12000;
var DEFAULT_MAX_SUGGESTION = 120;
var DEFAULT_ACCEPT_KEY = "enter";
var DEFAULT_REARM_MS = 2000;
var SUGGESTION_BATCH_SIZE = 3;
var DEFAULT_ENHANCE_KEY = "ctrl+up";
var DEFAULT_ENHANCE_ENABLED = true;
var DEFAULT_ENABLED = false;
var DEFAULT_AUTO_SUGGEST = true;
var DEFAULT_SUGGEST_KEY = "ctrl+down";
var ENHANCE_MAX_CHARS = 4000;
var MIN_REARM_DELAY = 50;
var MIN_TRANSCRIPT_CHARS = 500;
var MIN_SUGGESTION_CHARS = 1;
var MAX_TRANSCRIPT_CHARS = 500000;
var MAX_SUGGESTION_CHARS = 1e4;
var MIN_RECENT_TURNS = 1;
var MAX_RECENT_TURNS = 200;
var RENDER_MODES = ["widget", "ghost", "both"];
var THINKING_LEVELS = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max"
];
var ACCENT = "\x1B[36m";
var DIM = "\x1B[2m";
var RESET = "\x1B[0m";
function humanizeKey(key) {
  return key.split("+").map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join("-");
}
function isLeftArrow(data) {
  return data === "\x1B[D" || data === "\x1BOD" || data === "\x1B<" || data === "\x1B," || data === "\x1BO<" || data === "\x1BO,";
}
function isRightArrow(data) {
  return data === "\x1B[C" || data === "\x1BOC" || data === "\x1B>" || data === "\x1B." || data === "\x1BO>" || data === "\x1BO.";
}
function matchesAcceptKeyRaw(data, acceptKey) {
  const parts = acceptKey.split("+");
  if (parts.length === 0)
    return false;
  const keyPart = parts[parts.length - 1];
  const modifiers = parts.slice(0, -1);
  const hasAlt = modifiers.includes("alt");
  const hasCtrl = modifiers.includes("ctrl");
  if (modifiers.length === 0 && keyPart === "enter") {
    return data === "\r" || data === `
`;
  }
  if (hasCtrl && !hasAlt && keyPart === "space" && data === "\x00")
    return true;
  if (hasAlt && !hasCtrl && keyPart.length === 1) {
    const cp = keyPart.codePointAt(0) ?? 0;
    const printable = cp >= 32 && cp <= 126;
    if (printable) {
      if (data === `\x1B${keyPart}`)
        return true;
      if (data === `\x1B${keyPart.toUpperCase()}`)
        return true;
      if (data === `\x1BO${keyPart}`)
        return true;
    }
  }
  return false;
}
function isKittyKeyRelease(data) {
  return /^\x1b\[[\d:;]*:3[u~ABCDHF]$/.test(data);
}
function omp19PreemptedKey(data) {
  if (data === "\x1B")
    return "escape";
  if (data === "\x1BOD")
    return "left";
  const csiU = /^\x1b\[(27|57417)(?::\d*){0,2}(?:;(\d*)(?::[12])?(?:;[\d:]+)?)?u$/.exec(data);
  const arrow = csiU ? null : /^\x1b\[(?:\d*;(\d*)(?::[12])?)?D$/.exec(data);
  const otherEscape = csiU || arrow ? null : /^\x1b\[27;(\d+);27~$/.exec(data);
  if (!csiU && !arrow && !otherEscape)
    return;
  const modifiers = Number((csiU?.[2] ?? arrow?.[1] ?? otherEscape?.[1]) || "1");
  if (modifiers < 1 || modifiers > 193 || (modifiers - 1 & ~192) !== 0)
    return;
  return csiU?.[1] === "27" || otherEscape ? "escape" : "left";
}
function loadConfig(cwd, opts = {}) {
  return loadConfigDetailed(cwd, opts).cfg;
}
function loadConfigDetailed(cwd, opts = {}) {
  const globalPath = join(currentHost().getAgentDir(), "next-prompt.json");
  const projectPath = join(cwd, currentHost().configDirName, "next-prompt.json");
  const projectTrusted = opts.projectTrusted ?? true;
  let globalCfg = {};
  let projectCfg = {};
  let globalInvalid = false;
  let projectInvalid = false;
  if (existsSync(globalPath)) {
    try {
      const parsed = parseConfig(readFileSync(globalPath, "utf-8"));
      globalCfg = parsed.cfg;
      if (parsed.privacyInvalid)
        globalInvalid = true;
    } catch (err) {
      console.warn(`next-prompt: failed to read global config ${globalPath}: ${err}; suggestions disabled`);
      globalInvalid = true;
    }
  }
  if (projectTrusted && existsSync(projectPath)) {
    try {
      const parsed = parseConfig(readFileSync(projectPath, "utf-8"));
      projectCfg = parsed.cfg;
      if (parsed.privacyInvalid)
        projectInvalid = true;
    } catch (err) {
      console.warn(`next-prompt: failed to read project config ${projectPath}: ${err}; suggestions disabled`);
      projectInvalid = true;
    }
  }
  const merged = { ...globalCfg, ...projectCfg };
  if (globalCfg.allowCrossProvider === false) {
    merged.allowCrossProvider = false;
  }
  if (typeof globalCfg.maxTranscriptChars === "number") {
    merged.maxTranscriptChars = Math.min(globalCfg.maxTranscriptChars, typeof projectCfg.maxTranscriptChars === "number" ? projectCfg.maxTranscriptChars : globalCfg.maxTranscriptChars);
  }
  return { cfg: merged, computeDisabled: globalInvalid || projectInvalid };
}
function parseConfig(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`invalid JSON: ${err.message}`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error("config is not an object");
  const raw = parsed;
  const cfg = {};
  let privacyInvalid = false;
  for (const key of Object.keys(raw)) {
    const value = raw[key];
    const failPrivacy = (why) => {
      privacyInvalid = true;
      console.warn(`next-prompt: invalid ${key} in config (${why}); disabling suggestions`);
    };
    switch (key) {
      case "model": {
        const m = value;
        if (m === null || typeof m !== "object" || Array.isArray(m) || typeof m.provider !== "string" || m.provider.length === 0 || typeof m.model !== "string" || m.model.length === 0) {
          failPrivacy("must be { provider, model }");
        } else {
          cfg.model = {
            provider: m.provider,
            model: m.model
          };
        }
        break;
      }
      case "systemPrompt":
        if (typeof value !== "string")
          failPrivacy("must be a string");
        else
          cfg.systemPrompt = value;
        break;
      case "allowCrossProvider":
        if (typeof value !== "boolean")
          failPrivacy("must be a boolean");
        else
          cfg.allowCrossProvider = value;
        break;
      case "maxTranscriptChars":
        if (typeof value !== "number" || !Number.isInteger(value) || value < MIN_TRANSCRIPT_CHARS || value > MAX_TRANSCRIPT_CHARS)
          failPrivacy("must be an integer within bounds");
        else
          cfg.maxTranscriptChars = value;
        break;
      case "maxSuggestionChars":
        if (typeof value !== "number" || !Number.isInteger(value) || value < MIN_SUGGESTION_CHARS || value > MAX_SUGGESTION_CHARS)
          console.warn(`next-prompt: invalid maxSuggestionChars in config; ignoring`);
        else
          cfg.maxSuggestionChars = value;
        break;
      case "maxRecentTurns":
        if (typeof value !== "number" || !Number.isInteger(value) || value < MIN_RECENT_TURNS || value > MAX_RECENT_TURNS)
          failPrivacy("must be an integer within bounds");
        else
          cfg.maxRecentTurns = value;
        break;
      case "rearmDelayMs":
        if (typeof value !== "number" || !Number.isInteger(value) || value < MIN_REARM_DELAY || value > 60000)
          console.warn(`next-prompt: invalid rearmDelayMs in config; ignoring`);
        else
          cfg.rearmDelayMs = value;
        break;
      case "thinking":
        if (typeof value !== "string" || !THINKING_LEVELS.includes(value))
          console.warn(`next-prompt: invalid thinking in config; ignoring`);
        else
          cfg.thinking = value;
        break;
      case "renderMode":
        if (typeof value !== "string" || !RENDER_MODES.includes(value))
          console.warn(`next-prompt: invalid renderMode in config; using widget`);
        else
          cfg.renderMode = value;
        break;
      case "acceptKey":
        if (typeof value !== "string" || value.trim().length === 0)
          console.warn(`next-prompt: invalid acceptKey in config; ignoring`);
        else if (canonicalKey(value).trim().toLowerCase() === "tab")
          console.warn(`next-prompt: acceptKey "tab" conflicts with autocomplete; ignoring`);
        else
          cfg.acceptKey = value;
        break;
      case "enhanceEnabled":
        if (typeof value !== "boolean")
          console.warn(`next-prompt: invalid enhanceEnabled in config; ignoring`);
        else
          cfg.enhanceEnabled = value;
        break;
      case "enabled":
        if (typeof value !== "boolean")
          console.warn(`next-prompt: invalid enabled in config; ignoring`);
        else
          cfg.enabled = value;
        break;
      case "enhanceKey":
        if (typeof value !== "string" || value.trim().length === 0)
          console.warn(`next-prompt: invalid enhanceKey in config; ignoring`);
        else if (canonicalKey(value).trim().toLowerCase() === "tab")
          console.warn(`next-prompt: enhanceKey "tab" conflicts with autocomplete; ignoring`);
        else if (canonicalKey(value).trim().toLowerCase() === "enter")
          console.warn(`next-prompt: enhanceKey "enter" conflicts with submit/accept; ignoring`);
        else
          cfg.enhanceKey = value;
        break;
      case "autoSuggest":
        if (typeof value !== "boolean")
          console.warn(`next-prompt: invalid autoSuggest in config; ignoring`);
        else
          cfg.autoSuggest = value;
        break;
      case "suggestKey":
        if (typeof value !== "string" || value.trim().length === 0)
          console.warn(`next-prompt: invalid suggestKey in config; ignoring`);
        else if (canonicalKey(value).trim().toLowerCase() === "tab")
          console.warn(`next-prompt: suggestKey "tab" conflicts with autocomplete; ignoring`);
        else if (canonicalKey(value).trim().toLowerCase() === "enter")
          console.warn(`next-prompt: suggestKey "enter" conflicts with submit/accept; ignoring`);
        else
          cfg.suggestKey = value;
        break;
      case "enhanceSystemPrompt":
        if (typeof value !== "string")
          console.warn(`next-prompt: invalid enhanceSystemPrompt in config; ignoring`);
        else
          cfg.enhanceSystemPrompt = value;
        break;
      default:
        console.warn(`next-prompt: unknown config key "${key}" ignored`);
    }
  }
  return { cfg, privacyInvalid };
}
function loadEffectiveConfig(cwd, opts = {}) {
  const projectTrusted = opts.projectTrusted ?? true;
  const { cfg, computeDisabled } = loadConfigDetailed(cwd, { projectTrusted });
  return {
    ...cfg,
    allowCrossProvider: cfg.allowCrossProvider ?? DEFAULT_ALLOW_CROSS_PROVIDER,
    enabled: cfg.enabled ?? DEFAULT_ENABLED,
    projectTrusted,
    computeDisabled
  };
}
function saveConfig(update) {
  const path = join(currentHost().getAgentDir(), "next-prompt.json");
  let existing = {};
  if (existsSync(path)) {
    try {
      existing = parseConfig(readFileSync(path, "utf-8")).cfg;
    } catch {
      existing = {};
    }
  }
  const merged = { ...existing, ...update };
  const clean = {};
  for (const [k, v] of Object.entries(merged))
    if (v !== undefined)
      clean[k] = v;
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  if (existsSync(path)) {
    const st = lstatSync(path);
    if (!st.isFile() || st.isSymbolicLink()) {
      console.warn(`next-prompt: refusing to overwrite non-regular config ${path}`);
      return { ...merged, saved: false };
    }
  }
  const tmp = join(dir, `.next-prompt.json.${process.pid}.${Date.now()}.tmp`);
  try {
    writeFileSync(tmp, `${JSON.stringify(clean, null, 2)}
`, {
      mode: 384
    });
    renameSync(tmp, path);
    try {
      chmodSync(path, 384);
    } catch {}
  } catch (err) {
    console.warn(`next-prompt: failed to save config ${path}: ${err}`);
    try {
      rmSync(tmp, { force: true });
    } catch {}
    return { ...merged, saved: false };
  }
  return { ...merged, saved: true };
}
function destinationOf(model) {
  if (!model)
    return;
  const provider = model.provider.toLowerCase();
  const identity = {
    provider,
    origin: "",
    model: model.id ?? ""
  };
  if (model.baseUrl) {
    try {
      const origin = new URL(model.baseUrl).origin.toLowerCase();
      if (origin && origin !== "null")
        identity.origin = origin;
    } catch {}
  }
  return identity;
}
function sameDestination(a, b) {
  if (!a || !b)
    return false;
  return a.provider === b.provider && a.origin === b.origin && a.model === b.model;
}
function formatModelOption(model) {
  return `${model.provider}/${model.id} \u2014 ${model.name ?? model.id}`;
}
function parseModelOption(picked) {
  const m = picked.match(/^(.+?)\/(.+?) \u2014 /);
  if (!m || !m[1] || !m[2])
    return;
  return { provider: m[1], model: m[2] };
}
var THINKING_OPTIONS = [
  "(unset \u2014 model default)",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max"
];
function resolveSuggestionModel(ctx, config, notifiedRef) {
  const active = ctx.model;
  if (!config.model?.provider || !config.model.model) {
    return { model: active, crossDestination: false };
  }
  const found = ctx.modelRegistry.find(config.model.provider, config.model.model);
  if (!found) {
    if (!notifiedRef.value) {
      notifiedRef.value = true;
      ctx.ui.notify(`next-prompt: configured model ${config.model.provider}/${config.model.model} not found, using current model`, "warning");
    }
    return { model: active, crossDestination: false };
  }
  const activeDest = destinationOf(active);
  const foundDest = destinationOf(found);
  if (sameDestination(activeDest, foundDest)) {
    return { model: found, crossDestination: false };
  }
  const crossAllowed = config.allowCrossProvider === true;
  if (!crossAllowed) {
    if (!active) {
      if (!notifiedRef.value) {
        notifiedRef.value = true;
        ctx.ui.notify(`next-prompt: configured model ${config.model.provider}/${config.model.model} is on a different destination than the active model; suggestions disabled`, "warning");
      }
      return { model: undefined, crossDestination: false };
    }
    return { model: active, crossDestination: false };
  }
  return { model: found, crossDestination: true };
}
var SECRET_PATTERNS = [
  /AKIA[0-9A-Z]{16}/g,
  /sk-[a-zA-Z0-9]{20,}/g,
  /sk-proj-[A-Za-z0-9_-]{20,}/g,
  /sk-ant-[A-Za-z0-9_-]{20,}/g,
  /ghp_[A-Za-z0-9]{36,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /glpat-[A-Za-z0-9_-]{20,}/g,
  /AIza[0-9A-Za-z_-]{30,}/g,
  /xoxb-[0-9a-zA-Z-]{10,}-[0-9a-zA-Z-]{10,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /-----BEGIN [A-Z ]+PRIVATE KEY-----\s*[\s\S]*?-----END [A-Z ]+PRIVATE KEY-----/g,
  /\b(?:password|passwd|secret|token|api[_-]?key|client[_-]?secret|access[_-]?key)\b\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s"',;]+)/gi
];
function redactSecrets(text) {
  let out = text;
  for (const re of SECRET_PATTERNS)
    out = out.replace(re, "[redacted]");
  return out;
}
function extractText(content) {
  if (typeof content === "string")
    return content;
  if (!Array.isArray(content))
    return "";
  const parts = [];
  for (const block of content) {
    if (block && typeof block === "object" && "type" in block) {
      const b = block;
      if (b.type === "text" && typeof b.text === "string")
        parts.push(b.text);
      else if (b.type === "image")
        parts.push("[image]");
    }
  }
  return parts.join(" ");
}
function joinUserText(content) {
  return extractText(content);
}
function joinAssistantText(content) {
  if (!Array.isArray(content))
    return "";
  const parts = [];
  for (const block of content) {
    if (block && typeof block === "object" && "type" in block) {
      const b = block;
      if (b.type === "text" && typeof b.text === "string")
        parts.push(b.text);
    }
  }
  return parts.join("");
}
function buildTranscript(branch, config = {}) {
  const max = config.maxTranscriptChars ?? DEFAULT_MAX_TRANSCRIPT;
  const lines = [];
  let entries = branch;
  if (typeof config.maxRecentTurns === "number") {
    const n = Math.max(1, Math.floor(config.maxRecentTurns));
    const messages = branch.filter((entry) => entry.type === "message" && (entry.message?.role === "user" || entry.message?.role === "assistant"));
    if (messages.length > n) {
      const startEntry = messages[messages.length - n];
      if (startEntry) {
        const startIdx = branch.indexOf(startEntry);
        entries = startIdx > 0 ? branch.slice(startIdx) : branch;
      }
    }
  }
  for (const entry of entries) {
    if (entry.type !== "message" || !entry.message)
      continue;
    const msg = entry.message;
    const role = msg.role;
    if (role === "user") {
      const t = joinUserText(msg.content);
      if (t)
        lines.push(`User: ${t}`);
    } else if (role === "assistant") {
      const t = joinAssistantText(msg.content);
      if (t)
        lines.push(`Assistant: ${t}`);
    }
  }
  let joined = redactSecrets(lines.join(`
`));
  if (joined.length > max)
    joined = joined.slice(joined.length - max);
  return joined;
}
function suggestionKey(text) {
  return text.trim().toLowerCase().replace(/\s+/g, " ");
}
function buildMessages(transcript) {
  const userMessage = {
    role: "user",
    content: [{ type: "text", text: transcript }],
    timestamp: Date.now()
  };
  return [userMessage];
}
var BIDI_CONTROL = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/;
var CONTROL_STRING_CAP = 4096;
function consumeControlString(text, i, n) {
  let j = i;
  const end = Math.min(n, i + CONTROL_STRING_CAP);
  while (j < end) {
    const c = text[j];
    if (c === "\x07") {
      j += 1;
      return j;
    }
    if (c === "\x1B" && text[j + 1] === "\\") {
      j += 2;
      return j;
    }
    if (c !== undefined && c.charCodeAt(0) === 156) {
      j += 1;
      return j;
    }
    j += 1;
  }
  return n;
}
function consumeCsi(text, i, n) {
  let j = i;
  while (j < n) {
    const c = text.charCodeAt(j);
    if (c >= 64 && c <= 126)
      break;
    j += 1;
  }
  return Math.min(j + 1, n);
}
function sanitizeTerminalText(text, opts = {}) {
  let out = "";
  let i = 0;
  const n = text.length;
  const isFinal = (cp) => cp >= 64 && cp <= 126;
  const isC1 = (cp) => cp >= 128 && cp <= 159;
  const isC0 = (cp) => cp < 32 || cp === 127;
  const isLoneSurrogate = (cp) => cp >= 55296 && cp <= 57343;
  while (i < n) {
    const ch = text[i];
    const cp = ch.charCodeAt(0);
    if (ch === "\x1B") {
      const next = text[i + 1];
      if (next === "[") {
        i = consumeCsi(text, i + 2, n);
      } else if (next === "]" || next === "P" || next === "_" || next === "^" || next === "X") {
        i = consumeControlString(text, i + 2, n);
      } else if (next !== undefined && isFinal(next.charCodeAt(0))) {
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }
    if (isC1(cp)) {
      if (cp === 155) {
        i = consumeCsi(text, i + 1, n);
      } else if (cp === 157 || cp === 144 || cp === 158 || cp === 159 || cp === 152) {
        i = consumeControlString(text, i + 1, n);
      } else {
        i += 1;
      }
      continue;
    }
    if (isC0(cp)) {
      if (ch === `
`)
        out += opts.preserveNewlines ? `
` : " ";
      else if (ch === "\t")
        out += " ";
      i += 1;
      continue;
    }
    if (BIDI_CONTROL.test(ch)) {
      i += 1;
      continue;
    }
    if (isLoneSurrogate(cp)) {
      const nextCp = text.charCodeAt(i + 1);
      const isHigh = cp >= 55296 && cp <= 56319;
      const isLow = cp >= 56320 && cp <= 57343;
      if (isHigh && nextCp >= 56320 && nextCp <= 57343) {
        out += ch + text[i + 1];
        i += 2;
      } else if (isLow) {
        i += 1;
      } else {
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}
function suggestionCodePointCap(maxWidthChars) {
  return Math.max(1, Math.floor(maxWidthChars * 4));
}
function stripTrailingZeroWidth(s) {
  return s.replace(/(?:[\u200B-\u200D\u2060\uFE0F\u034F\u180E]|\p{M})+$/u, "");
}
function sanitizeSuggestion(raw, config = {}) {
  const max = config.maxSuggestionChars ?? DEFAULT_MAX_SUGGESTION;
  let s = sanitizeTerminalText(raw).trim();
  const fence = /^```[a-zA-Z0-9]*\n?([\s\S]*?)\n?```$/;
  const fenceMatch = s.match(fence);
  if (fenceMatch)
    s = fenceMatch[1].trim();
  if (s.length >= 2) {
    const first = s[0];
    const last = s[s.length - 1];
    if (first === '"' && last === '"' || first === "'" && last === "'" || first === "`" && last === "`") {
      s = s.slice(1, -1).trim();
    }
  }
  s = s.replace(/\s*\n\s*/g, " ").trim();
  if (s === "NONE")
    return "";
  if (/^[\s.,;:!?'"]+$/.test(s))
    return "";
  const cps = Array.from(s);
  const maxCodepoints = suggestionCodePointCap(max);
  if (cps.length > maxCodepoints) {
    s = stripTrailingZeroWidth(cps.slice(0, maxCodepoints).join(""));
  }
  const { visibleWidth, truncateToWidth } = currentHost();
  if (visibleWidth(s) > max)
    s = truncateToWidth(s, max).replace(/\x1b\[[0-9;]*m$/g, "");
  return s;
}
var LIST_ITEM_PREFIX = /^(?:(?:\d+[\.\)\:]|[-*\u2022])\s+)/;
function parseSuggestionBatch(raw, config = {}, transcript = "") {
  let s = sanitizeTerminalText(raw, { preserveNewlines: true }).trim();
  const fence = /^```[a-zA-Z0-9]*\n?([\s\S]*?)\n?```$/;
  const fenceMatch = s.match(fence);
  if (fenceMatch)
    s = fenceMatch[1].trim();
  const transcriptLines = transcript.split(`
`).map((line) => suggestionKey(line.replace(/^(?:User|Assistant):\s*/i, "")));
  const out = [];
  for (const line of s.split(`
`)) {
    let t = line.trim();
    if (!t)
      continue;
    t = t.replace(LIST_ITEM_PREFIX, "");
    const clean = sanitizeSuggestion(t, config);
    if (!clean)
      continue;
    const key = suggestionKey(clean);
    if (transcriptLines.includes(key))
      continue;
    if (out.some((item) => suggestionKey(item) === key))
      continue;
    out.push(clean);
    if (out.length >= SUGGESTION_BATCH_SIZE)
      break;
  }
  return out;
}
function sanitizeEnhancedPrompt(raw) {
  let s = sanitizeTerminalText(raw, { preserveNewlines: true }).trim();
  const fence = /^```[a-zA-Z0-9]*\n?([\s\S]*?)\n?```$/;
  const fenceMatch = s.match(fence);
  if (fenceMatch)
    s = fenceMatch[1].trim();
  if (s.length >= 2) {
    const first = s[0];
    const last = s[s.length - 1];
    if (first === '"' && last === '"' || first === "'" && last === "'" || first === "`" && last === "`") {
      s = s.slice(1, -1).trim();
    }
  }
  if (s === "NONE")
    return "";
  if (/^[\s.,;:!?'"]+$/.test(s))
    return "";
  const cps = Array.from(s);
  if (cps.length > ENHANCE_MAX_CHARS) {
    s = stripTrailingZeroWidth(cps.slice(0, ENHANCE_MAX_CHARS).join(""));
  }
  return s;
}
function shouldTrigger(branch, isIdle, editorText) {
  if (!isIdle)
    return "skip";
  if (editorText.length > 0)
    return "skip";
  for (let i = branch.length - 1;i >= 0; i--) {
    const entry = branch[i];
    if (entry.type !== "message" || !entry.message)
      continue;
    const msg = entry.message;
    if (msg.role !== "assistant" && msg.role !== "user")
      continue;
    if (msg.role === "assistant" && msg.stopReason === "stop")
      return "compute";
    return "skip";
  }
  return "skip";
}
var DIM_START = "\x1B[2m";
var DIM_END = "\x1B[22m";
var CURSOR_BLOCK_END = "\x1B[0m";
function skipCursorRepresentation(line, i) {
  const n = line.length;
  let j = i;
  while (j < n) {
    const c = line[j];
    if (c === "\x1B") {
      if (line[j + 1] === "[") {
        let k = j + 2;
        while (k < n && (line.charCodeAt(k) < 64 || line.charCodeAt(k) > 126))
          k += 1;
        j = Math.min(n, k + 1);
        continue;
      }
      j = Math.min(n, j + 2);
      continue;
    }
    break;
  }
  const next = Array.from(line.slice(j))[0];
  return next ? j + next.length : j;
}
function overlayGhost(lines, ghost, width) {
  if (!ghost || lines.length === 0)
    return lines;
  const { visibleWidth, truncateToWidth, cursorMarker } = currentHost();
  if (cursorMarker === undefined)
    return lines;
  let cursorLineIdx = -1;
  for (let i = 0;i < lines.length; i++) {
    if (lines[i].includes(cursorMarker)) {
      cursorLineIdx = i;
      break;
    }
  }
  const contentWidth = Math.max(1, width);
  const result = lines.slice();
  if (cursorLineIdx === -1) {
    let contentIdx = -1;
    for (let i = 0;i < lines.length; i++) {
      const stripped = stripAnsi(lines[i], cursorMarker).trim();
      if (!stripped.startsWith("\u2500")) {
        contentIdx = i;
        break;
      }
    }
    if (contentIdx === -1)
      return lines;
    const line2 = result[contentIdx];
    const plain = stripAnsi(line2, cursorMarker);
    if (plain.trim().length > 0)
      return lines;
    const lineVisible = visibleWidth(line2);
    const cap = Math.max(1, lineVisible);
    const ghostSlice2 = visibleWidth(ghost) > cap ? truncateToWidth(ghost, cap) : ghost;
    if (!ghostSlice2)
      return lines;
    const ghostStyled2 = `${DIM_START}${ghostSlice2}${DIM_END}`;
    const pad = " ".repeat(Math.max(0, lineVisible - visibleWidth(ghostSlice2)));
    result[contentIdx] = ghostStyled2 + pad;
    return result;
  }
  const line = result[cursorLineIdx];
  const markerIdx = line.indexOf(cursorMarker);
  if (markerIdx === -1)
    return lines;
  const cursorBlockEnd = line.indexOf(CURSOR_BLOCK_END, markerIdx + cursorMarker.length);
  const insertAt = cursorBlockEnd !== -1 ? cursorBlockEnd + CURSOR_BLOCK_END.length : skipCursorRepresentation(line, markerIdx + cursorMarker.length);
  const leftPart = line.slice(0, insertAt);
  const leftVisible = visibleWidth(stripAnsi(leftPart, cursorMarker));
  const remaining = Math.max(0, contentWidth - leftVisible);
  const ghostSlice = visibleWidth(ghost) > remaining ? truncateToWidth(ghost, remaining) : ghost;
  if (!ghostSlice)
    return lines;
  const ghostStyled = `${DIM_START}${ghostSlice}${DIM_END}`;
  const ghostVisible = visibleWidth(ghostSlice);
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
function stripAnsi(s, cursorMarker) {
  return s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").replace(/\x1b[2-]m/g, "").replace(cursorMarker, "");
}
function formatSuggestionHint(state) {
  const key = humanizeKey(state.acceptKey);
  const n = state.alternatives.length > 0 ? state.alternatives.length : state.suggestion ? 1 : 0;
  const i = state.alternatives.length > 0 ? state.altIndex + 1 : 1;
  if (n <= 1)
    return `(${key} \xB7 \u2190\u2192)`;
  return `(${key} \xB7 ${i}/${n} \u2190\u2192)`;
}
function renderWidget(state) {
  if (state.suggestion) {
    state.publishWidget([
      `${ACCENT}\u21B3 next:${RESET} ${state.suggestion}  ${ACCENT}${DIM}${formatSuggestionHint(state)}${RESET}`
    ]);
  } else {
    state.publishWidget(undefined);
  }
}
var SUGGESTING_LINE = `${DIM}\u21B3 suggesting\u2026${RESET}`;
function showSuggesting(state) {
  state.suggesting = true;
  state.publishWidget([SUGGESTING_LINE]);
}
function clearSuggesting(state) {
  if (!state.suggesting)
    return;
  state.suggesting = false;
  if (!state.suggestion)
    state.publishWidget(undefined);
}
function renderSuggestion(state) {
  const mode = state.renderMode;
  const showGhost = mode === "ghost" || mode === "both";
  const showWidget = mode === "widget" || mode === "both";
  if (showGhost)
    state.renderGhost?.();
  if (showWidget)
    renderWidget(state);
}
function showSuggestion(state, text, generation, checkIdle) {
  if (generation !== state.inputGeneration)
    return;
  if (state.getEditorText().length > 0)
    return;
  if (checkIdle && !state.isIdleGetter())
    return;
  state.suggestion = text;
  state.lastSuggestion = text;
  const existing = state.alternatives.findIndex((s) => suggestionKey(s) === suggestionKey(text));
  if (existing >= 0)
    state.altIndex = existing;
  else {
    state.alternatives = [text];
    state.altIndex = 0;
  }
  clearRearmTimer(state);
  clearRearmCheckTimer(state);
  renderSuggestion(state);
}
function showSuggestionBatch(state, texts, generation, checkIdle) {
  if (generation !== state.inputGeneration)
    return;
  if (state.getEditorText().length > 0)
    return;
  if (checkIdle && !state.isIdleGetter())
    return;
  const first = texts[0];
  if (!first)
    return;
  state.alternatives = texts.slice(0, SUGGESTION_BATCH_SIZE);
  state.altIndex = 0;
  state.suggestion = first;
  state.lastSuggestion = first;
  clearRearmTimer(state);
  clearRearmCheckTimer(state);
  renderSuggestion(state);
}
function applyAltIndex(state, index) {
  const text = state.alternatives[index];
  if (!text)
    return;
  state.altIndex = index;
  state.suggestion = text;
  state.lastSuggestion = text;
  renderSuggestion(state);
}
function cyclePrevious(state) {
  const n = state.alternatives.length;
  if (n === 0)
    return;
  applyAltIndex(state, (state.altIndex - 1 + n) % n);
}
function cycleNext(state) {
  const n = state.alternatives.length;
  if (n === 0)
    return;
  applyAltIndex(state, (state.altIndex + 1) % n);
}
function dismissSuggestion(state) {
  clearRearmTimer(state);
  clearRearmCheckTimer(state);
  clearSuggesting(state);
  if (state.suggestion) {
    state.suggestion = "";
    renderSuggestion(state);
  }
}
function clearSuggestion(state) {
  if (!state)
    return;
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
function clearRearmTimer(state) {
  if (state.rearmTimer !== undefined) {
    clearTimeout(state.rearmTimer);
    state.rearmTimer = undefined;
  }
}
function clearRearmCheckTimer(state) {
  if (state.rearmCheckTimer !== undefined) {
    clearTimeout(state.rearmCheckTimer);
    state.rearmCheckTimer = undefined;
  }
}
var REARM_CHECK_INTERVAL_MS = 50;
var REARM_CHECK_POLLS = 12;
function scheduleRearmCheck(state, editorTextBefore, pollsLeft = REARM_CHECK_POLLS) {
  if (editorTextBefore.length === 0)
    return;
  clearRearmCheckTimer(state);
  if (pollsLeft <= 0)
    return;
  state.rearmCheckTimer = setTimeout(() => {
    state.rearmCheckTimer = undefined;
    if (state.suggestion)
      return;
    if (!state.lastSuggestion)
      return;
    if (!state.isIdleGetter())
      return;
    const editorLen = state.getEditorText().length;
    if (editorLen > 0) {
      scheduleRearmCheck(state, state.getEditorText(), pollsLeft - 1);
      return;
    }
    clearRearmTimer(state);
    state.rearmTimer = setTimeout(() => {
      state.rearmTimer = undefined;
      if (state.suggestion)
        return;
      if (!state.isIdleGetter())
        return;
      if (state.getEditorText().length > 0)
        return;
      showSuggestion(state, state.lastSuggestion, state.inputGeneration, true);
    }, state.rearmDelayMs);
  }, REARM_CHECK_INTERVAL_MS);
}
var ENHANCE_MODE_LADDER = [
  "reframe",
  "sharpen",
  "enhance"
];
function enhanceCycleFrom(start) {
  const i = ENHANCE_MODE_LADDER.indexOf(start);
  return [...ENHANCE_MODE_LADDER.slice(i), ...ENHANCE_MODE_LADDER.slice(0, i)];
}
function resetEnhanceRuntime(rt) {
  rt.original = undefined;
  rt.enhanced = undefined;
  rt.mode = undefined;
  rt.order = undefined;
  rt.results = undefined;
  rt.cursor = undefined;
  rt.showing = "none";
  rt.pending = false;
}
function nextAutoCycleIndex(rt, from) {
  const order = rt.order;
  while (from < order.length && rt.results[order[from]] === null)
    from++;
  return from;
}
function stepAutoCycle(state, enhance, text) {
  const rt = enhance.runtime;
  const order = rt.order;
  const results = rt.results;
  const original = rt.original;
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
    if (i >= order.length)
      return;
  }
  const mode = order[i];
  const cached = results[mode];
  if (typeof cached === "string") {
    if (state.setEditorText(cached, true) === false) {
      results[mode] = null;
      return;
    }
    rt.enhanced = cached;
    rt.mode = mode;
    rt.cursor = i;
    rt.showing = "enhanced";
    enhance.showHint("enhanced", mode);
    return;
  }
  enhance.trigger(original, { mode, editorText: text });
}
function handleEnhanceKey(state, enhance) {
  const rt = enhance.runtime;
  if (rt.pending)
    return;
  const text = state.getEditorText();
  if (rt.order && rt.results && rt.original !== undefined && (text === rt.original || rt.enhanced !== undefined && text === rt.enhanced)) {
    stepAutoCycle(state, enhance, text);
    return;
  }
  if (rt.showing === "enhanced" && rt.enhanced !== undefined && rt.original !== undefined && text === rt.enhanced) {
    state.setEditorText(rt.original);
    rt.showing = "original";
    enhance.showHint("original", rt.mode);
    return;
  }
  if (rt.showing === "original" && rt.enhanced !== undefined && rt.original !== undefined && text === rt.original) {
    if (state.setEditorText(rt.enhanced, true) === false) {
      rt.enhanced = undefined;
      return;
    }
    rt.showing = "enhanced";
    enhance.showHint("enhanced", rt.mode);
    return;
  }
  if (text.trim().length === 0)
    return;
  resetEnhanceRuntime(rt);
  enhance.trigger(text);
}
function revertEnhance(state, enhance) {
  const rt = enhance.runtime;
  enhance.abort();
  if (rt.showing === "enhanced" && rt.original !== undefined && state.getEditorText() === rt.enhanced) {
    state.setEditorText(rt.original);
  }
  resetEnhanceRuntime(rt);
  enhance.showHint(undefined);
}
function checkEnhanceEdit(state, enhance) {
  const rt = enhance.runtime;
  if (rt.showing === "none" && !rt.pending && !rt.order)
    return;
  const displayed = rt.showing === "enhanced" ? rt.enhanced : rt.original;
  if (state.getEditorText() === displayed)
    return;
  enhance.abort();
  resetEnhanceRuntime(rt);
  enhance.showHint(undefined);
}
function makeInputHandler(state, enhance, recordGlobalInput = true) {
  return (data, keyId, observeEscape = false, isRepeat = false) => {
    const markGlobalInput = () => {
      if (!recordGlobalInput)
        return;
      state.globalInputData = data;
      state.globalInputGeneration = state.inputGeneration;
    };
    const pressed = (configured) => {
      if (observeEscape)
        return false;
      return keyId !== undefined ? !(keyId === "enter" && data === `
`) && canonicalKey(configured) === keyId : currentHost().matchesKey?.(data, configured) === true || matchesAcceptKeyRaw(data, configured);
    };
    const isEscape = keyId !== undefined ? keyId === "escape" : data === "\x1B";
    const isPrevious = keyId !== undefined ? keyId === "left" || keyId === "alt+<" || keyId === "alt+," || keyId === "alt+shift+," || keyId === "alt+shift+<" : isLeftArrow(data);
    const isNext = keyId !== undefined ? keyId === "right" || keyId === "alt+>" || keyId === "alt+." || keyId === "alt+shift+." || keyId === "alt+shift+>" : isRightArrow(data);
    const isDeleteKey = keyId !== undefined ? currentHost().isDeleteKey?.(keyId, data) === true : data === "\x7F" || data === "\b" || data === "\x1B[3~";
    if (keyId === undefined && isKittyKeyRelease(data))
      return;
    if (enhance)
      checkEnhanceEdit(state, enhance);
    if (enhance?.enabled) {
      if (pressed(enhance.key)) {
        handleEnhanceKey(state, enhance);
        return { consume: true };
      }
      if (isEscape) {
        const rt = enhance.runtime;
        const hasResult = rt.showing !== "none" || rt.order !== undefined;
        if (hasResult || rt.pending && !observeEscape)
          revertEnhance(state, enhance);
        if (hasResult)
          return { consume: true };
      }
    }
    if (observeEscape)
      return;
    const isAcceptKey = pressed(state.acceptKey);
    const editorTextBefore = state.getEditorText();
    if (isAcceptKey && state.suggestion && state.isIdleGetter() && editorTextBefore.length === 0) {
      if (state.setEditorText(state.suggestion, true) === false) {
        if (state.alternatives.length > 1) {
          state.alternatives.splice(state.altIndex, 1);
          state.inputGeneration += 1;
          clearRearmTimer(state);
          clearRearmCheckTimer(state);
          applyAltIndex(state, state.altIndex % state.alternatives.length);
        } else {
          clearSuggestion(state);
        }
        state.abortInflight();
        return { consume: true };
      }
      state.lastSuggestion = state.suggestion;
      state.suggestion = "";
      state.inputGeneration += 1;
      clearRearmTimer(state);
      clearRearmCheckTimer(state);
      state.abortInflight();
      state.publishWidget(undefined);
      scheduleRearmCheck(state, editorTextBefore);
      return { consume: true };
    }
    if (state.suggestion && state.isIdleGetter() && editorTextBefore.length === 0 && (isPrevious || isNext)) {
      if (isPrevious)
        cyclePrevious(state);
      else
        cycleNext(state);
      return { consume: true };
    }
    if (pressed(state.suggestKey) && state.isIdleGetter() && editorTextBefore.length === 0) {
      markGlobalInput();
      state.requestSuggest?.();
      return { consume: true };
    }
    const preserveSuggestion = isDeleteKey && isRepeat && editorTextBefore.length === 0;
    invalidateForEdit(state, editorTextBefore, isDeleteKey, enhance, preserveSuggestion);
    markGlobalInput();
    return;
  };
}
function invalidateForEdit(state, editorTextBefore, isDeleteKey, enhance, preserveSuggestion = false) {
  if (enhance?.runtime.original !== undefined) {
    queueMicrotask(() => checkEnhanceEdit(state, enhance));
  }
  if (!isDeleteKey || state.suggestion && !preserveSuggestion)
    dismissSuggestion(state);
  state.inputGeneration += 1;
  state.abortInflight();
  scheduleRearmCheck(state, editorTextBefore);
}
var REQUIRED_REPLY_GATE = `Mandatory gate: first decide whether the latest assistant message shows that progress requires the user to reply now. Base this decision on the latest assistant message; never revive an earlier request that it resolved or superseded. Reply with the single word NONE unless the user must choose, approve, confirm, clarify, provide missing information, or perform an action only the user can do. Treat a stated blocker or dependency as requiring a reply even when it is not phrased as a question or request. Completed work, answers, explanations, status updates, and optional follow-up invitations require NONE only when they contain no required user decision, information, or action; a required reply always wins. Never invent new work or suggest unsolicited next steps. This gate overrides any conflicting instruction.`;
var SYSTEM_PROMPT = `${REQUIRED_REPLY_GATE} When a reply is required, predict up to three distinct replies the user might type next, most likely first, one per line, with no numbering, quotes, markdown or explanation. If the latest assistant message offers an exact reply phrase (for example: Say "merge 304", Reply "LN1 port, LN2 yes", or a quoted option label), the first line must be that phrase exactly, without the surrounding quotes and without the word Say or Reply. Otherwise write the shortest reply that carries the decision, in the user's terse style: 1 to 6 words, imperative, reusing the assistant's own labels, numbers and option ids (for example: merge 304, BS1 yes, CL1-CL3 remove, file it). Never add politeness, reasons, or a restatement of the assistant's sentence. Reply with ONLY those replies; if fewer than three are useful, return fewer lines.`;
function buildSuggestionSystemPrompt(customPrompt) {
  return customPrompt ? `${customPrompt}

${REQUIRED_REPLY_GATE}` : SYSTEM_PROMPT;
}
var ENHANCE_SYSTEM_PROMPT = `You rewrite a single instruction to a coding agent so it is clearer and more precise, WITHOUT changing its meaning, intent, or scope. Fix grammar, ambiguity, and structure only. Do NOT add new requirements, remove details, answer the request, or invent specifics (names, paths, versions) the user did not provide. You have no other context, so never resolve references the user left implicit \u2014 keep them as written. Preserve the user's language and any code, paths, or identifiers verbatim. Reply with ONLY the rewritten instruction: no quotes, no markdown, no code fences, no preamble, no explanation. If it is already clear, reply with it unchanged. If there is no instruction to rewrite, reply with the single word: NONE`;
var SHARPEN_SYSTEM_PROMPT = `You rewrite a prompt that the user will send to a coding agent. Make the task deeper, not bigger: keep the user's goal and scope, but ask for it the way a top professional in the field would approach it. First work out, silently: (1) what such a professional would do here that the user did not ask for; (2) the rawest primary material they would start from, instead of material already digested for the user; (3) the specific methods and tools they would use; (4) what, other than the user or the agent, would show the result is right (a test, a measurement, a reference implementation, a spec, an independent check). Then write the prompt so it asks for exactly that. Honor every constraint in the draft, including research-only, no-prototyping, no-code-changes, read-only, and scope limits. The draft's constraints take precedence over these instructions. Where the draft permits it, ask the agent to prototype any choice an experiment can settle and recommend an option based on what it observed. Product or preference choices that no experiment can settle stay with the user: say they are the user's to decide. You know nothing about the user's project beyond this text, so never invent names, paths, versions, numbers or facts; where a method depends on something that can be looked up, tell the agent to look it up. Preserve the user's language and any code, paths, or identifiers verbatim. Do not do the task or answer it. Reply with ONLY the rewritten prompt: no quotes, no markdown fences, no preamble, no explanation of the four points. If there is no instruction to rewrite, reply with the single word: NONE`;
var REFRAME_SYSTEM_PROMPT = `The user describes something they are building or a problem they have, and may not know the expert words for it. Rewrite their description using those words. First work out, silently: (1) whether the description could name more than one underlying problem; if so, list two or three, each with the one term that names it and the sign that would tell it from the others, and pick the likeliest; (2) the established terms (techniques, patterns, named problems) practitioners use for it, ranked by how much each would change what gets built; (3) two or three neighboring fields that solved the same shape of problem under other names, which terms carry over, and where the analogy breaks; (4) what the user did not mention but should care about. Then write the description anew in the user's voice: name the problem with the expert terms first, use the terms where they apply, and say what to ask the agent for. Honor every constraint in the draft, including research-only, no-prototyping, no-code-changes, read-only, and scope limits. The draft's constraints take precedence over these instructions. Keep the requested action: a request to diagnose must remain a request to diagnose, even if a cause seems likely. Use only terms you are sure are real and used this way. Do not cite papers, projects or links. If another reading of the description is plausible, add one short clause naming it so the agent can check. You know nothing about the user's project beyond this text, so never invent names, paths, versions, numbers or facts about it. Preserve the user's code, paths, and identifiers verbatim. Do not do the task or answer it. Reply with ONLY the rewritten description: no quotes, no markdown fences, no preamble, no glossary or list of terms. If there is nothing to rewrite, reply with the single word: NONE`;
var ENHANCE_MODE_PREFIX = /^\/(enhance|sharpen|reframe)(?=\s|$)(?:\r\n|\s)?/;
var CLASSIFY_SYSTEM_PROMPT = `You route a draft prompt, written for a coding agent, to one of three rewrite modes. Reply with exactly one lowercase word and nothing else: reframe, sharpen, or enhance.
reframe: the ask is unclear or aimed at the wrong problem. The draft describes symptoms, a vague goal, or a solution that may not fit, and the author may not know what to call what they want.
sharpen: the ask is clear but loose. The goal is evident, but constraints, scope, or success criteria are missing.
enhance: the ask is already solid. At most its grammar, wording, or structure needs polish.
When unsure, pick the lighter touch: enhance over sharpen, sharpen over reframe. Never answer or rewrite the draft. If there is no draft, reply enhance.`;
function parseEnhanceMode(raw) {
  const m = /^(reframe|sharpen|enhance)\.?$/i.exec(raw.trim());
  return m ? m[1].toLowerCase() : undefined;
}
function buildEnhanceRequest(text, defaultSystemPrompt, mode = "enhance") {
  const m = ENHANCE_MODE_PREFIX.exec(text);
  const picked = m ? m[1] : mode;
  return {
    mode: picked,
    explicit: m !== null,
    systemPrompt: picked === "sharpen" ? SHARPEN_SYSTEM_PROMPT : picked === "reframe" ? REFRAME_SYSTEM_PROMPT : defaultSystemPrompt ?? ENHANCE_SYSTEM_PROMPT,
    body: m ? text.slice(m[0].length) : text
  };
}
function ghostEditorClass() {
  const base = currentHost().CustomEditor;
  if (typeof base !== "function") {
    throw new Error("next-prompt: this host has no custom editor; ghost mode is unavailable");
  }
  return defineGhostEditor(base);
}
function defineGhostEditor(Base) {
  return class GhostEditor extends Base {
    suggestionState;
    enhance;
    constructor(tui, theme, keybindings, state, enhance) {
      super(tui, theme, keybindings);
      this.tui = tui;
      this.suggestionState = state;
      this.enhance = enhance;
    }
    requestGhostRender() {
      const paint = () => {
        try {
          const tui = this.tui;
          if (!tui || typeof tui.requestRender !== "function") {
            this.suggestionState.fallbackToWidget?.();
            return;
          }
          tui.requestRender(true);
        } catch {
          this.suggestionState.fallbackToWidget?.();
        }
      };
      paint();
      setTimeout(paint, 0);
    }
    render(width) {
      const base = super.render(width).slice();
      try {
        const suggestion = this.suggestionState.suggestion;
        const ghostText = suggestion ? `${suggestion}  ${formatSuggestionHint(this.suggestionState)}` : suggestion;
        return overlayGhost(base, ghostText, width);
      } catch {
        this.suggestionState.fallbackToWidget?.();
        return base;
      }
    }
    handleInput(data) {
      const globallyHandled = this.suggestionState.globalInputData === data && this.suggestionState.globalInputGeneration === this.suggestionState.inputGeneration;
      this.suggestionState.globalInputData = undefined;
      this.suggestionState.globalInputGeneration = undefined;
      if (!globallyHandled) {
        const result = makeInputHandler(this.suggestionState, this.enhance, false)?.(data);
        if (result?.consume)
          return;
      }
      super.handleInput(data);
      this.tui?.requestRender();
    }
  };
}
function detectHost(api) {
  const marker = api;
  return marker && (marker.typebox !== undefined || marker.pi !== undefined) ? "omp" : "pi";
}
function isInteractiveContext(ctx) {
  return "mode" in ctx && ctx.mode !== undefined ? ctx.mode === "tui" : ctx.hasUI === true;
}
function projectTrustedForHost(ctx) {
  return typeof ctx.isProjectTrusted === "function" ? ctx.isProjectTrusted() : true;
}
var ompCompletionModuleOverride;
var ompCompletionModulePromise;
function loadOmpCompletionModule() {
  if (!ompCompletionModulePromise) {
    ompCompletionModulePromise = ompCompletionModuleOverride ? Promise.resolve().then(ompCompletionModuleOverride) : import("@earendil-works/pi-ai").then((m) => m, (err) => {
      ompCompletionModulePromise = undefined;
      throw err;
    });
  }
  return ompCompletionModulePromise;
}
function setOmpCompletionModuleForTests(loader) {
  ompCompletionModuleOverride = loader;
  ompCompletionModulePromise = undefined;
}
function blocksNumberedAttachmentReference(ctx, text) {
  if (!/ #\d+/.test(text))
    return false;
  ctx.ui.notify("next-prompt: enhance skipped: the draft contains a numbered reference that may be an attachment", "info");
  return true;
}
function nextPromptExtension(pi) {
  const host = detectHost(pi);
  const ref = {
    state: undefined,
    inflight: undefined,
    unsubInput: undefined,
    enhance: undefined,
    enhanceInflight: undefined,
    sessionEnabled: false,
    active: false,
    priorEditorComponent: undefined,
    installedEditorComponent: undefined
  };
  let effective;
  const notifiedFallback = { value: false };
  let ghostUnavailableNotified = false;
  let editorInstalled = false;
  let editorInstalledForHost = false;
  const api = pi;
  function reset() {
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
  function restoreEditor(ctx) {
    try {
      if (host === "omp") {
        ctx.ui.setEditorComponent?.(undefined);
      } else if (ref.installedEditorComponent !== undefined && ctx.ui.getEditorComponent?.() === ref.installedEditorComponent) {
        ctx.ui.setEditorComponent?.(ref.priorEditorComponent);
      }
    } catch {}
    ref.priorEditorComponent = undefined;
    ref.installedEditorComponent = undefined;
    editorInstalled = false;
    editorInstalledForHost = false;
  }
  function activate(ctx) {
    if (!effective || ref.active)
      return;
    const composerKeyHandler = ctx.ui.composer?.addKeyHandler;
    const publishWidget = (content) => {
      ctx.ui.setWidget("next-prompt", content, { placement: "belowEditor" });
    };
    const requestedRenderMode = effective.renderMode ?? "widget";
    const canReplaceEditor = typeof ctx.ui.setEditorComponent === "function" && typeof currentHost().CustomEditor === "function";
    const renderMode = (requestedRenderMode === "ghost" || requestedRenderMode === "both") && !canReplaceEditor ? "widget" : requestedRenderMode;
    if (renderMode !== requestedRenderMode && !ghostUnavailableNotified) {
      ghostUnavailableNotified = true;
      ctx.ui.notify("next-prompt: this OMP version removed the custom-editor API; ghost mode is unavailable, using the widget below the input", "warning");
    }
    let pendingPaste;
    const state = {
      suggestion: "",
      lastSuggestion: "",
      alternatives: [],
      altIndex: 0,
      acceptKey: effective.acceptKey ?? DEFAULT_ACCEPT_KEY,
      suggestKey: effective.suggestKey ?? DEFAULT_SUGGEST_KEY,
      requestSuggest: () => {
        manualSuggest(ctx);
      },
      renderMode,
      rearmDelayMs: effective.rearmDelayMs ?? DEFAULT_REARM_MS,
      rearmTimer: undefined,
      rearmCheckTimer: undefined,
      inputGeneration: 0,
      isIdleGetter: () => ctx.isIdle(),
      getEditorText: () => ctx.ui.getEditorText(),
      setEditorText: (text, modelGenerated) => {
        if (modelGenerated && host === "omp") {
          if (composerKeyHandler && blocksNumberedAttachmentReference(ctx, text))
            return false;
          const probeAttachments = currentHost().hasEditorAttachments;
          if (!composerKeyHandler && probeAttachments && / #\d+/.test(text) && probeAttachments(ctx.ui, text) !== false) {
            ctx.ui.notify("next-prompt: generated text skipped because it may restore a deleted attachment", "info");
            return false;
          }
        }
        pendingPaste = undefined;
        ctx.ui.setEditorText(text);
      },
      publishWidget,
      renderGhost: undefined,
      fallbackToWidget: undefined,
      abortInflight: () => {
        ref.inflight?.abort();
        ref.inflight = undefined;
      }
    };
    ref.state = state;
    const enhanceKeyValue = effective.enhanceKey ?? DEFAULT_ENHANCE_KEY;
    const enhanceRuntime = { showing: "none", pending: false };
    const showEnhanceHint = (kind, mode = "enhance") => {
      if (kind === undefined) {
        publishWidget(undefined);
        return;
      }
      const key = humanizeKey(enhanceKeyValue);
      const verb = {
        enhance: ["enhancing", "enhanced", "re-enhance"],
        sharpen: ["sharpening", "sharpened", "re-sharpen"],
        reframe: ["reframing", "reframed", "re-reframe"]
      }[mode];
      let line;
      if (kind === "classifying")
        line = `${DIM}\u2191 choosing mode\u2026${RESET}`;
      else if (kind === "enhancing")
        line = `${DIM}\u2191 ${verb[0]} prompt\u2026${RESET}`;
      else if (kind === "enhanced" || kind === "unchanged" || kind === "refused") {
        const order = enhanceRuntime.order;
        const hasNext = order && nextAutoCycleIndex(enhanceRuntime, (enhanceRuntime.cursor ?? -1) + 1) < order.length;
        const canRevert = kind === "enhanced" || enhanceRuntime.showing === "enhanced" && state.getEditorText() === enhanceRuntime.enhanced;
        const action = canRevert ? `${order ? `auto \xB7 ${key} ${hasNext ? "next mode" : "to restore original"}` : key} \xB7 Esc to revert` : hasNext ? `${key} next mode` : "";
        const outcome = kind === "enhanced" ? verb[1] : `${mode}: ${kind === "refused" ? "rewrite refused" : "nothing to change"}`;
        line = `${ACCENT}\u2191 ${outcome}${RESET}${DIM}${action ? `  (${action})` : ""}${RESET}`;
      } else
        line = `${ACCENT}\u2191 original${RESET}${DIM}  (${key} to ${enhanceRuntime.order ? "cycle modes again" : verb[2]})${RESET}`;
      publishWidget([line]);
    };
    const enhance = {
      enabled: (effective.enhanceEnabled ?? DEFAULT_ENHANCE_ENABLED) && !effective.computeDisabled,
      key: enhanceKeyValue,
      runtime: enhanceRuntime,
      trigger: (text, step) => {
        maybeEnhance(ctx, text, step);
      },
      showHint: showEnhanceHint,
      abort: () => {
        ref.enhanceInflight?.abort();
        ref.enhanceInflight = undefined;
      }
    };
    ref.enhance = enhance;
    const wantGhost = (renderMode === "ghost" || renderMode === "both") && !effective.computeDisabled;
    if (wantGhost && !editorInstalled) {
      const prior = ctx.ui.getEditorComponent?.();
      ref.priorEditorComponent = prior;
      const fallbackToWidget = () => {
        if (state.renderMode === "widget")
          return;
        state.renderMode = "widget";
        state.renderGhost = undefined;
        restoreEditor(ctx);
        ctx.ui.notify("next-prompt: ghost rendering failed (another extension owns the editor); fell back to widget mode", "warning");
        renderSuggestion(state);
      };
      state.fallbackToWidget = fallbackToWidget;
      try {
        const GhostEditor = ghostEditorClass();
        const ghostFactory = (tui, theme, kb) => {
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
        ctx.ui.setEditorComponent?.(ghostFactory);
        if (state.renderMode !== "widget") {
          editorInstalled = true;
          editorInstalledForHost = true;
        }
        if (prior) {
          ctx.ui.notify("next-prompt: another extension owns the editor; using ghost mode, falling back to widget only if ghost rendering fails", "warning");
        }
      } catch {
        fallbackToWidget();
      }
    }
    if (composerKeyHandler) {
      const handleKey = makeInputHandler(state, enhance, false);
      let composerHadLastKey = true;
      let pendingEscape;
      const flushEscape = () => {
        const escape = pendingEscape;
        pendingEscape = undefined;
        if (!escape || ref.state !== state || state.inputGeneration !== escape.generation)
          return;
        if (enhance.enabled && enhance.runtime.pending)
          revertEnhance(state, enhance);
        invalidateForEdit(state, escape.before, false, enhance);
      };
      const unsubComposer = composerKeyHandler((key) => {
        composerHadLastKey = true;
        if (key.kind === "release")
          return false;
        if (key.id === "escape" && pendingEscape?.raw === key.raw)
          pendingEscape = undefined;
        else
          flushEscape();
        pendingPaste = undefined;
        return handleKey(key.raw, key.id, false, key.kind === "repeat")?.consume === true;
      });
      const unsubDecorator = ctx.ui.composer?.addDecorator?.((text) => {
        const paste = pendingPaste;
        if (!paste || paste.before === text)
          return [];
        pendingPaste = undefined;
        queueMicrotask(() => {
          if (ref.state !== state || state.inputGeneration !== paste.generation)
            return;
          invalidateForEdit(state, paste.before, false, enhance);
        });
        return [];
      });
      const unsubRaw = ctx.ui.onTerminalInput((data) => {
        flushEscape();
        if (data.startsWith("\x1B[200~")) {
          if (pendingPaste?.generation !== state.inputGeneration) {
            pendingPaste = { before: state.getEditorText(), generation: state.inputGeneration };
          }
          return;
        }
        if (isKittyKeyRelease(data))
          return;
        const composerFocused = composerHadLastKey;
        composerHadLastKey = false;
        if (!composerFocused)
          return;
        const preempted = omp19PreemptedKey(data);
        if (preempted === "left" && (!state.suggestion || !state.isIdleGetter() || state.getEditorText().length !== 0))
          return;
        if (!preempted)
          return;
        if (!handleKey(data, preempted, preempted === "escape")?.consume) {
          if (preempted === "escape") {
            pendingEscape = {
              raw: data,
              before: state.getEditorText(),
              generation: state.inputGeneration
            };
            queueMicrotask(flushEscape);
          }
          return;
        }
        composerHadLastKey = true;
        return { consume: true };
      });
      ref.unsubInput = () => {
        pendingEscape = undefined;
        pendingPaste = undefined;
        unsubDecorator?.();
        unsubComposer();
        unsubRaw();
      };
    } else {
      ref.unsubInput = ctx.ui.onTerminalInput(makeInputHandler(state, enhance));
    }
    ref.active = true;
  }
  function deactivate(ctx) {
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
  function updateStatusBadge(ctx) {
    const on = ref.sessionEnabled && ref.active;
    try {
      ctx.ui.setStatus?.("next-prompt", on ? "\u21B3 suggest" : undefined);
    } catch {}
  }
  const initializeSession = (_e, ctx) => {
    reset();
    ref.unsubInput?.();
    ref.unsubInput = undefined;
    ref.active = false;
    ref.priorEditorComponent = undefined;
    ref.installedEditorComponent = undefined;
    notifiedFallback.value = false;
    ghostUnavailableNotified = false;
    editorInstalled = false;
    if (!isInteractiveContext(ctx)) {
      ref.state = undefined;
      ref.enhance = undefined;
      ref.sessionEnabled = false;
      effective = undefined;
      return;
    }
    if (host === "omp" && editorInstalledForHost) {
      try {
        ctx.ui.setEditorComponent?.(undefined);
      } catch {}
      editorInstalledForHost = false;
    }
    effective = loadEffectiveConfig(ctx.cwd, {
      projectTrusted: projectTrustedForHost(ctx)
    });
    ref.sessionEnabled = effective.enabled;
    if (!ref.sessionEnabled) {
      ref.state = undefined;
      ref.enhance = undefined;
      updateStatusBadge(ctx);
      return;
    }
    if (effective.computeDisabled) {
      ctx.ui.notify("next-prompt: invalid privacy-sensitive config; suggestions disabled", "warning");
    }
    activate(ctx);
    updateStatusBadge(ctx);
  };
  api.on("session_start", initializeSession);
  if (host === "omp")
    api.on("session_switch", initializeSession);
  if (host === "omp") {
    api.on("agent_end", (event, ctx) => {
      if (event?.willContinue === true) {
        return;
      }
      const p = handleSettled(ctx);
      if (ompCompletionModuleOverride)
        return p;
    });
  } else {
    api.on("agent_settled", (_e, ctx) => {
      return handleSettled(ctx);
    });
  }
  async function handleSettled(ctx) {
    try {
      if (!isInteractiveContext(ctx))
        return;
      if (!ref.state || !effective)
        return;
      effective = loadEffectiveConfig(ctx.cwd, {
        projectTrusted: projectTrustedForHost(ctx)
      });
      if (effective.computeDisabled)
        return;
      if (!ref.sessionEnabled)
        return;
      if ((effective.autoSuggest ?? DEFAULT_AUTO_SUGGEST) === false)
        return;
      if (host === "pi" && !ctx.isIdle())
        return;
      if (ctx.ui.getEditorText().length > 0)
        return;
      await maybeCompute(ctx);
    } catch (err) {
      console.warn("next-prompt: settled-turn handler failed", err);
    }
  }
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
  async function manualSuggest(ctx) {
    try {
      if (!isInteractiveContext(ctx))
        return;
      if (!ref.state || !effective)
        return;
      effective = loadEffectiveConfig(ctx.cwd, {
        projectTrusted: projectTrustedForHost(ctx)
      });
      if (effective.computeDisabled)
        return;
      if (!ref.sessionEnabled) {
        ctx.ui.notify("next-prompt: suggestions OFF for this session \u2014 /autosuggest-reply on to enable", "info");
        return;
      }
      if (!ctx.isIdle()) {
        ctx.ui.notify("next-prompt: agent busy \u2014 try again when idle", "info");
        return;
      }
      if (ctx.ui.getEditorText().length > 0)
        return;
      await maybeCompute(ctx, { manual: true });
    } catch (err) {
      console.warn("next-prompt: manual suggest failed", err);
    }
  }
  async function maybeCompute(ctx, opts) {
    if (!ref.state || !effective)
      return;
    const state = ref.state;
    ref.inflight?.abort();
    const ac = new AbortController;
    ref.inflight = ac;
    const generation = state.inputGeneration;
    if (!opts?.manual) {
      if (shouldTrigger(ctx.sessionManager.getBranch(), host === "omp" ? true : ctx.isIdle(), ctx.ui.getEditorText()) !== "compute") {
        return;
      }
    }
    const resolved = resolveSuggestionModel(ctx, effective, notifiedFallback);
    if (!resolved.model)
      return;
    const transcript = buildTranscript(ctx.sessionManager.getBranch(), effective);
    const messages = buildMessages(transcript);
    const systemPrompt = buildSuggestionSystemPrompt(effective.systemPrompt);
    const context = {
      systemPrompt: host === "omp" ? [systemPrompt] : systemPrompt,
      messages
    };
    const isManual = opts?.manual === true;
    const clearManualHint = () => {
      if (isManual && ref.inflight === ac && generation === state.inputGeneration) {
        clearSuggesting(state);
      }
    };
    if (isManual)
      showSuggesting(state);
    let resp;
    const SUGGESTION_TIMEOUT_MS = 20000;
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      ac.abort();
    }, SUGGESTION_TIMEOUT_MS);
    try {
      resp = await completeSuggestion(host, ctx, resolved.model, context, {
        signal: ac.signal,
        reasoning: effective.thinking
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
    const raw = resp.content.filter((c) => c.type === "text").map((c) => c.text).join(`
`);
    const batch = parseSuggestionBatch(raw, effective, transcript);
    if (isManual)
      state.suggesting = false;
    if (batch.length > 0 && ref.state === state) {
      showSuggestionBatch(state, batch, generation, host === "pi");
    }
    if (isManual && !state.suggestion && ref.state === state) {
      if (generation === state.inputGeneration)
        state.publishWidget(undefined);
    }
    if (ref.inflight === ac)
      ref.inflight = undefined;
  }
  function finishEnhance(enhance, ac, outcome) {
    if (ref.enhanceInflight !== ac)
      return;
    ref.enhanceInflight = undefined;
    const rt = enhance.runtime;
    rt.pending = false;
    if (outcome)
      enhance.showHint(outcome.kind, outcome.mode);
    else if (rt.showing !== "none")
      enhance.showHint(rt.showing, rt.mode);
    else
      enhance.showHint(undefined);
  }
  const CLASSIFY_TIMEOUT_MS = 8000;
  async function classifyDraft(ctx, model, body, parent, canDispatch) {
    const cac = new AbortController;
    const abort = () => cac.abort();
    if (parent.signal.aborted)
      return;
    parent.signal.addEventListener("abort", abort, { once: true });
    const cancelled = new Promise((resolve) => {
      cac.signal.addEventListener("abort", () => resolve(undefined), { once: true });
    });
    const timer = setTimeout(abort, CLASSIFY_TIMEOUT_MS);
    try {
      const resp = await Promise.race([
        cancelled,
        completeSuggestion(host, ctx, model, {
          systemPrompt: host === "omp" ? [CLASSIFY_SYSTEM_PROMPT] : CLASSIFY_SYSTEM_PROMPT,
          messages: buildMessages(body)
        }, host === "pi" && model.api === "openai-completions" ? { signal: cac.signal, reasoningEffort: "minimal" } : { signal: cac.signal, reasoning: "minimal" }, canDispatch)
      ]);
      if (cac.signal.aborted || resp?.stopReason !== "stop")
        return;
      return parseEnhanceMode(resp.content.filter((c) => c.type === "text").map((c) => c.text).join(`
`));
    } catch {
      return;
    } finally {
      clearTimeout(timer);
      parent.signal.removeEventListener("abort", abort);
    }
  }
  async function maybeEnhance(ctx, text, step) {
    if (!ref.state || !effective || !ref.enhance)
      return;
    const state = ref.state;
    const enhance = ref.enhance;
    if (!enhance.enabled || text.trim().length === 0)
      return;
    const readConfig = () => loadEffectiveConfig(ctx.cwd, {
      projectTrusted: projectTrustedForHost(ctx)
    });
    const config = readConfig();
    if (config.computeDisabled || config.enhanceEnabled === false)
      return;
    const editorText = step?.editorText ?? text;
    const legacyMarker = /\[(?:Paste|Image|Video) #\d+(?:,[^\]\r\n]*)?\]/;
    const ompComposer = host === "omp" && ctx.ui.composer?.addKeyHandler !== undefined;
    if (ompComposer && blocksNumberedAttachmentReference(ctx, text))
      return;
    if (host === "omp" && !ompComposer) {
      const compactMarker = /(?:[\uD83D\uDCF7\uD83C\uDFAC\uD83D\uDCC4\uf03e\uf008\uf15c]|(?<![\w./-])(?:img|vid|txt)) #[1-9]\d*/u;
      const glyphs = ["chip.image", "chip.video", "chip.paste"].map((key) => ctx.ui.theme?.symbol?.(key)).filter((glyph) => Boolean(glyph));
      const numberedReferences = / #[1-9]\d*/g;
      const hasAttachment = (draft) => legacyMarker.test(draft) || compactMarker.test(draft) || [...draft.matchAll(numberedReferences)].some(({ index }) => glyphs.some((glyph) => {
        const prefix = draft.slice(0, index);
        return prefix.endsWith(glyph) && (!/^\w/.test(glyph) || !/[\w./-]$/.test(prefix.slice(0, -glyph.length)));
      }));
      const probeAttachments = currentHost().hasEditorAttachments;
      const attachmentState = probeAttachments && / #[1-9]\d*/.test(editorText) ? probeAttachments(ctx.ui) : false;
      if (hasAttachment(text) || hasAttachment(editorText) || attachmentState === true) {
        ctx.ui.notify("next-prompt: enhance skipped: the draft holds a collapsed paste or attachment; expand or remove it first", "info");
        return;
      }
      if (attachmentState === undefined)
        return;
    }
    let request = buildEnhanceRequest(text, config.enhanceSystemPrompt, step?.mode);
    if (request.explicit && request.body.trim().length === 0) {
      ctx.ui.notify(`next-prompt: type your prompt after /${request.mode}`, "info");
      return;
    }
    ref.enhanceInflight?.abort();
    const ac = new AbortController;
    ref.enhanceInflight = ac;
    const stale = () => ac.signal.aborted || ref.enhanceInflight !== ac || ref.state !== state;
    const resolved = resolveSuggestionModel(ctx, config, notifiedFallback);
    if (!resolved.model) {
      ctx.ui.notify("next-prompt: no model available to enhance", "warning");
      finishEnhance(enhance, ac);
      return;
    }
    const destination = destinationOf(resolved.model);
    const canDispatch = () => {
      if (stale() || state.getEditorText() !== editorText)
        return false;
      const current = readConfig();
      if (current.computeDisabled || current.enhanceEnabled === false)
        return false;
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
      const picked = await classifyDraft(ctx, resolved.model, redacted, ac, canDispatch);
      if (!canDispatch()) {
        finishEnhance(enhance, ac);
        return;
      }
      if (picked === undefined) {
        ctx.ui.notify("next-prompt: could not pick a mode; polishing only", "info");
      }
      mode = picked ?? "enhance";
      request = buildEnhanceRequest(text, picked === undefined ? undefined : config.enhanceSystemPrompt, mode);
    }
    enhance.showHint("enhancing", mode);
    if (stale()) {
      finishEnhance(enhance, ac);
      return;
    }
    const systemPrompt = request.systemPrompt;
    const context = {
      systemPrompt: host === "omp" ? [systemPrompt] : systemPrompt,
      messages: buildMessages(redacted)
    };
    let resp;
    const ENHANCE_TIMEOUT_MS = 20000;
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      ac.abort();
    }, ENHANCE_TIMEOUT_MS);
    try {
      resp = await completeSuggestion(host, ctx, resolved.model, context, { signal: ac.signal, reasoning: config.thinking }, canDispatch);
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
    const raw = resp.content.filter((c) => c.type === "text").map((c) => c.text).join(`
`);
    const trimmedReply = raw.trim();
    const echoesEditor = trimmedReply === text.trim();
    const echoesBody = trimmedReply === request.body.trim();
    const enhanced = sanitizeEnhancedPrompt(raw);
    const unchanged = enhanced === text || echoesEditor;
    const alreadyClear = enhanced.length === 0 || unchanged || enhanced === request.body || echoesBody;
    const rt = enhance.runtime;
    const editorMatches = ctx.ui.getEditorText() === editorText;
    let rejected = false;
    if (enhanced.length > 0 && !unchanged && editorMatches) {
      if (alreadyClear && request.explicit) {
        state.setEditorText(request.body);
      } else if (!alreadyClear) {
        rejected = state.setEditorText(enhanced, true) === false;
        if (!rejected) {
          rt.enhanced = enhanced;
          rt.mode = mode;
          rt.showing = "enhanced";
        }
      }
    }
    if (auto && editorMatches) {
      if (step === undefined) {
        rt.order = enhanceCycleFrom(mode);
        rt.results = {};
        rt.cursor = 0;
      }
      rt.results[mode] = alreadyClear || rejected ? null : enhanced;
      if (step !== undefined && rt.order)
        rt.cursor = rt.order.indexOf(mode);
    }
    if (alreadyClear && editorMatches && step === undefined) {
      ctx.ui.notify("next-prompt: prompt already clear", "info");
    }
    const outcome = rejected ? "refused" : auto && alreadyClear && editorMatches ? "unchanged" : undefined;
    finishEnhance(enhance, ac, outcome && { kind: outcome, mode });
    if (alreadyClear && editorMatches && step !== undefined) {
      stepAutoCycle(state, enhance, editorText);
    }
  }
  async function completeSuggestion(hostKind, ctx, model, context, options, canDispatch) {
    if (hostKind === "pi") {
      if (canDispatch && !canDispatch())
        return;
      return ctx.modelRegistry.complete(model, context, options);
    }
    const mod = await loadOmpCompletionModule();
    if (options.signal?.aborted || canDispatch && !canDispatch())
      return;
    if (!mod.completeSimple) {
      ctx.ui.notify("next-prompt: OMP completion API unavailable; suggestions disabled", "warning");
      return;
    }
    return mod.completeSimple(model, context, {
      apiKey: ctx.modelRegistry.resolver?.(model),
      signal: options.signal,
      reasoning: options.reasoning
    });
  }
  function enableForSession(ctx) {
    effective = loadEffectiveConfig(ctx.cwd, {
      projectTrusted: projectTrustedForHost(ctx)
    });
    ref.sessionEnabled = true;
    if (effective.computeDisabled) {
      ctx.ui.notify("next-prompt: enabled, but the current config is privacy-invalid \u2014 suggestions stay disabled until you fix it", "warning");
    }
    if (!ref.active)
      activate(ctx);
    updateStatusBadge(ctx);
    ctx.ui.notify("next-prompt: suggestions ON for this session", "info");
  }
  function disableForSession(ctx) {
    ref.sessionEnabled = false;
    if (ref.active)
      deactivate(ctx);
    updateStatusBadge(ctx);
    ctx.ui.notify("next-prompt: suggestions OFF for this session", "info");
  }
  function showStatus(ctx) {
    const cfg = loadEffectiveConfig(ctx.cwd, {
      projectTrusted: projectTrustedForHost(ctx)
    });
    const on = ref.sessionEnabled && ref.active;
    const model = cfg.model ? `${cfg.model.provider}/${cfg.model.model}` : "(active model)";
    const enhanceOn = cfg.enhanceEnabled ?? DEFAULT_ENHANCE_ENABLED ? cfg.enhanceKey ?? DEFAULT_ENHANCE_KEY : "off";
    const auto = cfg.autoSuggest ?? DEFAULT_AUTO_SUGGEST ? "auto" : `manual (${cfg.suggestKey ?? DEFAULT_SUGGEST_KEY})`;
    const lines = [
      `next-prompt: this session ${on ? "ON" : "OFF"} (default ${cfg.enabled ? "on" : "off"}) \u2014 /autosuggest-reply ${on ? "off" : "on"} to toggle`,
      `  model ${model} \xB7 render ${ref.state?.renderMode ?? cfg.renderMode ?? "widget"} \xB7 thinking ${cfg.thinking ?? "model default"}`,
      `  trigger ${auto} \xB7 accept ${cfg.acceptKey ?? DEFAULT_ACCEPT_KEY} \xB7 enhance ${enhanceOn}`
    ];
    if (cfg.computeDisabled)
      lines.push("  \u26A0 privacy-invalid config: suggestions disabled until fixed");
    ctx.ui.notify(lines.join(`
`), "info");
  }
  async function runConfigure(ctx) {
    const next = await configureInteractively(ctx, loadConfig(ctx.cwd));
    if (!next)
      return;
    const saved = saveConfig(next);
    if (!saved.saved) {
      ctx.ui.notify("next-prompt: failed to save config; changes not applied", "error");
      return;
    }
    ctx.ui.notify("next-prompt: config saved \u2014 reloading", "info");
    await ctx.reload?.();
  }
  const SUBCOMMANDS = [
    { value: "on", label: "on", description: "Enable suggestions for this session" },
    { value: "off", label: "off", description: "Disable suggestions for this session" },
    { value: "suggest", label: "suggest", description: "Compute suggestions now (manual trigger)" },
    { value: "status", label: "status", description: "Show current status" },
    { value: "configure", label: "configure", description: "Open the settings wizard" }
  ];
  api.registerCommand("autosuggest-reply", {
    description: "Control omp-autosuggest-reply (on | off | suggest | status | configure)",
    getArgumentCompletions: (prefix) => {
      const p = prefix.trim().toLowerCase();
      return SUBCOMMANDS.filter((s) => s.value.startsWith(p));
    },
    handler: async (args, ctx) => {
      if (!isInteractiveContext(ctx)) {
        ctx.ui.notify("next-prompt: /autosuggest-reply requires interactive mode", "error");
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
          ctx.ui.notify(`next-prompt: unknown subcommand "${sub}" \u2014 use on | off | suggest | status | configure`, "error");
      }
    }
  });
}
function createNextPromptExtension(adapter) {
  activeHost = adapter;
  return (pi) => {
    activeHost = adapter;
    nextPromptExtension(pi);
  };
}
async function configureInteractively(ctx, current) {
  const update = {};
  const enabledOn = await ctx.ui.confirm(`next-prompt: start new sessions with suggestions ON by default? [${current.enabled ?? DEFAULT_ENABLED}]`, "Yes = sessions begin with suggestions on. No = sessions begin off; turn on per session with /autosuggest-reply on.");
  update.enabled = enabledOn;
  const models = ctx.modelRegistry.getAvailable().map((m) => formatModelOption(m));
  const currentLabel = current.model ? formatModelOption({ ...current.model, id: current.model.model }) : "(use current model)";
  const modelPick = await ctx.ui.select(`next-prompt: suggestion model [${currentLabel}]`, ["(use current model)", ...models]);
  if (modelPick === undefined)
    return;
  if (modelPick === "(use current model)")
    update.model = undefined;
  else
    update.model = parseModelOption(modelPick);
  const renderOptions = [
    "ghost \u2014 inline greyed text in the input box",
    "widget \u2014 colored line below the input box",
    "both \u2014 inline ghost AND the below-editor line"
  ];
  const currentRenderLabel = current.renderMode ?? "widget";
  const renderPick = await ctx.ui.select(`next-prompt: render mode [${currentRenderLabel}]`, renderOptions);
  if (renderPick)
    update.renderMode = renderPick.split(" \u2014 ")[0];
  const thinkPick = await ctx.ui.select(`next-prompt: thinking level [${current.thinking ?? "(unset)"}]`, [...THINKING_OPTIONS]);
  if (thinkPick)
    update.thinking = thinkPick === THINKING_OPTIONS[0] ? undefined : thinkPick;
  const acceptPick = await ctx.ui.input(`next-prompt: accept key [${current.acceptKey ?? DEFAULT_ACCEPT_KEY}]`, current.acceptKey ?? DEFAULT_ACCEPT_KEY);
  if (acceptPick)
    update.acceptKey = acceptPick.trim();
  const rearmPick = await ctx.ui.input(`next-prompt: re-arm delay ms [${current.rearmDelayMs ?? DEFAULT_REARM_MS}]`, String(current.rearmDelayMs ?? DEFAULT_REARM_MS));
  if (rearmPick) {
    const n = Number(rearmPick.trim());
    if (Number.isInteger(n) && n >= MIN_REARM_DELAY && n <= 60000)
      update.rearmDelayMs = n;
  }
  const trPick = await ctx.ui.input(`next-prompt: max transcript chars [${current.maxTranscriptChars ?? DEFAULT_MAX_TRANSCRIPT}]`, String(current.maxTranscriptChars ?? DEFAULT_MAX_TRANSCRIPT));
  if (trPick) {
    const n = Number(trPick.trim());
    if (Number.isInteger(n) && n >= MIN_TRANSCRIPT_CHARS && n <= MAX_TRANSCRIPT_CHARS)
      update.maxTranscriptChars = n;
  }
  const rtPick = await ctx.ui.input(`next-prompt: max recent turns sent in transcript (empty = all) [${current.maxRecentTurns ?? "all"}]`, current.maxRecentTurns === undefined ? "" : String(current.maxRecentTurns));
  if (rtPick && rtPick.trim().length > 0) {
    const n = Number(rtPick.trim());
    if (Number.isInteger(n) && n >= MIN_RECENT_TURNS && n <= MAX_RECENT_TURNS)
      update.maxRecentTurns = n;
  }
  const sgPick = await ctx.ui.input(`next-prompt: max suggestion chars [${current.maxSuggestionChars ?? DEFAULT_MAX_SUGGESTION}]`, String(current.maxSuggestionChars ?? DEFAULT_MAX_SUGGESTION));
  if (sgPick) {
    const n = Number(sgPick.trim());
    if (Number.isInteger(n) && n >= MIN_SUGGESTION_CHARS && n <= MAX_SUGGESTION_CHARS)
      update.maxSuggestionChars = n;
  }
  const cross = await ctx.ui.confirm(`next-prompt: allow cross-provider suggestion (sends transcript to a different provider)? [${current.allowCrossProvider ?? DEFAULT_ALLOW_CROSS_PROVIDER}]`, "Yes = always use the configured model, including a different provider, endpoint, or model route. No = fall back to the current model.");
  update.allowCrossProvider = cross;
  const enhanceOn = await ctx.ui.confirm(`next-prompt: enable enhance-prompt keybinding? [${current.enhanceEnabled ?? DEFAULT_ENHANCE_ENABLED}]`, "Yes = a keybinding rewrites your current prompt in place for clarity (same key or Esc reverts). No = disable.");
  update.enhanceEnabled = enhanceOn;
  const enhanceKeyPick = await ctx.ui.input(`next-prompt: enhance key [${current.enhanceKey ?? DEFAULT_ENHANCE_KEY}]`, current.enhanceKey ?? DEFAULT_ENHANCE_KEY);
  if (enhanceKeyPick)
    update.enhanceKey = enhanceKeyPick.trim();
  const autoOn = await ctx.ui.confirm(`next-prompt: auto-suggest after every settled turn? [${current.autoSuggest ?? DEFAULT_AUTO_SUGGEST}]`, "Yes = compute after each settled turn (spends quota per turn). No = manual only via the suggest key or /autosuggest-reply suggest.");
  update.autoSuggest = autoOn;
  const suggestKeyPick = await ctx.ui.input(`next-prompt: suggest key [${current.suggestKey ?? DEFAULT_SUGGEST_KEY}]`, current.suggestKey ?? DEFAULT_SUGGEST_KEY);
  if (suggestKeyPick)
    update.suggestKey = suggestKeyPick.trim();
  return update;
}

// src/entry-pi.ts
var adapter = {
  configDirName: CONFIG_DIR_NAME,
  getAgentDir,
  cursorMarker: CURSOR_MARKER,
  matchesKey: (data, keyId) => matchesKey(data, keyId),
  visibleWidth,
  truncateToWidth: (text, maxWidth) => truncateToWidth(text, maxWidth, ""),
  CustomEditor
};
var extension = createNextPromptExtension(adapter);
var entry_pi_default = extension;
export {
  suggestionKey,
  suggestionCodePointCap,
  shouldTrigger,
  setOmpCompletionModuleForTests,
  saveConfig,
  sanitizeTerminalText,
  sanitizeSuggestion,
  sanitizeEnhancedPrompt,
  sameDestination,
  revertEnhance,
  resolveSuggestionModel,
  resetEnhanceRuntime,
  redactSecrets,
  projectTrustedForHost,
  parseSuggestionBatch,
  parseModelOption,
  overlayGhost,
  omp19PreemptedKey,
  matchesAcceptKeyRaw,
  loadEffectiveConfig,
  loadConfigDetailed,
  loadConfig,
  isRightArrow,
  isLeftArrow,
  isKittyKeyRelease,
  isInteractiveContext,
  humanizeKey,
  handleEnhanceKey,
  ghostEditorClass,
  formatSuggestionHint,
  formatModelOption,
  detectHost,
  destinationOf,
  entry_pi_default as default,
  createNextPromptExtension,
  configureInteractively,
  buildTranscript,
  buildMessages,
  buildEnhanceRequest,
  THINKING_OPTIONS,
  SYSTEM_PROMPT,
  SUGGESTION_BATCH_SIZE,
  ENHANCE_SYSTEM_PROMPT,
  DEFAULT_SUGGEST_KEY,
  DEFAULT_REARM_MS,
  DEFAULT_ENHANCE_KEY,
  DEFAULT_ENHANCE_ENABLED,
  DEFAULT_ENABLED,
  DEFAULT_AUTO_SUGGEST,
  DEFAULT_ALLOW_CROSS_PROVIDER,
  DEFAULT_ACCEPT_KEY
};
