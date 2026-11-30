# Project agent memory

This file is the project's committed home for project-intrinsic agent knowledge: build, test, release, architecture, and sharp-edge notes that should travel with the code.

## Host compatibility (OMP 19 + Pi)

- Design A: host-specific entries share `src/core.ts`. Each entry imports ONLY
  host surfaces: `src/entry-pi.ts` (earendil packages, bundled to
  `pi/next-prompt.ts` by `bun run build:pi`), `omp18/next-prompt.ts`
  (`@oh-my-pi/pi-tui` 17.2.12), root `next-prompt.ts` = OMP 19 entry
  (legacy barrel for config/`canonicalKeyId`, `@oh-my-pi/pi-tui/text/width`).
  Pi copy-install uses the single committed bundle `pi/next-prompt.ts` (run
  `build:pi` after editing `src/`, CI checks it via `verify:pi-bundle`).
  Never import or copy another host's key/width/editor semantics.
- OMP 19 rejects `@earendil-works/pi-tui` at extension load and its pi-tui
  root exposes only the reactive API. Commands there use composer canonical
  key ids plus a raw hook scoped to composer-focused Left/Escape and paste
  invalidation; Pi/OMP 18 use raw `ctx.ui.onTerminalInput` with the host matcher.
- Supported OMP versions are documented in README "Compatibility".
  Typechecks: default pi (`src/` + tests), `tsconfig.omp.json` maps earendil
  imports to 17.2.12, `tsconfig.omp19.json` + `omp19-contract.d.ts` covers the
  19 entry. Test files must not statically import `@oh-my-pi/pi-tui` (its type
  graph breaks project-wide overload resolution); the OMP 18 adapter tests
  load it at runtime through a structural boundary.

## Verify

`bun run typecheck && bun run typecheck:omp && bun run typecheck:omp19`, `bun test`, `bun run verify:pi-bundle && bun run verify:package`. Real-host load: root `next-prompt.ts` on OMP 19.3.0, `omp18/next-prompt.ts` on OMP 18.22.2, `pi/next-prompt.ts` on Pi (each with `--extension <file>`). Interactive behavior: `TUI_SMOKE_TEST.md`.

## Maintaining this file

Keep this file for knowledge useful to almost every future agent session in this project.
Do not repeat what the codebase already shows; point to the authoritative file or command instead.
Prefer rewriting or pruning existing entries over appending new ones.
When updating this file, preserve this bar for all agents and keep entries concise.
