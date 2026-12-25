// flake-shape: real-process-spawn — only a real named pipe shows that the head read opens without blocking; node has no mkfifo, so the test starts one `mkfifo`, and a mocked fs would not exercise the non-blocking open (#195 review).
/**
 * `readRegularFileHead` never blocks on a FIFO (#195 review): a named pipe
 * with no writer, named like a shell file, answers null at once instead of
 * hanging the process in `openSync`, and dialect resolution keeps its bash
 * default for it; an extensionless one gets no shebang language. POSIX
 * only.
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	readBoundedFile,
	readBoundedFileAsync,
	readRegularFileHead,
} from "../../clients/bounded-file-read.js";
import { resolveFileLanguage } from "../../clients/language-key.js";
import { resolveShellFileDialect } from "../../clients/shell-dialect.js";

let dir: string;

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-fifo-head-"));
});

afterEach(() => {
	fs.rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")(
	"readRegularFileHead — a FIFO with no writer",
	() => {
		it("answers null instead of hanging", async () => {
			const fifo = path.join(dir, "deploy.sh");
			execFileSync("mkfifo", [fifo]);
			expect(readRegularFileHead(fifo, 16)).toBeNull();
			// The dialect read keeps its bash default for it.
			expect(resolveShellFileDialect(fifo).dialect).toBe("bash");
			// An extensionless FIFO: the shebang read must not block either.
			const bare = path.join(dir, "deploy");
			execFileSync("mkfifo", [bare]);
			expect(resolveFileLanguage(bare)).toBeUndefined();
			// #6585: the whole-file read of a project file blocked here.
			expect(readBoundedFile(fifo).kind).toBe("not-regular");
			expect((await readBoundedFileAsync(fifo)).kind).toBe("not-regular");
		}, 5000);
	},
);
