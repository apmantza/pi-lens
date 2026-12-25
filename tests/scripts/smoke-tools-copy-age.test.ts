import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

// The script is plain .mjs with no types.
const specifier = "../../scripts/smoke-tools.mjs";
const { copyDirToTemp } = (await import(specifier)) as {
	copyDirToTemp: (srcRel: string) => string;
};
const repoRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../..",
);

// Recurrence: #6475, the format, autofix and dispatch smokes copied fixtures
// that a server started right after read as fresh changes.
it("dates a smoke fixture copy in the past", () => {
	const source = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-copy-age-"));
	let copy: string | undefined;
	try {
		fs.writeFileSync(path.join(source, "Cargo.toml"), "");
		const floor = Date.now() - 60_000;
		copy = copyDirToTemp(path.relative(repoRoot, source));
		expect(fs.statSync(path.join(copy, "Cargo.toml")).mtimeMs).toBeLessThan(
			floor,
		);
	} finally {
		fs.rmSync(source, { recursive: true, force: true });
		if (copy) fs.rmSync(copy, { recursive: true, force: true });
	}
});
