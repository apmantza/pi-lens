// Real children: the subject is the install cell's verdict
// over its children: pi install, the selftest, the pi starts and the bin
// commands. pi is a stand-in at the true process boundary
// (tests/fixtures/install-cell/cli.mjs); a mocked seam would let the cell drop a
// verdict with the test green.
/**
 * #6481 — every reason that fails an install cell, through `runCell`.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
	main,
	resolvePi,
	runCell,
	START_BUDGETS,
} from "../../scripts/install-cell.mjs";

// Recurrence: #6486 F2 and F3. Every verdict could be removed from the cell with
// the tests green, and a 9 s cost paid only on the first start after an install
// passed the 3000 ms budget, because the rounds shared a home.
describe("runCell, against a stand-in pi (#6481)", () => {
	const FAKE_PI = path.resolve("tests/fixtures/install-cell/cli.mjs");
	let root: string;
	afterEach(() => {
		delete process.env.FAKE_CELL_FAULT;
		delete process.env.FAKE_CELL_PACKAGE;
		delete process.env.FAKE_CELL_DELAY_MS;
		fs.rmSync(root, { recursive: true, force: true });
	});

	const cell = async (fault: string) => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-install-cell-"));
		const pkg = path.join(root, "package");
		const put = (file: string, text: string) => {
			fs.mkdirSync(path.dirname(path.join(pkg, file)), { recursive: true });
			fs.writeFileSync(path.join(pkg, file), text);
		};
		put(
			"package.json",
			JSON.stringify({ bin: { "pi-lens-analyze": "analyze.js" } }),
		);
		put(
			"analyze.js",
			fault === "command"
				? "process.exit(1);"
				: 'console.log("pi-lens: a.js");',
		);
		put(
			"scripts/install-selftest.mjs",
			`process.exit(${fault === "selftest" ? 1 : 0});`,
		);
		if (fault === "host-package")
			put("node_modules/typebox/package.json", "{}");
		// The cell runs a `.js` pi under node, so the stand-in is copied to one.
		put("pi/package.json", '{"type":"module"}');
		fs.copyFileSync(FAKE_PI, path.join(pkg, "pi", "cli.js"));
		process.env.FAKE_CELL_FAULT = fault;
		process.env.FAKE_CELL_PACKAGE = pkg;
		process.env.FAKE_CELL_DELAY_MS = String(
			START_BUDGETS[process.platform as "linux"].ms + 500,
		);
		return runCell({
			pm: "npm",
			pi: path.join(pkg, "pi", "cli.js"),
			source: "1.0.0",
			work: path.join(root, "work"),
		});
	};

	it("passes a sound install", async () => {
		expect(await cell("none")).toEqual([]);
	}, 60_000);

	it.each([
		["install", "pi install failed: exit 1"],
		["host-package", "host package resolves from the install: typebox"],
		["selftest", "install-selftest failed: exit 1"],
		["slow-first", "first start took"],
		["memory", "peak memory 900 MB"],
		["core", "pi transformed a 6000000-byte file"],
		["no-commands", "start: pi did not start cleanly"],
		["extension-error", "boom at start"],
		["command", "pi-lens-analyze:"],
	])(
		"fails on %s",
		async (fault, reason) => {
			expect((await cell(fault)).join("\n")).toContain(reason);
		},
		90_000,
	);
});

// Recurrence: #6486 C5. `post-publish-check.mjs --pi pi` hands the bare name on,
// and the cell read it as a file in the working directory.
describe("a bare --pi name (#6481)", () => {
	const ambient = process.env.PATH;
	let root: string;
	afterEach(() => {
		process.env.PATH = ambient;
		delete process.env.FAKE_CELL_FAULT;
		delete process.env.FAKE_CELL_PACKAGE;
		fs.rmSync(root, { recursive: true, force: true });
	});
	const onPath = () => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-install-cell-"));
		const bin = path.join(root, "bin");
		fs.mkdirSync(bin);
		const cli = path.resolve("tests/fixtures/install-cell/cli.mjs");
		fs.writeFileSync(
			path.join(bin, "pi-on-path"),
			`import(${JSON.stringify(pathToFileURL(cli).href)});`,
		);
		process.env.PATH = `${bin}${path.delimiter}${ambient}`;
		return path.join(bin, "pi-on-path");
	};

	it("resolves through PATH, and refuses a name that is not on it", () => {
		const file = onPath();
		expect(resolvePi("pi-on-path")).toBe(fs.realpathSync(file));
		expect(() => resolvePi("no-such-pi")).toThrow("no-such-pi is not on PATH");
		expect(resolvePi(file)).toBe(fs.realpathSync(file));
	});

	it("runs the cell with the pi found on PATH", async () => {
		onPath();
		process.env.FAKE_CELL_FAULT = "install";
		process.env.FAKE_CELL_PACKAGE = path.join(root, "bin");
		const work = path.join(root, "work");
		expect(
			await main([
				...["--pm", "npm", "--pi", "pi-on-path"],
				...["--source", "1.0.0", "--work", work],
			]),
		).toBe(1);
		// The stand-in ran: it copied the package before it failed.
		expect(
			fs.existsSync(
				path.join(
					work,
					"home",
					".pi",
					"agent",
					"npm",
					"node_modules",
					"pi-lens",
				),
			),
		).toBe(true);
	}, 60_000);
});
