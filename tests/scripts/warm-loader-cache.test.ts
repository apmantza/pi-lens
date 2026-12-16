// flake-shape: real-process-spawn — the warm's install-log home resolution is
// the subject: a real child whose env is fully pinned decides where the record
// lands, and its own `os.homedir()` fallback is unobservable in-process (#2628).
// The fifth spawn (#3694, "the stamp step never fails prepare") pins only the
// stamp script's CLI entry guard: `prepare` runs it as a file, and its
// `import.meta.url` check is unobservable in-process. `stampPackageLock`
// itself is tested in-process in tests/build-freshness-guard.test.ts.
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { HOST_PROVIDED_PACKAGES } from "../../scripts/lib/host-provided-deps.mjs";
import {
	appendBounded,
	buildStubAliases,
	expectedCacheFileName,
	INSTALL_LOG_MAX_LINES,
	jitiHash,
	resolveJitiCacheDir,
	STUB_TARGET,
	verifyCacheEntry,
	warmableEntries,
	warmSkipReason,
} from "../../scripts/lib/warm-loader-cache.mjs";
import { run } from "../../scripts/warm-loader-cache.mjs";

// #1926 remainder. pi loads pi-lens through jiti, which Babel-transforms the
// ~4MB dist bundle and caches the result. The first session after a `git:`
// install paid that transform: 4847ms of `module import`, against 138ms once
// warm. `prepare` now runs the same transform, writing the same cache entry.
// These tests pin the three things the warm has to agree with pi about — the
// cache directory, the entry path, and the best-effort posture — plus the
// prepare-chain ordering that keeps the load-bearing steps load-bearing.

const root = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
	"..",
);
const pkg = JSON.parse(
	fs.readFileSync(path.join(root, "package.json"), "utf8"),
) as {
	scripts?: Record<string, string>;
	files?: string[];
	dependencies?: Record<string, string>;
	optionalDependencies?: Record<string, string>;
	pi?: { extensions?: string[] };
};
const warmScript = fs.readFileSync(
	path.join(root, "scripts", "warm-loader-cache.mjs"),
	"utf8",
);

describe("jiti cache directory mirrors pi's loader (#1926)", () => {
	const join = (a: string, b: string) => `${a}/${b}`;

	it("uses <tmpdir>/jiti, the branch pi's loader always lands on", () => {
		// pi creates its jiti from dist/core/extensions/loader.js, which has no
		// node_modules sibling, so jiti falls through to the tmpdir branch. A warm
		// that wrote anywhere else would build a private cache pi never reads.
		const dir = resolveJitiCacheDir({
			tmpdir: () => "/tmp",
			env: {},
			cwd: () => "/somewhere/else",
			join,
		});
		expect(dir).toBe("/tmp/jiti");
	});

	it("re-reads tmpdir with TMPDIR removed when TMPDIR is the cwd", () => {
		// jiti's own quirk, mirrored verbatim: when TMPDIR points at the current
		// directory it ignores it. Diverging here would put the warm's cache and
		// pi's cache in different places on exactly those machines.
		const env: Record<string, string | undefined> = { TMPDIR: "/work" };
		let call = 0;
		const dir = resolveJitiCacheDir({
			tmpdir: () => (++call === 1 ? "/work" : "/real-tmp"),
			env,
			cwd: () => "/work",
			join,
		});
		expect(dir).toBe("/real-tmp/jiti");
		expect(env.TMPDIR, "TMPDIR must be restored").toBe("/work");
	});

	it("honours JITI_RESPECT_TMPDIR_ENV, as jiti does", () => {
		const dir = resolveJitiCacheDir({
			tmpdir: () => "/work",
			env: { TMPDIR: "/work", JITI_RESPECT_TMPDIR_ENV: "1" },
			cwd: () => "/work",
			join,
		});
		expect(dir).toBe("/work/jiti");
	});

	it("the script passes the mirrored directory explicitly", () => {
		// Letting jiti derive the directory from this script's location would work
		// only while the script sits in a directory with no node_modules sibling.
		expect(warmScript).toContain("resolveJitiCacheDir");
		expect(warmScript).toContain("fsCache: cacheDir");
	});
});

describe("the warm is verified, not assumed (#1926)", () => {
	// Elapsed time is not evidence. Three exit-0 paths leave no usable entry, and
	// an unverified script records "warmed" for all three.
	const marker = (source: string) => ` /* v9-${jitiHash(source, 16)} */\n`;
	const writable = { isWritable: () => true };

	it("derives jiti's cache filename from the POSIX path", () => {
		// Pinned against pi's own cache directory: this exact name is the file pi
		// had already written for the dogfood install.
		expect(
			expectedCacheFileName(
				"C:\\Users\\apman\\.pi\\agent\\git\\github.com\\apmantza\\pi-lens\\dist\\index.js",
			),
		).toBe("dist-index.db18768f.mjs");
		expect(expectedCacheFileName("/home/u/pi-lens/dist/index.js")).toMatch(
			/^dist-index\.[0-9a-f]{8}\.mjs$/,
		);
	});

	it("accepts an entry whose marker matches the built source", () => {
		const source = "export default () => {};";
		expect(
			verifyCacheEntry({
				cacheDir: "/cache",
				fileName: "dist-index.abc12345.mjs",
				source,
				fsDeps: {
					...writable,
					existsSync: () => true,
					readFileSync: () => `transformed${marker(source)}`,
				},
			}),
		).toEqual({ ok: true, reason: null, transformVersion: "9" });
	});

	it("reports an unwritable cache directory", () => {
		// jiti's prepareCacheDir catches the write failure, sets fsCache to false,
		// and transforms in memory. The import still returns.
		const verdict = verifyCacheEntry({
			cacheDir: "/cache",
			fileName: "dist-index.abc12345.mjs",
			source: "x",
			fsDeps: {
				existsSync: () => false,
				readFileSync: () => "",
				isWritable: () => false,
			},
		});
		expect(verdict.ok).toBe(false);
		expect(verdict.reason).toContain("not writable");
	});

	it("reports a missing entry without naming a cause it cannot establish", () => {
		// Several routes end with no file: a native import that needed no
		// transform, or a transform that threw before the write. This check cannot
		// tell them apart, so the reason stays generic. It still warrants a look —
		// jiti attempts the native import for an async ESM `.js` unconditionally,
		// and the cache exists only because that import fails in a real
		// --omit=dev install.
		const verdict = verifyCacheEntry({
			cacheDir: "/cache",
			fileName: "dist-index.abc12345.mjs",
			source: "x",
			fsDeps: { ...writable, existsSync: () => false, readFileSync: () => "" },
		});
		expect(verdict.ok).toBe(false);
		expect(verdict.reason).toContain("no cache entry was written");
		expect(verdict.reason).not.toContain("natively");
	});

	it("reports an entry whose marker does not match the built source", () => {
		const verdict = verifyCacheEntry({
			cacheDir: "/cache",
			fileName: "dist-index.abc12345.mjs",
			source: "the new bundle",
			fsDeps: {
				...writable,
				existsSync: () => true,
				readFileSync: () => `stale${marker("the old bundle")}`,
			},
		});
		expect(verdict.ok).toBe(false);
		expect(verdict.reason).toContain("re-transform");
		expect(verdict.transformVersion).toBe("9");
	});

	it("reports an entry with no marker at all, against the real filesystem", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-warm-corrupt-"));
		const fileName = "dist-index.abc12345.mjs";
		fs.writeFileSync(path.join(dir, fileName), "truncated output, no marker");
		const verdict = verifyCacheEntry({
			cacheDir: dir.split("\\").join("/"),
			fileName,
			source: "x",
			fsDeps: {
				existsSync: (p: string) => fs.existsSync(p),
				readFileSync: (p: string) => fs.readFileSync(p, "utf8"),
				isWritable: () => true,
			},
		});
		expect(verdict.ok).toBe(false);
		expect(verdict.reason).toContain("no jiti version marker");
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it("the script records not_cached rather than warmed when the check fails", () => {
		expect(warmScript).toContain("verifyCacheEntry");
		expect(warmScript).toContain('status: "not_cached"');
	});

	it("the record carries the jiti version and the expected cache filename", () => {
		// A host jiti bump changes the marker, so every warm silently becomes a
		// cold session. Both fields make that diagnosable from one log line.
		expect(warmScript).toContain("jitiVersion: version");
		expect(warmScript).toContain("cacheFile");
	});
});

// Recurrence (#6210): the second `pi.extensions` entry, `extension-build-guard.mjs`,
// is run natively by jiti, so the warm wrote no cache entry for it and logged
// `not_cached` ("no cache entry was written") on every successful install.
describe("warmable entries (#6210)", () => {
	it("keeps the built bundle and drops the native .mjs guard", () => {
		expect(
			warmableEntries([
				"/p/dist/index.js",
				"/p/extension-build-guard.mjs",
				"/p/extra.ts",
			]),
		).toEqual(["/p/dist/index.js", "/p/extra.ts"]);
		expect(warmableEntries([])).toEqual([]);
	});
});

describe("warm skip reasons (#1926)", () => {
	const ready = {
		env: {} as Record<string, string | undefined>,
		distEntryExists: true,
		jitiResolvable: true,
	};

	it("proceeds when the entry is built and jiti is installed", () => {
		expect(warmSkipReason(ready)).toBeNull();
	});

	it("skips on the PI_LENS_SKIP_WARM_CACHE opt-out", () => {
		expect(
			warmSkipReason({ ...ready, env: { PI_LENS_SKIP_WARM_CACHE: "1" } }),
		).toMatch(/PI_LENS_SKIP_WARM_CACHE/);
	});

	it("treats an empty opt-out value as not set", () => {
		expect(
			warmSkipReason({ ...ready, env: { PI_LENS_SKIP_WARM_CACHE: "" } }),
		).toBeNull();
	});

	it("skips when dist/index.js has not been built", () => {
		expect(warmSkipReason({ ...ready, distEntryExists: false })).toMatch(
			/dist\/index\.js/,
		);
	});

	it("skips when jiti is absent, because it is an optional dependency", () => {
		// `npm install --omit=optional`, or a failed optional install, leaves jiti
		// out. That is a skip with a reason, never an install failure.
		expect(warmSkipReason({ ...ready, jitiResolvable: false })).toMatch(/jiti/);
	});
});

describe("stub aliases derive from the host-provided list (#1926)", () => {
	it("aliases every host-provided package to an unresolvable path", () => {
		const alias = buildStubAliases(HOST_PROVIDED_PACKAGES);
		expect(Object.keys(alias).sort()).toEqual(
			[...HOST_PROVIDED_PACKAGES].sort(),
		);
		for (const value of Object.values(alias)) expect(value).toBe(STUB_TARGET);
	});

	it("keeps no second copy of the package list in the script", () => {
		// Single source of truth: a hand-written alias map in the script would
		// drift from what bundle-dist.mjs keeps external.
		expect(warmScript).toContain("HOST_PROVIDED_PACKAGES");
		for (const name of HOST_PROVIDED_PACKAGES) {
			expect(warmScript, `${name} must not be hardcoded`).not.toContain(
				`"${name}"`,
			);
		}
	});
});

describe("install log stays bounded (#1926)", () => {
	it("keeps the newest lines and drops the rest", () => {
		const existing = Array.from({ length: INSTALL_LOG_MAX_LINES }, (_, i) =>
			String(i),
		);
		const next = appendBounded(existing, "newest");
		expect(next).toHaveLength(INSTALL_LOG_MAX_LINES);
		expect(next.at(-1)).toBe("newest");
		expect(next[0]).toBe("1");
	});

	it("drops blank lines from a trailing newline", () => {
		expect(appendBounded(["a", ""], "b")).toEqual(["a", "b"]);
	});
});

describe("prepare chain keeps load-bearing steps load-bearing (#1926)", () => {
	const prepare = pkg.scripts?.prepare ?? "";

	// One real child per case, one shared spawn site. The child's own
	// `os.homedir()` — which the empty-string fallback resolves through — is
	// unobservable in-process, so each case is observed where the child
	// actually writes the record (see the flake-shape header above).
	it.each([
		{
			name: "writes the fallback install log under PI_LENS_HOME, not HOME",
			piLensHome: "pinned" as const,
		},
		{
			name: "treats an empty PI_LENS_HOME as unset, falling back to homedir",
			piLensHome: "empty" as const,
		},
	])("$name", ({ piLensHome }) => {
		const scratch = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-warm-home-"),
		);
		const pinnedHome = path.join(scratch, "pinned-home");
		const canaryHome = path.join(scratch, "canary-home");
		// Parity with getGlobalPiLensDir() (clients/file-utils.ts): the value is
		// trimmed and an empty one is unset, so the empty case resolves through
		// the child's own homedir — the canary HOME's `.pi-lens` directory —
		// and never degrades to a bare relative path in the child's cwd.
		const expectedLog =
			piLensHome === "pinned"
				? path.join(pinnedHome, "install.log")
				: path.join(canaryHome, ".pi-lens", "install.log");
		const otherLog =
			piLensHome === "pinned"
				? path.join(canaryHome, ".pi-lens", "install.log")
				: path.join(pinnedHome, "install.log");
		const env = { ...process.env };
		delete env.PI_LENS_INSTALL_LOG;
		env.PI_LENS_HOME = piLensHome === "pinned" ? pinnedHome : "";
		env.HOME = canaryHome;
		env.USERPROFILE = canaryHome;
		env.PI_LENS_SKIP_WARM_CACHE = "1";

		execFileSync(
			process.execPath,
			[path.join(root, "scripts", "warm-loader-cache.mjs")],
			{ env, cwd: scratch, stdio: "ignore" },
		);

		expect(fs.existsSync(expectedLog)).toBe(true);
		expect(fs.existsSync(otherLog)).toBe(false);
		expect(fs.existsSync(path.join(scratch, "install.log"))).toBe(false);
		expect(JSON.parse(fs.readFileSync(expectedLog, "utf8").trim()).event).toBe(
			"warm_loader_cache",
		);
		fs.rmSync(scratch, { recursive: true, force: true });
	});

	it("runs the warm last, after the steps that must fail loudly", () => {
		// build:dist and download-grammars are what consumers install for. The
		// warm is an optimisation, so it runs after them and can never preempt
		// their failure.
		const build = prepare.indexOf("build:dist");
		const grammars = prepare.indexOf("download-grammars");
		const warm = prepare.indexOf("warm-loader-cache.mjs");
		expect(build).toBeGreaterThanOrEqual(0);
		expect(grammars).toBeGreaterThan(build);
		expect(warm).toBeGreaterThan(grammars);
		expect(
			prepare.slice(warm).includes("&&"),
			"nothing may run after the warm",
		).toBe(false);
	});

	// #3694: the install stamp Vitest's globalSetup compares against
	// package-lock.json is written by `prepare`. Recurrence: round 1 appended it
	// AFTER the warm (red on the test above) and indented it with spaces.
	it("stamps the lockfile hash in prepare, after the installs and before the warm", () => {
		const hooks = prepare.indexOf("setup-git-hooks.mjs");
		const stamp = prepare.indexOf("scripts/stamp-package-lock.mjs");
		const warm = prepare.indexOf("warm-loader-cache.mjs");
		expect(hooks).toBeGreaterThanOrEqual(0);
		expect(stamp).toBeGreaterThan(hooks);
		expect(warm).toBeGreaterThan(stamp);
		const raw = fs.readFileSync(path.join(root, "package.json"), "utf8");
		expect(raw, "package.json is tab-indented").not.toMatch(/^ +"/m);
	});

	it("the stamp step never fails prepare: no node_modules is a no-op, a present one is stamped", () => {
		const scratch = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-stamp-cli-"),
		);
		try {
			fs.mkdirSync(path.join(scratch, "scripts", "lib"), { recursive: true });
			for (const file of [
				"scripts/stamp-package-lock.mjs",
				"scripts/lib/is-main-module.mjs",
			])
				fs.copyFileSync(path.join(root, file), path.join(scratch, file));
			fs.writeFileSync(path.join(scratch, "package-lock.json"), "lock");
			const script = path.join(scratch, "scripts", "stamp-package-lock.mjs");
			const stamped = () =>
				fs.existsSync(
					path.join(scratch, "node_modules", ".pi-lens-package-lock-sha256"),
				);
			// One spawn site (flake-shape budget): the same child, run without and
			// then with a node_modules directory.
			for (const withNodeModules of [false, true]) {
				if (withNodeModules) fs.mkdirSync(path.join(scratch, "node_modules"));
				execFileSync(process.execPath, [script], { stdio: "ignore" });
				expect(fs.existsSync(path.join(scratch, "node_modules"))).toBe(
					withNodeModules,
				);
				expect(stamped()).toBe(withNodeModules);
			}
		} finally {
			fs.rmSync(scratch, { recursive: true, force: true });
		}
	});

	it("never masks a real prepare failure with `|| true`", () => {
		// `|| true` on the chain would swallow a build:dist failure too. The
		// script owns its own errors instead — the setup-git-hooks split (#1804).
		expect(prepare).not.toContain("|| true");
	});

	it("a thrown body leaves the exit code at 0 and still records the failure", async () => {
		// Behavioural, not a regex over the source. `prepare` chains with `&&`, so
		// a non-zero exit here would abort the install after a successful build.
		const logFile = path.join(
			fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-warm-run-")),
			"install.log",
		);
		const previousLog = process.env.PI_LENS_INSTALL_LOG;
		const previousExit = process.exitCode;
		process.env.PI_LENS_INSTALL_LOG = logFile;
		process.exitCode = 0;
		try {
			await run(() => {
				throw new Error("injected warm failure");
			});
			expect(process.exitCode ?? 0).toBe(0);
			const written = JSON.parse(
				fs.readFileSync(logFile, "utf8").trim().split("\n").at(-1) as string,
			);
			expect(written.status).toBe("failed");
			expect(written.reason).toContain("injected warm failure");
		} finally {
			process.exitCode = previousExit;
			if (previousLog === undefined) delete process.env.PI_LENS_INSTALL_LOG;
			else process.env.PI_LENS_INSTALL_LOG = previousLog;
			fs.rmSync(path.dirname(logFile), { recursive: true, force: true });
		}
	});

	it.each(["canonical", "symlink", "preserve-symlinks-main"])(
		"running the script via %s exits 0 and writes a record",
		(entry) => {
			// #4096: argv keeps the symlink spelling while import.meta.url normally
			// holds the real path. Exit 0 alone used to conceal that no warm ran.
			const logFile = path.join(
				fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-warm-cli-")),
				"install.log",
			);
			const linkedScripts = path.join(path.dirname(logFile), "scripts");
			fs.symlinkSync(path.join(root, "scripts"), linkedScripts, "junction");
			const script = path.join(
				entry === "canonical" ? path.join(root, "scripts") : linkedScripts,
				"warm-loader-cache.mjs",
			);
			try {
				execFileSync(
					process.execPath,
					[
						...(entry === "preserve-symlinks-main"
							? ["--preserve-symlinks-main"]
							: []),
						script,
					],
					{
						env: {
							...process.env,
							PI_LENS_INSTALL_LOG: logFile,
							PI_LENS_SKIP_WARM_CACHE: "1",
						},
						stdio: "ignore",
						timeout: 60_000,
					},
				);
				const written = JSON.parse(
					fs.readFileSync(logFile, "utf8").trim().split("\n").at(-1) as string,
				);
				expect(written.event).toBe("warm_loader_cache");
				expect(written.status).toBe("skipped");
			} finally {
				fs.rmSync(path.dirname(logFile), { recursive: true, force: true });
			}
		},
	);

	it("an inheriting child writes the worker's scratch install log, never the real one (#2651)", () => {
		// vitest-setup pins PI_LENS_INSTALL_LOG under the per-worker home, so a
		// child spawned with plain `...process.env` -- no per-call-site `env:`
		// pin -- cannot reach ~/.pi-lens/install.log (the #2634 class), even
		// when the developer's shell exports its own PI_LENS_INSTALL_LOG.
		const home = process.env.PI_LENS_HOME as string;
		expect(process.env.PI_LENS_INSTALL_LOG).toBe(
			path.join(home, "install.log"),
		);
		const realLog = path.join(os.homedir(), ".pi-lens", "install.log");
		const realBefore = fs.existsSync(realLog)
			? fs.readFileSync(realLog, "utf8")
			: undefined;
		execFileSync(
			process.execPath,
			[path.join(root, "scripts", "warm-loader-cache.mjs")],
			{
				env: { ...process.env, PI_LENS_SKIP_WARM_CACHE: "1" },
				stdio: "ignore",
				timeout: 60_000,
			},
		);
		const written = JSON.parse(
			fs
				.readFileSync(process.env.PI_LENS_INSTALL_LOG as string, "utf8")
				.trim()
				.split("\n")
				.at(-1) as string,
		);
		expect(written.status).toBe("skipped");
		expect(
			fs.existsSync(realLog) ? fs.readFileSync(realLog, "utf8") : undefined,
		).toBe(realBefore);
	});

	it("ships the warm modules and their entry helper in the tarball", () => {
		// #4096: a helper available only in the checkout breaks installed CLIs.
		const files = pkg.files ?? [];
		expect(files).toContain("scripts/warm-loader-cache.mjs");
		expect(files).toContain("scripts/lib/warm-loader-cache.mjs");
		expect(files).toContain("scripts/lib/is-main-module.mjs");
	});
});

describe("jiti stays off the session path (#1926)", () => {
	it("is an optional dependency, never a runtime dependency", () => {
		// #1926's own lesson: a package vendored into the git install and
		// evaluated at import costs startup time. jiti is install-time only, so it
		// must never be reachable from the bundled entry.
		expect(Object.hasOwn(pkg.dependencies ?? {}, "jiti")).toBe(false);
		expect(Object.hasOwn(pkg.optionalDependencies ?? {}, "jiti")).toBe(true);
	});

	it("no extension source imports jiti", () => {
		const offenders: string[] = [];
		const walk = (dir: string) => {
			for (const name of fs.readdirSync(dir, { withFileTypes: true })) {
				if (name.name === "node_modules" || name.name.startsWith(".")) continue;
				const full = path.join(dir, name.name);
				if (name.isDirectory()) {
					walk(full);
					continue;
				}
				if (!name.name.endsWith(".ts")) continue;
				const text = fs.readFileSync(full, "utf8");
				if (/from\s*["']jiti(\/|["'])/.test(text)) offenders.push(full);
			}
		};
		for (const dir of ["clients", "tools", "mcp"]) {
			const full = path.join(root, dir);
			if (fs.existsSync(full)) walk(full);
		}
		const entry = path.join(root, "index.ts");
		if (fs.existsSync(entry)) {
			expect(
				/from\s*["']jiti(\/|["'])/.test(fs.readFileSync(entry, "utf8")),
			).toBe(false);
		}
		expect(offenders).toEqual([]);
	});
});
