# Manual TUI smoke tests — next-prompt

Terminal-rendering and live-interaction behavior cannot be fully verified in
unit tests (the automated suite covers the editor/rendering contracts via real
pi-tui `Editor`/`CustomEditor` integration tests, but not a live terminal).
Before any release, run every check below in a real pi session (0.84.0+) AND
real OMP sessions on **18.22.x and 19.3.0** (the supported OMP range), ideally
on **at least two terminal emulators** per host, and record the result. Checks
that install a custom editor apply to Pi and OMP 18; OMP 19 has no custom-editor
API (see its section).

**Status legend:** `[ ]` not run · `[x]` passed · `[!]` failed (blocker: fix
before release, note the failure)

Record date, host + version, terminal emulators, configured render mode,
provider/model, and any failures at the bottom. **Do not publish until every
case passes.**

The extension is off by default. Run the opt-in checks first; for every later
interactive case, turn the current session on with `/autosuggest-reply on` (or
deliberately set `"enabled": true`). Command usage is owned by the
[README](./README.md#command-autosuggest-reply-onoffstatusconfigure).

## Candidate setup

From the candidate worktree, select the installed binary for each version and
launch its matching entry. The examples use isolated profiles and disable
automatic extension discovery. Run the Pi bundle build first if you edited `src/`.

```bash
worktree="$PWD"
pi_profile="$(mktemp -d)"
PI_CODING_AGENT_DIR="$pi_profile" pi --no-extensions --session-dir "$pi_profile/sessions" --extension "$worktree/pi/next-prompt.ts"
OMP_PROFILE=next-prompt-smoke-18 omp-18.22.2.bak --no-extensions --extension "$worktree/omp18/next-prompt.ts"
OMP_PROFILE=next-prompt-smoke-19 omp-19.3.0.bak --no-extensions --extension "$worktree/next-prompt.ts"
```

Use the equivalent binary name if installed under another name. Set up model
access in the smoke profiles before running cases that call a model. Reuse
the same `pi_profile` when restarting Pi for a lifecycle check.

- [ ] For the separate headless load check, add `--no-session -p "Reply OK"` to
  each launch command and confirm startup reports no extension-load error.

## Opt-in and live session control (both hosts)

- [ ] With no `enabled` config, start a session and let a turn settle: no
  suggestion model call, input listener, custom editor, or status badge appears.
- [ ] `/autosuggest-reply status` reports this session OFF and the configured
  default off; command argument completion offers `on`, `off`, `status`, and
  `configure`.
- [ ] `/autosuggest-reply on` immediately enables suggestions plus prompt
  enhancement without a reload; `status` reports ON, and a status badge appears
  when the host supports extension status entries.
- [ ] `/autosuggest-reply off` immediately clears suggestion UI and the badge,
  aborts in-flight suggestion/enhancement work, restores the prior/default
  editor, and prevents later model calls; `status` reports OFF.
- [ ] After overriding the live state, run `/new` on each host. Also run
  `/reload` on Pi and restart OMP with the same candidate profile. Verify
  each new session takes its configured `enabled` default.
- [ ] `/autosuggest-reply configure` opens the existing settings walkthrough,
  including the new-session default, saves successfully, and reloads the host.

## Pi smoke cases

### Render modes

- [ ] `widget`, `ghost`, and `both` render correctly at narrow and wide
  terminal sizes; no border corruption, no overflow past the editor width.
- [ ] In `ghost`/`both`, the greyed ghost appears after the caret only when the
  editor is empty; with text present the editor is never clobbered.
- [ ] Switch terminal/app focus while a ghost is visible (unfocused editor):
  ghost still renders within the box, no overflow or corrupted styling.

### Input state machine (default key `Enter`)

Run each sequence in `widget`, `ghost`, and `both`:

- [ ] settle → show → non-accept printable key → all UI clears immediately;
- [ ] settle → show → Escape/up/down → clear with no later re-arm;
- [ ] settle → show → right or Alt+> → the next item in this turn's batch (or wrap to the
      first); left or Alt+< restores the previous; hint shows `1/3` / `2/3`; no extra model call;
- [ ] settle → show → left or Alt+< on the first item wraps to the last of this batch;
      a new turn replaces the list entirely;
- [ ] settle → show → Enter → editor fills exactly once, key is swallowed
  (the prompt is not sent); a second Enter submits;
- [ ] accept → edit but do not submit → delete back to empty → the last
  suggestion re-appears after `rearmDelayMs` (no new model call);
- [ ] accept → submit → next turn returns `NONE`/error → the old suggestion
  never re-arms;
- [ ] pending completion → type → delete-to-empty → resolve old completion →
  nothing renders;
- [ ] pending completion → session switch/shutdown → resolve → nothing
  renders and no model call occurs;
- [ ] delete-to-empty after dismissing with Escape does NOT re-arm.

### Autocomplete / conflicting keys

- [ ] Slash/path autocomplete still works (Tab, up/down, Enter) after typing
  `/` (which dismisses a visible suggestion); Enter never steals autocomplete
  because accept only fires on an empty editor.
- [ ] Configure `"acceptKey": "tab"` → extension warns and ignores it;
  Tab continues to drive autocomplete and never fills the editor.

### Editor integration (Pi / OMP 18)

For the Pi coexistence check, add `--extension "/absolute/path/to/other-editor.ts"`
to the Pi candidate launch command alongside the next-prompt entry. Use
`"enabled": false` and `"renderMode": "ghost"` for next-prompt. Confirm the
other extension owns the input editor before running `/autosuggest-reply on`.

- [ ] IME input and wide Unicode cursor placement (CJK/emoji) work with the
  ghost installed; the cursor block stays on the correct grapheme.
- [ ] History browsing (up/down), undo, kill-ring, and paste behave normally
  with the ghost editor installed.
- [ ] **Pi.** Run a turn in the candidate session so it can be resumed. Then exercise
  `/reload`, `/new`, `/resume`, `/fork`, and `/clone` with the same profile.
  Confirm acceptance and rendering work without duplicate listeners or editors.
- [ ] **OMP 18.** Save a turn, then test `/new`, `/resume`, and `/fork`.
  Restart with the same candidate profile and verify fresh initialization.
  Confirm acceptance and rendering work without duplicate listeners or editors.
- [ ] **Pi.** Start with another custom editor installed. Next-prompt warns
  about the existing editor and tries ghost mode. If ghost rendering fails
  while next-prompt owns the editor, it restores the prior editor and shows
  suggestions in the widget.
- [ ] **OMP 18.22.2.** Start with next-prompt in ghost mode and confirm a
  suggestion renders inline. Run `/autosuggest-reply off` and confirm the
  default editor is restored. If ghost rendering fails, confirm next-prompt
  restores the default editor and shows suggestions in the widget.

### Model / lifecycle error paths

- [ ] Model error, abort, `NONE`, length stop, slow completion, and provider
  switch behave: no stale suggestion renders, no spurious error notify on
  abort.
- [ ] With `allowCrossProvider: true`, a cross-destination request uses the
  configured model without a dialog; provider, endpoint, and model-route changes
  do not prompt. With `false`, it silently uses the active model.
- [ ] Run print/JSON/RPC modes and confirm no hidden suggestion request
  occurs.

### Enhance prompt (default key `Ctrl+Up`)

- [ ] Press Ctrl+Up with an unprefixed draft. Expect `↑ choosing mode…`, then
  a mode-specific progress hint, and two model calls (classify, rewrite).
  For a rewrite, expect a hint naming the mode with the next action.
  For an unchanged result, expect the draft to stay in place with the hint
  `↑ <mode>: nothing to change`. Use a draft that yields a rewrite to check the
  cycle below.
- [ ] Press Ctrl+Up again on the same draft → the next mode's rewrite of the
  original (not of the previous rewrite); after the last mode → original text
  restored (`↑ original`); once more → the first rewrite replayed from cache with
  NO model call.
- [ ] Press Esc while enhanced → original restored, hint cleared.
- [ ] Edit the box after enhancing → the revert hint clears and Ctrl+Up starts a
  fresh rewrite of the edited text.
- [ ] Ctrl+Up on an empty editor does nothing; with non-empty editor text, it
  rewrites even while the agent is running.
- [ ] Submit the enhanced prompt → it sends normally; an in-flight rewrite is
  aborted by submit/new turn/agent start with no stale replacement.
- [ ] Inspect both enhancement requests for the [draft-only disclosure
  described in the README](README.md#enhance-prompt). Confirm a cross-destination
  enhance model follows `allowCrossProvider` without a separate dialog.
- [ ] `"enhanceEnabled": false` disables the key (falls through to the editor);
  `"enhanceKey": "enter"`/`"tab"` is rejected with a warning.
- [ ] Type `/sharpen <prompt>`, `/reframe <description>`, or `/enhance <prompt>`
  and press Ctrl+Up: no classification call; the hint names the mode; the box
  holds a rewrite without the prefix; Ctrl+Up toggles the original (with the
  prefix) and Esc restores it; a bare `/sharpen` makes no model call.

## OMP smoke cases

Use the corresponding command in [Candidate setup](#candidate-setup) and
enable each interactive session with `/autosuggest-reply on`.
- [ ] Interactive session reaches a below-editor widget suggestion after the
  **final** `agent_end` (editor empty, agent idle).
- [ ] Tool-loop / automatic-retry continuation shows **no** intermediate
  suggestion (only the terminal completion does).
- [ ] (OMP 18 / Pi) `renderMode: "ghost"` and `renderMode: "both"` render inline
  ghost text in the input box after the caret (empty editor), with a usable
  widget in `both`; accept fills the editor exactly once; delete-to-empty
  re-arms the last suggestion after `rearmDelayMs` without a second model call;
  ghost render failure falls back to the widget. OMP 18 restores the default
  editor. Pi restores the captured prior editor if next-prompt still owns
  the editor.
- [ ] (OMP 19) With `renderMode: "ghost"` or `"both"`, the session warns once and
  renders the widget below the input; no editor is replaced. With `"widget"` the
  warning does not appear.
- [ ] Widget accept (Enter) fills the editor exactly once and the raw key is
  consumed so the prompt is not sent; left/right or Alt+< / Alt+> wrap this
  turn's batch; any other key dismisses and passes through; delete-to-empty
  re-arms the cached suggestion without a second model call.
- [ ] Input submit, new agent start, session changes, and shutdown prevent any
  stale widget output from an in-flight request. Restart with the same
  candidate profile to check fresh OMP initialization.
- [ ] Headless / print / RPC modes create no completion request.
- [ ] With `allowCrossProvider: true`, cross-destination suggestions and prompt
  enhancement use the configured model without a dialog; with `false`, they
  silently use the active model.
- [ ] Widget renders correctly at narrow and wide terminal sizes; no overflow.
- [ ] Repeat the unprefixed [Enhance prompt](#enhance-prompt-default-key-ctrlup)
  call and Esc checks before and after `/new`. Use a draft that yields a rewrite
  and verify both requests go through `completeSimple`. Repeat the disabled-key
  check as well.

## Record

- Date:
- Pi version(s):
- OMP version(s):
- Terminal emulators:
- Configured render mode:
- Provider/model:
- Results / failures:
