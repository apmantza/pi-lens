import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { PilensDiagnosticsPayload } from "../../clients/diagnostics-publish.js";
import {
	realHarnessFixtureRoot,
	withRealPi,
} from "../support/real-pi-harness.js";

// flake-shape: real-process-spawn — only a real pi builds a new event bus and loads the extensions again at /new
//
// Recurrence prevented: #6884. In a real pi an extension that listened to
// `pilens:diagnostics` kept the error of a file that was deleted, kept every
// finding of the session that `/new` ended, and read `notes.zzz`, which no
// check covers, as clean.

type Line = Partial<PilensDiagnosticsPayload> & { loaded?: boolean };

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(path.join(os.tmpdir(), "pi-lens-bus-listener-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it("a listener in a real pi follows a deleted file, an unchecked file and /new", async () => {
	const out = path.join(dir, "bus.ndjson");
	const lines = (): Line[] =>
		readFileSync(out, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as Line);
	/** The number of findings each message gives for a file, in order. */
	const counts = (from: Line[], name: string) =>
		from.flatMap((line) =>
			(line.files ?? [])
				.filter((file) => file.path.endsWith(`/${name}`))
				.map((file) => (file.diagnostics.length > 0 ? "findings" : "empty")),
		);
	await withRealPi(
		{
			fixture: "bus-listener",
			script: "script.json",
			args: ["--no-lsp"],
			env: { PI_LENS_TEST_MODE: "0", BUS_LISTENER_OUT: out },
			extensions: [
				path.join(realHarnessFixtureRoot, "bus-listener-extension.mjs"),
			],
		},
		async (pi) => {
			await pi.prompt("run the script");
			await pi.events("agent_settled");
			const first = lines();
			// A red prints every message: the words alone do not name the sender.
			expect(counts(first, "gone.ts"), JSON.stringify(first, null, 1)).toEqual([
				"findings",
				"empty",
			]);
			expect(counts(first, "kept.ts").at(-1)).toBe("findings");
			expect(counts(first, "notes.zzz")).toEqual([]);
			expect(
				first
					.flatMap((line) => line.unchecked ?? [])
					.find((file) => file.path.endsWith("/notes.zzz"))?.reason,
			).toContain("no analyzer handles this file type");

			await pi.newSession();
			await expect
				.poll(() => counts(lines().slice(first.length), "kept.ts"), {
					timeout: 10_000,
				})
				.toEqual(["empty"]);
			const second = lines().slice(first.length);
			expect(second[0]).toEqual({ loaded: true });
			expect(counts(second, "notes.zzz")).toEqual([]);
		},
	);
}, 90_000);
