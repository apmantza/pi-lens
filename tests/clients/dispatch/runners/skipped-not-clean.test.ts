// lane: default. The only module double is the process boundary (safe-spawn).
/**
 * #6775: a Go run that checked nothing read as clean, and the autofix of a
 * package of several files fixed nothing. The vet outputs are real captures (go 1.26.12).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runAutofix } from "../../../../clients/pipeline.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../../../clients/project-trust.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../../../clients/degradation-ledger.js";
import { FactStore } from "../../../../clients/dispatch/fact-store.js";

const { safeSpawnAsync } = vi.hoisted(() => ({ safeSpawnAsync: vi.fn() }));

vi.mock("../../../../clients/safe-spawn.js", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("../../../../clients/safe-spawn.js")
	>()),
	safeSpawnAsync,
}));

import { goClient } from "../../../../clients/go-client.js";
import goVet from "../../../../clients/dispatch/runners/go-vet.js";

const capture = (name: string) =>
	fs.readFileSync(
		path.join(__dirname, "../../../fixtures/skipped-not-clean", name),
		"utf8",
	);

const answer = (status: number, stdout = "", stderr = "") => ({
	status,
	stdout,
	stderr,
});

let dir: string;
beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-skipped-"));
	safeSpawnAsync.mockReset();
	resetDegradationLedger();
	vi.spyOn(goClient, "findGoPathAsync").mockResolvedValue("go");
});
afterEach(() => {
	resetProjectTrust();
	fs.rmSync(dir, { recursive: true, force: true });
});

function ctx(name: string, kind: "go") {
	const filePath = path.join(dir, name);
	fs.writeFileSync(filePath, "\n");
	return {
		filePath,
		cwd: dir,
		kind,
		fileRole: "source" as const,
		pi: { getFlag: () => false },
		autofix: false,
		deltaMode: true,
		facts: new FactStore(),
		hasTool: async () => true,
		log: () => {},
	};
}

describe("go vet of a package that does not type-check (#6775)", () => {
	function go(json: number, alone: ReturnType<typeof answer>) {
		fs.writeFileSync(path.join(dir, "broken.go"), "\n");
		const packageRun = capture("vet-package-type-error.txt");
		safeSpawnAsync.mockImplementation(async (_exe, args: string[]) => {
			if (args[1] === "-json") return answer(json, "", packageRun);
			if (args[1] === ".") return answer(1, "", packageRun);
			return alone;
		});
	}

	it("judges the file alone when the package run judged nothing", async () => {
		go(1, answer(1, "", capture("vet-file-alone.txt")));
		const res = await goVet.run(ctx("bad.go", "go"));
		expect(res.diagnostics.map((d) => d.line)).toEqual([6]);
		expect(res.status).toBe("failed");
		// The expected exit status of `-json` is an answer, not a failed run.
		expect(getDegradationSummary()).toEqual([]);
	});

	it("stays clean when `-json` says the package was judged", async () => {
		go(0, answer(1, "", "unused"));
		const res = await goVet.run(ctx("bad.go", "go"));
		expect(res.status).toBe("succeeded");
		expect(res.diagnostics).toEqual([]);
	});

	it("is not clean when the file alone only lacks its siblings' names", async () => {
		go(1, answer(1, "", "vet: ./bad.go:3:15: undefined: helper\n"));
		const res = await goVet.run(ctx("bad.go", "go"));
		expect(res).toMatchObject({ status: "skipped", diagnostics: [] });
		expect(res.skipReason).toBe("build-failed");
	});

	it("is not clean when the file alone fails with nothing of its own", async () => {
		go(1, answer(1, "", "vet: ./other.go:1:1: expected declaration\n"));
		const res = await goVet.run(ctx("bad.go", "go"));
		expect(res).toMatchObject({
			status: "skipped",
			skipReason: "build-failed",
		});
	});
});

describe("golangci-lint --fix in a package of two files (#6775)", () => {
	it("fixes through the package with a patch naming only the edited file", async () => {
		fs.writeFileSync(path.join(dir, "go.mod"), "module m\n\ngo 1.21\n");
		fs.writeFileSync(path.join(dir, ".golangci.yml"), 'version: "2"\n');
		const file = path.join(dir, "main.go");
		fs.writeFileSync(file, "package main\n\nfunc main() { helper() }\n");
		fs.writeFileSync(path.join(dir, "lib.go"), "package main\n");
		let patch = "";
		let target = "";
		setProjectTrustState("trusted");
		safeSpawnAsync.mockImplementation(async (_exe, args: string[]) => {
			if (args[0] === "list")
				return answer(0, '{"GoFiles":["lib.go","main.go"]}');
			const flag = args.find((a) => a.startsWith("--new-from-patch="));
			if (flag) {
				patch = fs.readFileSync(flag.slice(flag.indexOf("=") + 1), "utf8");
				target = args.at(-1) ?? "";
				fs.writeFileSync(file, "package main\n");
			}
			return answer(0, "2.16.0");
		});

		await runAutofix(
			file,
			dir,
			() => false,
			() => {},
			{
				biomeClient: { isSupportedFile: () => false } as never,
				ruffClient: { isPythonFile: () => false } as never,
				fixedThisTurn: new Set<string>(),
			},
		);

		expect(target).toBe(".");
		expect(patch).toBe(
			"diff --git a/main.go b/main.go\n--- /dev/null\n+++ b/main.go\n@@ -0,0 +1,3 @@\n+package main\n+\n+func main() { helper() }\n",
		);
	});
});
