# Project agent memory

This file is the project's committed home for project-intrinsic agent knowledge: build, test, release, architecture, and sharp-edge notes that should travel with the code.

## Host compatibility (OMP 19 + Pi)

- `next-prompt.ts` must stay a **single distributable file**: the README install path copies just that file. Do not add sibling runtime modules.
- OMP 19 (`19.2.0+`) rejects `@earendil-works/pi-tui` and `@mariozechner/pi-tui` at extension load, exposes only the reactive API from `@oh-my-pi/pi-tui` (no editor component, key matcher, or width helpers), and its legacy `@earendil-works/pi-coding-agent` module no longer exports `CustomEditor` or those helpers. Therefore:
  - import `@earendil-works/pi-coding-agent` as a namespace and read `CustomEditor` from it (absent on 19), never as a named import;
  - the key matcher, width helpers, and `CURSOR_MARKER` are vendored in `next-prompt.ts` (`matchesKey`, `visibleWidth`, `truncateToWidth`), kept in parity with pi-tui 0.84 by unit tests H1–H4;
  - OMP 19 input arrives through `ctx.ui.composer.addKeyHandler` (canonical key ids, `key.raw` still drives dismissal/delete detection); Pi and OMP 18 use raw `ctx.ui.onTerminalInput`;
  - OMP 19 has no `setEditorComponent`, so `ghost`/`both` fall back to `widget` with one warning.
- Supported OMP versions are documented in README "Compatibility". `tsconfig.omp.json` typechecks against the pinned `@oh-my-pi/*` 17.2.12 dev deps (OMP 18 surface), not 19's types.

## Verify

`bun run typecheck`, `bun run typecheck:omp`, `bun test`. Real-host load check: `omp -p --no-session --no-extensions --extension "$PWD/next-prompt.ts" "Reply OK"` on each OMP binary (18.22.2 and 19.3.0) and `pi -p ...` (0.84+). Interactive behavior: `TUI_SMOKE_TEST.md`.

## Maintaining this file

Keep this file for knowledge useful to almost every future agent session in this project.
Do not repeat what the codebase already shows; point to the authoritative file or command instead.
Prefer rewriting or pruning existing entries over appending new ones.
When updating this file, preserve this bar for all agents and keep entries concise.
