#!/usr/bin/env bun
/**
 * Build pi/next-prompt.ts: the self-contained Pi entry.
 *
 * Bundles src/entry-pi.ts (which embeds src/core.ts) with the host
 * `@earendil-works/*` imports left external — Pi provides them. Pi's
 * documented install is a single-file copy, so this bundle is committed
 * and CI checks it is current (run with --check). Edit the sources in
 * src/, not the generated file.
 */
import { writeFileSync } from "node:fs";

const OUT = "pi/next-prompt.ts";

const result = await Bun.build({
	entrypoints: ["src/entry-pi.ts"],
	target: "bun",
	format: "esm",
	external: [
		"@earendil-works/pi-coding-agent",
		"@earendil-works/pi-tui",
		"@earendil-works/pi-ai",
	],
});

if (!result.success) {
	for (const message of result.logs) console.error(message);
	process.exit(1);
}

const header = `/**
 * next-prompt — pi single-file bundle (generated; do not edit).
 * Built by \`bun run build:pi\` from src/entry-pi.ts + src/core.ts.
 * Pi provides the @earendil-works/* imports at runtime.
 */
`;

for (const output of result.outputs) {
	const body = await output.text();
	const file = `${header}${body}`;
	if (process.argv.includes("--check")) {
		const current = await Bun.file(OUT)
			.text()
			.catch(() => null);
		if (current !== file) {
			console.error(`${OUT} is stale; run \`bun run build:pi\` and commit it.`);
			process.exit(1);
		}
	} else {
		writeFileSync(OUT, file);
		console.log(`wrote ${OUT} (${file.length} bytes)`);
	}
}
