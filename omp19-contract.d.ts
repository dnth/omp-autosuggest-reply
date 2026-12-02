/**
 * Test-only module declarations for the OMP 19 API typecheck (tsconfig.omp19.json).
 *
 * OMP 19.3 renamed the canonical scope but still serves the legacy
 * `@earendil-works/pi-coding-agent` barrel; the host's own `index.ts` now
 * exports `canonicalKeyId` (see @oh-my-pi/pi-coding-agent 19.3.0
 * `src/index.ts`) and the host pi-tui keeps its text helpers at the
 * `/text/width` subpath (see @oh-my-pi/pi-tui 19.3.0 `src/text/width.ts`).
 * These declarations type the host imports the OMP 19 entry consumes;
 * the real implementations come from the host at runtime.
 */
declare module "@oh-my-pi/pi-tui/text/width" {
	export function visibleWidth(text: string): number;
	export function truncate(
		text: string,
		width: number,
		ellipsis?: string,
		pad?: boolean,
	): string;
}

declare module "@oh-my-pi/pi-tui/term/keymap" {
	export function widgetActionOf<A extends string>(id: string, actions: readonly A[]): A | undefined;
}
