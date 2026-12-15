// Global setup: seed a synthetic, network-free oxlint tool template once.
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// Under the installer's 24h probe-cache TTL so a handed-out cache is never
// already expired mid-run.
const TEMPLATE_STALE_MS = 20 * 60 * 60 * 1000;

export default function prewarmToolHome(): void {
	const repoRoot = process.cwd();
	let lockKey = "nolock";
	try {
		lockKey = createHash("sha256")
			.update(fs.readFileSync(path.join(repoRoot, "package-lock.json")))
			.digest("hex")
			.slice(0, 12);
	} catch {
		// keyless template still works; it just never invalidates on dep bumps
	}
	// `v2` (#6205): the shim's bytes changed, and a template built before that
	// must not be handed out for its remaining TTL.
	const template = path.join(os.tmpdir(), `pi-lens-test-tools-v2-${lockKey}`);
	const probeCache = path.join(template, "probe-cache.json");

	try {
		if (Date.now() - fs.statSync(probeCache).mtimeMs < TEMPLATE_STALE_MS) {
			process.env.PI_LENS_TEST_TOOLS_TEMPLATE = template;
			return;
		}
	} catch {
		// no template yet — build one below
	}

	fs.mkdirSync(path.join(template, "bin"), { recursive: true });
	const shim = path.join(
		template,
		"bin",
		process.platform === "win32" ? "oxlint.cmd" : "oxlint",
	);
	// The shim answers what a clean oxlint run prints, its JSON report (fixture
	// oxlint/real, clean run). Empty output is no oxlint report (#6205 F11), so
	// a silent shim would read as an unchecked file in every test that meets it.
	const cleanReport = '{ "diagnostics": [], "number_of_files": 1 }';
	fs.writeFileSync(
		shim,
		process.platform === "win32"
			? `@echo off\r\necho ${cleanReport}\r\nexit /b 0\r\n`
			: `#!/bin/sh\necho '${cleanReport}'\nexit 0\n`,
		{ mode: 0o750 },
	);
	const stat = fs.statSync(shim);
	fs.writeFileSync(
		probeCache,
		JSON.stringify(
			{
				oxlint: {
					path: shim,
					mtimeMs: stat.mtimeMs,
					cachedAt: Date.now(),
				},
			},
			null,
			2,
		),
	);
	process.env.PI_LENS_TEST_TOOLS_TEMPLATE = template;
}
