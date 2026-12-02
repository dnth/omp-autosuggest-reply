# omp-autosuggest-reply

Fork of [gamaraan/next-prompt-extension](https://github.com/gamaraan/next-prompt-extension)
with a **decision-gated suggestion carousel**: after a turn settles, one model
call classifies whether the latest agent message needs user input and, when it
does, returns up to three likely replies. Left/right (or **Alt+<** / **Alt+>**)
wrap that turn's list; **Enter** fills the box without sending.

**Suggestion carousel — Oh My Pi (OMP)**

![Oh My Pi: after a turn settles, arrows or Alt+< / Alt+> cycle through up to three next-prompt suggestions and Enter fills the editor without sending](demo.gif)

**Suggestion carousel — Pi**

![Pi 0.84.1: after a turn settles, arrows cycle through three next-prompt suggestions and Enter fills the editor without sending](pi-demo.gif)

**Earlier enhance toggle — Oh My Pi (OMP)**

![Oh My Pi: Ctrl+Up rewrites the typed prompt for clarity without changing its intent; Ctrl+Up or Esc restores the original](enhance.gif)

**Earlier enhance toggle — Pi**

![Pi 0.84.1: Ctrl+Up rewrites the typed prompt for clarity without changing its intent and toggles between the original and enhanced text](pi-enhance.gif)

A [pi](https://github.com/earendil-works/pi-coding-agent) / [Oh My Pi](https://github.com/oh-my-pi) (OMP)
coding-agent extension that, after an agent turn fully settles and the input
editor is empty, asks the suggestion model whether the latest agent message
needs the user to decide, confirm, clarify, provide missing information, or
take an action. It shows up to three likely replies when the model finds one of
those needs; a `NONE` result renders nothing.

### Render modes

- **`widget`** (default) — a colored below-editor line:
  `↳ next: <suggestion>  (Enter · 1/3 ←→)`
- **`ghost`** — inline greyed ghost text **in the input box** (renders even when the
  editor is unfocused, e.g. after switching tabs/apps)
- **`both`** — inline ghost AND the below-editor widget simultaneously

> **Editor coexistence.** `ghost` and `both` work on OMP 18 and Pi. On OMP 19,
> they fall back to `widget` and show a warning once per session. Pi and OMP
> 18.22.2 warn if another custom editor is already installed and still try
> ghost mode. If ghost installation or rendering fails, Pi restores the
> captured prior editor while it still owns the input. OMP 18 restores the
> default editor. Both fall back to the widget.

Accept with **Enter** (default; configurable) to fill the input box — the first
press does not send. While a suggestion is showing and the editor is empty,
**left** / **right** or **Alt+<** / **Alt+>** wrap through that turn's batch
(one model call, up to 3 distinct lines). A new settle discards the previous
batch. Escape, up/down, and typing dismiss the suggestion. See the
[OMP 19 input limitations](#omp-19-input-limitations) for host-handled edits.
Backspace to empty re-arms the last suggestion after a short delay (no new
model call). No suggestion while streaming; the suggestion is cleared and any
in-flight model call aborted the instant you submit, start a turn, or the
agent starts.

> **Opt-in — off by default, per session.** The extension makes no background
> model calls and installs no key handler or custom editor until it
> is turned on; the settle subscription remains registered but gated to a no-op.
> Toggle it live for the current session at any turn with `/autosuggest-reply on`
> (and `off`) — the same way `/advisor` works, with no file editing and no reload.
> The config `enabled` field sets the per-session **default** (see Configure).
> Useful when you run many sessions and only want suggestions in the ones you type in.
> Headless/background sessions, including subagents, never compute regardless.

## Suggestion carousel

> **Manual mode (saves quota).** Set `"autoSuggest": false` and nothing
> computes on settle — press **Ctrl+Down** (configurable `suggestKey`) on an
> empty editor or run `/autosuggest-reply suggest` to compute one batch on
> demand. While it runs, the widget shows `↳ suggesting…`. No background model
> calls otherwise.

Each settled turn is one model call. The built-in prompt asks the model whether
the latest agent message requires a user reply. It instructs the model to return
`NONE` for completed work, answers, explanations, status updates, and optional
follow-up invitations that require no input. A `NONE` result renders nothing;
otherwise the model returns one batch of up to three distinct one-line replies
and shows the first. This is a semantic, model-evaluated gate, so classification
quality depends on the selected model.

Each reply is one clear action or decision, and the model reuses the agent's own
wording instead of inventing its own. When the latest agent message offers an
exact reply phrase — for example `Say "merge 304"` — the first suggestion is
that phrase verbatim, without the quotes or the word `Say`. Otherwise replies
stay terse: 1 to 6 words, imperative, reusing the agent's labels, numbers and
option ids (`merge 304`, `BS1 yes`, `file it`). Regardless of a custom
`systemPrompt`, a reply that exactly repeats a user or assistant transcript
line is dropped; an offered phrase embedded inside a longer transcript line is
not such an echo and survives.

- **Right** / **Left**, or **Alt+>** / **Alt+<**, wrap through that turn's list.
  There is no extra model call and no browsing of previous turns.
- A new settle, submit, `/new`, or agent start discards the previous batch.
- **Enter** (default; configurable) fills the editor with the currently shown
  item and does not submit. A second Enter sends the filled prompt.
- The hint is `(Enter · ←→)` for a single suggestion and `(Enter · 2/3 ←→)` when
  the batch has more than one item.

## Enhance prompt

**Ctrl+Up is the only key you need** (configurable `enhanceKey`, default
`ctrl+up`). Type a draft and press it. next-prompt reads the draft, picks a
rewrite mode, and applies any rewrite in place. The line under the editor names
the mode, even if it finds nothing to change.

| Mode | Picked when the draft is | Result |
|---|---|---|
| `reframe` | unclear, or aimed at the wrong problem | a rewritten description that names the problem in expert terms and adds a short clause for another plausible reading when the description is ambiguous |
| `sharpen` | clear but loose: missing constraints, scope, or success criteria | same goal and scope, with the primary material, methods, tools, and independent checks a professional would use. Asks the agent to prototype what an experiment can settle when the draft allows it, and leaves preference calls to you |
| `enhance` | already solid | same meaning, cleaner grammar, wording, and structure |

- One model call classifies the draft first using the same model as the rewrite
  and an 8-second timeout. The extension requests minimal reasoning effort
  through the host API. When unsure, the classifier favors the lighter touch
  (`enhance` over `sharpen` over `reframe`).
- If classification fails, times out, or returns an unrecognized reply, a notice
  appears and the rewrite falls back to built-in polish. See
  [`enhanceSystemPrompt`](#config-file) for how the fallback handles custom prompts.

Press **Ctrl+Up** again on the same draft to cycle to the next mode. Each mode
rewrites your original draft, not the previous rewrite. The order starts at the
pick and follows reframe, sharpen, enhance, wrapping around (a pick of `sharpen`
goes to `enhance`, then `reframe`). A mode that finds nothing to change is skipped.
After the last mode the press restores your original, and the next press replays
the cached rewrites without another model call. **Esc** restores the original
and clears the cycle. Changing the text clears the cycle too. Moving the cursor
alone keeps it. The next press after a change classifies the edited draft.

- Both classification and rewriting receive only your draft with secrets
  redacted. The conversation transcript stays out of both requests.
- Uses the same model resolution and `allowCrossProvider` setting as suggestions
  (see Security). No separate prompt appears for a different destination.
- The key works on a draft even while the agent is running. Submitting, a new
  turn, or agent start aborts in-flight enhancement.
- On OMP, expand collapsed pastes or remove attachments before enhancing. The
  extension guards drafts with attachment markers or chips. It also checks
  generated rewrites and accepted suggestions before inserting them, to avoid
  restoring or introducing an attachment reference. On OMP 19, the guard treats
  a space followed by `#` and digits (for example, ` #12`) as a possible
  attachment in both the draft and generated text.
- Disable with `"enhanceEnabled": false`.

### Override the mode

To force a mode, start the editor text with `/enhance`, `/sharpen`, or `/reframe`
followed by whitespace and your draft, then press **Ctrl+Up**. An explicit
override goes straight to the rewrite. Ctrl+Up toggles between the rewrite and
the original with its prefix. The enhancer strips the command and one separator
before redacting and sending the draft. If the model echoes just the draft body,
the enhancer removes the prefix without caching a rewrite.

```text
/sharpen write a migration guide for the v2 config format
/reframe the settings page saves some fields right away and others only on submit, and people lose edits
/enhance fix teh parser bug i think its in the tokenizer
```

A prefix followed only by whitespace or nothing prompts you to add text and
makes no model call. See the [config file settings](#config-file) for
`enhanceSystemPrompt`. The `sharpen` and `reframe` prompts are adapted from
[pstack](https://github.com/backnotprop/pstack)'s `/sharpen` and `/reframe` skills
(MIT, © 2026 Lauren Tan). pstack runs them inside an agent that can read your files
and the web; here the model sees only the typed text, so `/reframe` cites no links
and does not read your code.

## Install

Pi and OMP auto-discover extensions from standard locations. Install this fork
from GitHub so you get the batch carousel.

### From GitHub (this fork)

The source repository is [`dnth/omp-autosuggest-reply`](https://github.com/dnth/omp-autosuggest-reply):

```bash
pi install git:github.com/dnth/omp-autosuggest-reply
```

To pin a branch, tag, or commit, append the reference:

```bash
pi install git:github.com/dnth/omp-autosuggest-reply@main
```

### OMP 19.3.0

Install through the OMP plugin manager (observed from `omp plugin --help` /
`omp plugin install --dry-run`):

```bash
omp plugin install github:dnth/omp-autosuggest-reply
```

Pin a branch, tag, or commit the same way:

```bash
omp plugin install github:dnth/omp-autosuggest-reply@main
```

After installing, run `omp plugin doctor` and confirm zero plugin errors.

### OMP 18.22.x

Clone the repository and load its OMP 18 entry directly:

```bash
git clone https://github.com/dnth/omp-autosuggest-reply.git
omp --extension ./omp-autosuggest-reply/omp18/next-prompt.ts
```

| Host | Entry file | How it is installed on that host |
| --- | --- | --- |
| OMP 19 | `next-prompt.ts` (repo root) | `omp.extensions` via `omp plugin install` |
| OMP 18 | `omp18/next-prompt.ts` | `--extension` with the local checkout |
| Pi | `pi/next-prompt.ts` | `pi.extensions` via `pi install`, or a single-file copy |

Both OMP entries use relative imports into `src/`. Keep the checkout's directory
layout when moving or updating it.

### Manual — copy the file

Copy `pi/next-prompt.ts` (the self-contained Pi bundle) into your global pi extensions directory:

```bash
cp pi/next-prompt.ts ~/.pi/agent/extensions/next-prompt.ts
```

Or, for a single project only, place it in the project-local extensions directory
(loads after the project is trusted):

```bash
cp pi/next-prompt.ts .pi/extensions/next-prompt.ts
```

### Manual — reference from settings

Add the path to the `extensions` array in `~/.pi/agent/settings.json`:

```json
{
  "extensions": [
    "/path/to/omp-autosuggest-reply/pi/next-prompt.ts"
  ]
}
```

Restart `pi` (or start a new session) after installing.

## Configure

### Command: `/autosuggest-reply <on|off|suggest|status|configure>`

Mirrors `/advisor`. Control the extension per session, at any turn:

- **`on`** / **`off`** — enable or disable suggestions (and enhance) for the
  current session immediately. This is the primary control; it overrides the
  configured default without editing files or reloading.
- **`suggest`** — compute one suggestion batch now, on demand. Works in both
  auto and manual (`autoSuggest: false`) modes; needs an empty editor while
  idle.
- **`status`** — show whether this session is on/off, the configured default, and
  the resolved model, render mode, trigger mode, thinking level, accept key, and enhance key.
- **`configure`** — a guided walkthrough of **every option except `systemPrompt`
  and `enhanceSystemPrompt`** (config-file only): the per-session default, a model
  picker, render mode, thinking level, accept key, re-arm delay,
  transcript/recent-turn/suggestion caps, cross-provider disclosure, the
  enhance-prompt toggle + key, and the auto/manual trigger + suggest key. Saved to the host agent dir
  (`~/.pi/agent/next-prompt.json` on Pi, `~/.omp/agent/next-prompt.json` on OMP);
  the host reloads so changes take effect immediately.

### Config file

All fields optional. Merged global + project (project overrides global **per top-level
key**; the nested `model` block is replaced wholesale, not merged). The config root
comes from the host's `CONFIG_DIR_NAME`:

| Host | Global | Project |
| --- | --- | --- |
| Pi | `~/.pi/agent/next-prompt.json` | `<cwd>/.pi/next-prompt.json` |
| OMP | `~/.omp/agent/next-prompt.json` | `<cwd>/.omp/next-prompt.json` |

```json
{
  "enabled": true,
  "model": { "provider": "ollama", "model": "deepseek-v4-flash:0731-cloud" },
  "thinking": "low",
  "acceptKey": "enter",
  "autoSuggest": false,
  "suggestKey": "ctrl+down",
  "renderMode": "both",
  "rearmDelayMs": 2000,
  "maxTranscriptChars": 12000,
  "maxRecentTurns": 10,
  "maxSuggestionChars": 120,
  "allowCrossProvider": false,
  "enhanceEnabled": true,
  "enhanceKey": "ctrl+up"
}
```

| Field | Default | Notes |
| --- | --- | --- |
| `enabled` | `false` | **Per-session default (opt-in).** Whether a session *starts* with the extension on. A `false` default installs no key handler or custom editor and makes no background model call until you run `/autosuggest-reply on`; the registered settle handler remains gated to a no-op. The live command overrides this per session. Project config overrides global. Headless/background sessions (including subagents) never compute regardless. |
| `model` | current model (`ctx.model`) | `{ provider, model }`. If the configured model isn't found, pi notifies once (`warning`) and falls back to the current model. |
| `thinking` | unset | Reasoning level for the suggestion model: `"minimal"`/`"low"`/`"medium"`/`"high"`/`"xhigh"`/`"max"`. Set `"low"` for faster suggestions. Passed as `reasoning` to the model call. |
| `acceptKey` | `"enter"` | A pi-tui `KeyId` available to the extension (e.g. `"enter"`, `"alt+/"`, `"ctrl+space"`). Accept fires when a suggestion is showing and the editor is empty, so the first Enter fills the box and a second Enter submits. |
| `autoSuggest` | `true` | Settled turns auto-compute suggestions. Set `false` for manual-only mode: no model call on settle, only via `suggestKey` or `/autosuggest-reply suggest`. Zero background quota otherwise. |
| `suggestKey` | `"ctrl+down"` | A pi-tui `KeyId` available to the extension. It computes one batch on demand while idle with an empty editor. `"enter"`/`"tab"` are rejected (submit/autocomplete conflicts). OMP 19 reserves Left on an empty draft, so `"left"` cannot trigger manual suggestions there. Prefer a non-shift key (see `enhanceKey` note). |
| `renderMode` | `"widget"` | See [render modes](#render-modes) for the available modes and host support. |
| `rearmDelayMs` | `2000` | Delay (ms) before re-arming the last suggestion after the user deletes back to empty. No new model call. |
| `systemPrompt` | built-in extractor | Config-file only (not prompted by `/autosuggest-reply configure`). Custom instructions replace the reply-format portion, but the required-reply gate is always appended and overrides conflicts. See the default [`SYSTEM_PROMPT`](src/core.ts#L2169). |
| `maxTranscriptChars` | `12000` | Tail-truncation of the conversation transcript sent to the model. |
| `maxRecentTurns` | all | Disclosure minimization: only the last N user/assistant turns are sent (tool results are never sent regardless). Invalid values fail closed — suggestions are disabled. |
| `maxSuggestionChars` | `120` | Cap on the returned suggestion length (visible width; a hard code-point bound of 4× this value also applies, so zero-width payloads cannot bypass the cap). |
| `allowCrossProvider` | `false` | Global cross-destination opt-in. When `true`, the configured suggestion model may receive text even when its provider, endpoint, or model route differs from the active model; no per-project consent dialog appears. When `false`, the extension silently falls back to the active model. Project config can never loosen a global `false`. |
| `enhanceEnabled` | `true` | Enables the [enhance-prompt keybinding](#enhance-prompt). A privacy-invalid config disables it automatically. |
| `enhanceKey` | `"ctrl+up"` | A pi-tui `KeyId` available to the extension for the [enhance prompt workflow](#enhance-prompt). Must differ from `acceptKey`; `"enter"`/`"tab"` are rejected. Prefer a non-shift key — a shift-bearing symbol like `alt+?` cannot match under terminals' enhanced keyboard protocols (xterm modifyOtherKeys / kitty). |
| `enhanceSystemPrompt` | built-in | Config-file only. Overrides `ENHANCE_SYSTEM_PROMPT` for `enhance` when picked by the classifier, reached by cycling, or selected with `/enhance`. The classification-failure fallback uses built-in polish. `sharpen`, `reframe`, and the classifier use their own instructions. |

### Why `enter` is the default accept key

- **`enter`** — while a suggestion is showing on an empty editor, the first
  Enter fills the box and is consumed so it does not send. After the box has
  text, Enter is a normal submit. Matches picker UX: arrows browse, Enter
  chooses.
- **`tab`** — conflicts with pi's path-autocomplete and `/template` dropdown.
- **`ctrl+tab`** — many terminals send it as plain `tab`/`\t` or swallow it (window/tab switcher), so it's unreliable.
- **`ctrl+space`** — works (sends `\x00`, which pi-tui maps to `ctrl+space`); the extension intercepts it before the base editor so it no longer pollutes, but some terminals remap Ctrl-Space to IME toggle.
- **`alt+/`** — still a good custom binding (`"acceptKey": "alt+/"`) if you
  want Enter to always submit.

Override with any `KeyId`, e.g. `"acceptKey": "alt+/"`.

## Security: cross-provider transcript disclosure

The extension sends the conversation transcript (user + assistant text only — tool
results, thinking blocks, and tool-call arguments are skipped) to the suggestion
model. This is **no more** than what the active model already saw **if** the
suggestion model is on the **same destination** as the active model. A destination
is the provider label **plus** the endpoint origin **plus** the resolved model's
routing id: two different downstream models behind one gateway (e.g. `openai/gpt`
and `openai/claude` at the same `https://gateway.example/v1`) are **different**
destinations. If you configure a suggestion model on a **different** destination,
the transcript is sent to that second destination, which may have different
data-handling terms.

Cross-destination disclosure is explicit and fail-closed:

- `allowCrossProvider` defaults to `false`. With `false`, a configured model on a
  different destination is never used; the extension silently falls back to the
  active model (and, when there is no active model, computes nothing).
- Setting `allowCrossProvider` to `true` is global consent for the configured
  suggestion model to receive text across providers, endpoints, and model routes.
  The extension does not ask again per project or destination.
- Project config (`<cwd>/.pi/next-prompt.json` on Pi, `<cwd>/.omp/next-prompt.json`
  on OMP) is only honored for **trusted** projects, and can never loosen a global
  `allowCrossProvider: false` or increase a global `maxTranscriptChars` cap —
  repository content cannot silently redirect your transcript. Pi gates project
  config on its `isProjectTrusted()` API. **OMP exposes no project-trust API**, so
  OMP follows the configuration loader's default (trusted) and enforces the same
  global privacy floors. An existing-but-unreadable or syntactically invalid
  global/project config disables suggestions entirely rather than falling back to
  defaults (both hosts).
- Prompt enhancement rechecks the allowed destination before dispatching each
  request, including between classification and rewriting.

Mitigations:

- `buildTranscript` redacts obvious high-entropy secrets (AWS `AKIA…`, OpenAI
  `sk-…`/`sk-proj-…`/`sk-ant-…`, GitHub `ghp_…`/`github_pat_…`, GitLab `glpat-…`,
  Google `AIza…`, Slack `xoxb-…`, JWTs, PEM private key blocks, and `key=value`
  assignment forms) from both user and assistant text before sending. This is
  defense-in-depth, **not** comprehensive secret detection — explicit
  `allowCrossProvider` configuration and least disclosure are the primary controls.
- `maxRecentTurns` minimizes what is sent by limiting the transcript to the last
  N turns.
- Suggestion output is sanitized before rendering: terminal control sequences
  (OSC/CSI/DCS/APC/PM/SOS — both ESC-prefixed and 8-bit forms), C0/C1 controls,
  DEL, carriage returns, bidi overrides, unpaired surrogates, and oversized
  zero-width payloads are stripped or bounded, so model text can never execute
  terminal commands (e.g. OSC 52 clipboard writes).

## How it works

1. On `session_start` (interactive mode only — Pi TUI `ctx.mode === "tui"`, OMP
`ctx.hasUI === true`; headless/RPC/JSON sessions never compute), the configured
`enabled` value seeds the session state. When it is on—or after
`/autosuggest-reply on`—the extension registers the host's input hooks.
OMP 19 matches canonical key IDs from `ctx.ui.composer.addKeyHandler`. A raw
hook covers host-preempted Left and Escape, including Kitty keypad Left and
CSI-u Escape. It also detects bracketed paste and waits for the composer to
report a draft change before invalidating suggestions or enhancement. Pi and
OMP 18 use `ctx.ui.onTerminalInput` with their own host's key matcher.
On hosts with a custom editor API, `ghost` and `both` install a render-only
`GhostEditor` at activation. OMP 18 resets its extension editor to default at
the next `session_start`. Each fresh `session_start` resets the live toggle to
the configured default. `/autosuggest-reply off` removes the input hooks and
extension editor immediately.
2. On completion:
   - **Pi:** `agent_settled` (its fully-settled contract) — if the editor is
     empty, the controller calls
     `ctx.modelRegistry.complete(model, { systemPrompt, messages }, { signal, reasoning })`
     with the resolved model, the configured thinking level, and the (redacted,
     tail-truncated) transcript.
   - **OMP:** only a **terminal** `agent_end` (never when `event.willContinue`
     is true — continuations, automatic retries, and pending continuation turns
     produce no suggestion) — the controller lazily imports `completeSimple`
     from the remapped legacy pi-ai module and calls
     `completeSimple(model, { systemPrompt: [prompt], messages }, { apiKey: modelRegistry.resolver(model), signal, reasoning })`.
     OMP emits the extension `agent_end` **before** the session fully unwinds
     (`ctx.isIdle()` is still false at handler time), so the terminal event
     itself is treated as the settle signal on OMP; Pi keeps its
     `agent_settled` + real-time idle gates. Stale-output protection is
     identical on both hosts (input-generation bumps, aborts, and render-time
     guards). Pi never loads the OMP module; OMP never calls
     `modelRegistry.complete`.
3. The returned text is parsed as a batch of up to 3 distinct one-line next-prompts
   (numbered/bulleted lines, duplicates, and `NONE` dropped) and shown — via `setWidget`
   (widget/both), via the inline ghost overlay (ghost/both), or both. The hint
   is `(Enter · ←→)` for a single suggestion and `(Enter · 2/3 ←→)` when the batch has more than one item.
4. The accept key is intercepted **before** the base editor: if a suggestion is
   showing on an empty editor, it fills the editor via `ctx.ui.setEditorText`
   and swallows the key (Enter does not submit). Left/right (or Alt+< / Alt+>)
   on an empty editor with a visible suggestion wrap through that turn's batch.
   There is no extra model call; a new settle replaces the list.
   Other keys that reach the extension dismiss the suggestion immediately
   and pass through to the editor. Deleting back to empty re-arms the last
   suggestion after `rearmDelayMs` without a new model call.
   Dismissing via Escape/up/down never re-arms, and typing invalidates any
   in-flight suggestion request.

5. The [enhance key](#enhance-prompt) is intercepted before the base editor.
   A rewrite replaces the editor text via `ctx.ui.setEditorText` only while the
   request is current and the editor still holds the expected text.

### OMP 19 input limitations

Host-handled edits that bypass the extension's key and paste callbacks can
leave a visible suggestion or an in-flight request active. Examples include
enhanced paste (OSC 5522), queue restore (Alt+Up or Shift+Up), and host-consumed
commands such as clipboard paste, clear, or Ctrl+D delete. Type a regular
character in the editor to dismiss a stale suggestion. Escape right after
closing an overlay may need a second press.

## Develop

Clone and run the checks with [Bun](https://bun.sh):

```bash
bun install
bun run typecheck        # Pi API types (default tsconfig.json)
bun run typecheck:omp    # OMP 18 entry against OMP 17.2.12 API types (tsconfig.omp.json)
bun run typecheck:omp19  # OMP 19 entry against the 19 contract (tsconfig.omp19.json)
bun run build:pi         # regenerate pi/next-prompt.ts after editing src/
bun test
bun run verify:pi-bundle && bun run verify:package
```

Each host entry imports only packages that host provides. The Pi entry uses
`@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`, and
`@earendil-works/pi-ai`. OMP remaps legacy `@earendil-works/pi-*` imports to its
bundled packages at load time. OMP 18 imports the host's `@oh-my-pi/pi-tui`
barrel. OMP 19 imports the host's `@oh-my-pi/pi-tui/text/width` and
`@oh-my-pi/pi-tui/term/keymap` subpaths.
The pinned `@oh-my-pi/*` packages in `devDependencies` support legacy
typechecking and tests. The `@earendil-works/pi-*` peer dependencies use
`"*"`. Keys, width helpers, and cursor markers come from the running host.

Edit the shared controller in `src/core.ts` or the relevant host entry and
restart the host to pick up changes. For changes to `src/core.ts` or
`src/entry-pi.ts`, regenerate the committed `pi/next-prompt.ts` bundle with the
build command above.

## Compatibility

**Pi:** supported range **0.84.0 – latest (0.84.x at time of writing)**.
`ModelRegistry.complete()` — which the extension calls directly — was added in
pi 0.84.0, so older 0.80–0.83 releases are not supported. CI runs the unit suite
and typecheck against both the oldest supported and the latest published
`@earendil-works/pi-*` packages (`.github/workflows/test.yml` — `compat` job) on
every PR.

**OMP:** supported on **18.22.x and 19.3.0** (the versions this package is
tested against; OMP 19.0–19.2 are not supported). Both versions use OMP's
`@earendil-works/pi-*` import remapping and load the entry for their version
listed in [Install](#install). OMP-specific behavior:

- Lifecycle: suggestions compute on a **terminal `agent_end`** only;
  `willContinue: true` events (tool-loop continuations, automatic retries) never
  compute. Pi keeps its `agent_settled` contract.
- Transport: OMP completes via `completeSimple` + the model registry's auth
  resolver; Pi keeps `modelRegistry.complete`.
- Input is described in [How it works](#how-it-works), including the
  [OMP 19 input limitations](#omp-19-input-limitations).
- See [render modes](#render-modes) for editor coexistence and fallback behavior.
- Trust: OMP has no project-trust API; project config follows the loader default
  and global privacy floors remain enforced.

CI adds an OMP job that typechecks against the pinned `@oh-my-pi/*` 17.2.12
surface (`bun run typecheck:omp`), runs the full unit suite, packs/inspects the
extension artifact, and checks plugin discovery with `omp plugin doctor` in an
isolated profile. It also loads the extracted entry and checks that the
extension registers `/autosuggest-reply`.

## Manual TUI smoke tests

Terminal-rendering and live-interaction behavior cannot be fully verified in unit
tests. Before a release, run the checklist in
[`TUI_SMOKE_TEST.md`](./TUI_SMOKE_TEST.md) and record the results.

## Design & development

Source and design discussion live in this
[fork](https://github.com/dnth/omp-autosuggest-reply). The original project is
[gamaraan/next-prompt-extension](https://github.com/gamaraan/next-prompt-extension).

## License

MIT — see [LICENSE](https://github.com/dnth/omp-autosuggest-reply/blob/main/LICENSE).
