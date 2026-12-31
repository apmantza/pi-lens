// #3801: scripts/ci-changed-files.mjs decides whether ci.yml's heavy jobs skip
// (a docs-only pull request) and whether TLA+ runs. Every case names the
// recurrence it keeps out; the direction of every doubt must be the FULL suite.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { importSpecifiers } from "../support/module-instance-scan.js";
import {
	assertNonEmptyScan,
	listSourceFiles,
	relativePosix,
	stripSource,
} from "../support/sweep-kit.js";
import { TREE_WALK_TIMEOUT_MS } from "../support/test-timeout-scale.js";
import {
	classifyChangedFiles,
	parseArgs,
	pathsFromPrFiles,
	HOT_PATH_PATHS,
	POSIX_PROCESS_PATHS,
	PR_FILES_API_CAP,
	PR_SMOKE_PATHS,
	TRUST_BOUNDARY_PATHS,
	TRUST_LABEL,
	ghPrFiles,
	gitCostTables,
	gitPushFiles,
	run,
} from "../../scripts/ci-changed-files.mjs";

const docsOnly = (paths: string[]) =>
	classifyChangedFiles(paths).code === false;

describe("classifyChangedFiles: the strict docs allowlist", () => {
	it.each([
		["README.md"],
		["AGENTS.md"],
		["CHANGELOG.md"],
		["docs/pi-lens-fixer.md"],
		["docs/img/diagram.png"],
		[".changelog/3801-heavy.md"],
	])("treats %s as docs", (file) => {
		expect(docsOnly([file])).toBe(true);
	});

	// Recurrence: an over-wide glob. `*.md` is ROOT-level only, because agent
	// contracts (.claude/agents/*.md), shipped skills (skills/**/SKILL.md) and
	// rule docs are behavior, not prose; a docs-only read of them skips every
	// test that reads them.
	it.each([
		[".claude/agents/pi-lens-fixer.md"],
		["skills/pi-lens/SKILL.md"],
		["rules/ast-grep-rules/README.md"],
		["tests/fixtures/notes.md"],
		[".github/workflows/ci.yml"],
		["formal/file-locks/FileLock.tla"],
		["scripts/ci-verdict.mjs"],
		["clients/index.ts"],
		["package.json"],
		["package-lock.json"],
		["docs-extra/file.md"],
		[".changelogx/file.md"],
		["README.MD"],
		["notes.markdown"],
	])("treats %s as code", (file) => {
		expect(docsOnly([file])).toBe(false);
	});

	// Recurrence: one code file hiding among docs. A single non-docs path makes
	// the whole diff code.
	it("makes a diff code when one path is not docs", () => {
		const result = classifyChangedFiles([
			"docs/a.md",
			"README.md",
			".changelog/x.md",
			"scripts/lib/ci-checks.mjs",
		]);
		expect(result.code).toBe(true);
		expect(result.reason).toContain("scripts/lib/ci-checks.mjs");
	});

	// Recurrence: a path that walks out of an allowlisted prefix.
	it.each([["docs/../clients/index.ts"], ["docs/./../package.json"]])(
		"does not let %s ride the docs prefix",
		(file) => {
			expect(docsOnly([file])).toBe(false);
		},
	);

	// Recurrence: doubt must run everything (AGENTS.md shape 48): a truncated or
	// empty listing is not evidence of a docs-only diff.
	it("runs everything for an empty list and for a list at the API cap", () => {
		expect(classifyChangedFiles([])).toMatchObject({
			code: true,
			formal: true,
		});
		const capped = Array.from(
			{ length: PR_FILES_API_CAP },
			(_, i) => `docs/f${i}.md`,
		);
		expect(classifyChangedFiles(capped)).toMatchObject({
			code: true,
			formal: true,
		});
		expect(
			classifyChangedFiles(capped.slice(0, PR_FILES_API_CAP - 1)).code,
		).toBe(false);
	});

	// Recurrence: TLA+ skipped when only what runs it changed (checker, job).
	it.each([
		[["formal/file-locks/FileLock.tla"], true],
		[["formal/x/y.cfg", "docs/a.md"], true],
		[["scripts/check-tla-models.mjs"], true],
		// #4714 F2: a table-only diff (a regeneration PR) changes the recorded
		// state counts the ratchet compares, so it must run the model shards.
		[["scripts/tla-model-costs.json"], true],
		[[".github/workflows/ci.yml"], true],
		[["clients/index.ts"], false],
		[["docs/formal-notes.md"], false],
		[["README.md"], false],
	])("formal for %j is %s", (paths, formal) => {
		expect(classifyChangedFiles(paths as string[]).formal).toBe(formal);
	});
});

// #4291: `smoke` decides install-smoke.yml's deep run (every pi-load cell and
// the LSP handshake) on a pull request. Recurrence: #4409 passed its PR run on
// one pnpm-global cell and broke the npm-global, bun-global and curl legs on
// master. Doubt resolves to the deep run, like `code`.
describe("classifyChangedFiles: the deep install smoke (#4291)", () => {
	const smoke = (paths: string[]) => classifyChangedFiles(paths).smoke;

	// Recurrence: a list entry the matcher cannot read, so the path it names
	// never turns the deep smoke on. A `dir/**` entry is probed with a file
	// under it.
	it.each(PR_SMOKE_PATHS)("turns on for the listed path %s", (entry) => {
		const file = entry.endsWith("/**") ? `${entry.slice(0, -2)}x/y.ts` : entry;
		expect(smoke([file])).toBe(true);
		expect(smoke(["docs/a.md", file])).toBe(true);
	});

	// Recurrence: an over-wide filter (index.ts alone is 37 of 690 merges in 30
	// days) that makes the deep run the default instead of the exception.
	it.each([
		["index.ts"],
		["clients/lsp/index.ts"],
		["clients/lsp/client.ts"],
		["clients/dispatch/runners/lsp.ts"],
		["clients/installer-notes.ts"],
		["tests/clients/foo.test.ts"],
		["docs/a.md"],
		["scripts/rpc-load-check.d.mts"],
		["clients/installer/../index.ts"],
		["clients/installer"],
	])("stays off for %s", (file) => {
		expect(smoke([file])).toBe(false);
	});

	// Recurrence: a rename that moves a listed file away reads as its new path
	// only; `pathsFromPrFiles` carries the old path and the matcher reads it.
	it("counts the old path of a rename out of a listed file", () => {
		const paths = pathsFromPrFiles([
			{
				filename: "clients/project-trust-moved.ts",
				previous_filename: "clients/project-trust.ts",
			},
		]);
		expect(smoke(paths)).toBe(true);
	});

	// Recurrence: doubt must run the deep smoke (AGENTS.md shape 48), exactly as
	// it runs the full suite for `code`.
	it("turns on for an empty list and for a list at the API cap", () => {
		expect(smoke([])).toBe(true);
		const capped = Array.from(
			{ length: PR_FILES_API_CAP },
			(_, i) => `docs/f${i}.md`,
		);
		expect(smoke(capped)).toBe(true);
		expect(smoke(capped.slice(0, PR_FILES_API_CAP - 1))).toBe(false);
	});
});

// #4363: `hotpath` decides whether ci.yml times anything on a
// pull request. The lane becomes a required check, and a required check that
// a path filter skips stays "Expected" forever, so the workflow always starts
// and reads this verdict instead. Recurrence it keeps out: a docs-only PR
// blocked on a check that never reports; and, in the other direction, a hot
// file whose PR reads `false` and is never timed. Doubt resolves to timing.
describe("classifyChangedFiles: the hot-path latency lane (#4363)", () => {
	const hotpath = (paths: string[]) => classifyChangedFiles(paths).hotpath;

	// Recurrence: a list entry the matcher cannot read, so the path it names
	// never turns the lane on. A `dir/**` entry is probed with a file under it,
	// a `*` entry with a name the glob must match.
	it.each(HOT_PATH_PATHS)("turns on for the listed path %s", (entry) => {
		const file = entry.endsWith("/**")
			? `${entry.slice(0, -2)}x/y.ts`
			: entry.replaceAll("*", "-foo");
		expect(hotpath([file])).toBe(true);
		expect(hotpath(["docs/a.md", file])).toBe(true);
	});

	// Recurrence: the docs-only PR that sat at "Expected"; the lane must read
	// false for it. Also the tests/scripts neighbours that look hot but are not
	// on the list, and a `*` that must not cross a directory.
	it.each([
		["docs/a.md"],
		["README.md"],
		[".changelog/4363-x.md"],
		["tests/clients/foo.test.ts"],
		["scripts/ci-verdict.mjs"],
		["scripts/lib/latency-log-phases.mjs"],
		["package.json"],
		["docs/tsconfig.json"],
		["tsconfig.json.bak"],
		// Recurrence (review r1 F2): `*` widened to `.*` would cross a directory;
		// an unescaped `.` would match any character.
		["tsconfig/x/y.json"],
		["tsconfigXjson"],
		["clients"],
		["clients-extra/a.ts"],
		["clients/../docs/a.md"],
	])("stays off for %s", (file) => {
		expect(hotpath([file])).toBe(false);
	});

	// Recurrence: a rename out of a hot file reads as its new path only.
	it("counts the old path of a rename out of a hot file", () => {
		const paths = pathsFromPrFiles([
			{ filename: "docs/moved.md", previous_filename: "clients/old-name.ts" },
		]);
		expect(hotpath(paths)).toBe(true);
	});

	// Recurrence: doubt must time the lane (AGENTS.md shape 48), exactly as it
	// runs the full suite for `code`.
	it("turns on for an empty list and for a list at the API cap", () => {
		expect(hotpath([])).toBe(true);
		const capped = Array.from(
			{ length: PR_FILES_API_CAP },
			(_, i) => `docs/f${i}.md`,
		);
		expect(hotpath(capped)).toBe(true);
		expect(hotpath(capped.slice(0, PR_FILES_API_CAP - 1))).toBe(false);
	});
});

// #5112: `install` decides whether an `Install test (<os>)` leg of ci.yml
// installs anything on a pull request, and whether install-smoke's `smoke` job
// starts. The three legs are required checks, so each always reports and reads
// this verdict (the hot-path shape). The Install test cost 10,875 runner
// minutes in 30 days with 0 real catches (#3995 slice A). Recurrence it keeps
// out: an install-path PR that reads `false` and ships a broken tarball or
// lifecycle script to master unrun; and, in the other direction, a docs or
// test-only PR that pays three runners for nothing. Doubt resolves to installing.
describe("classifyChangedFiles: the Install test lane (#5112)", () => {
	const install = (paths: string[]) => classifyChangedFiles(paths).install;

	// Recurrence (#5112 review r1 F1, F2): the first roster test iterated
	// INSTALL_PATHS itself, so deleting an entry deleted its own case, and the
	// list had already lost the prepare chain's `exec-isolation.mjs` (the Windows
	// only spawn failure class recorded in scripts/build-dist-tsc.mjs) and
	// `tsconfig.build.json`. This derives the expected set from package.json
	// alone: the install-lifecycle scripts and every `npm run` they chain, the
	// script and tsconfig files those commands name, the relative imports of
	// those scripts, the `extends` and scripts `include` of those tsconfigs, and
	// the `files` entries that are scripts. The rest of `files` is content
	// (docs, rules, skills, config, banners, generated grammars), not code that
	// runs at install.
	describe("the install roster is derived from package.json", () => {
		const root = path.resolve(import.meta.dirname, "../..");
		const pkg = JSON.parse(
			fs.readFileSync(path.join(root, "package.json"), "utf8"),
		) as {
			scripts: Record<string, string>;
			files: string[];
			pi: { extensions: string[] };
		};

		const lifecycle = (name: string, seen = new Set<string>()): string[] => {
			const command = pkg.scripts[name];
			if (command === undefined || seen.has(name)) return [];
			seen.add(name);
			const chained = [...command.matchAll(/npm run ([\w:-]+)/g)].flatMap(
				(match) => lifecycle(match[1] ?? "", seen),
			);
			return [command, ...chained];
		};
		const imports = (file: string): string[] => {
			const code = stripSource(fs.readFileSync(path.join(root, file), "utf8"), {
				strings: "keep",
			});
			return [
				...code.matchAll(/(?:from|import\()\s*["'](\.{1,2}\/[^"']+)["']/g),
			]
				.map((match) =>
					path.posix.join(path.posix.dirname(file), match[1] ?? ""),
				)
				.filter((target) => fs.existsSync(path.join(root, target)));
		};
		const derive = (): Set<string> => {
			const commands = [
				"preinstall",
				"install",
				"postinstall",
				"prepare",
				"prepack",
				"postpack",
			].flatMap((name) => lifecycle(name));
			const named = commands.flatMap((command) => [
				...(command.match(/scripts\/[\w./-]+\.(?:m?js)/g) ?? []),
				...(command.match(/tsconfig[\w.-]*\.json/g) ?? []),
			]);
			const roster = new Set<string>([
				"package.json",
				"package-lock.json",
				...named,
				...pkg.files.filter((entry) => /^scripts\/[^*]+\.m?js$/.test(entry)),
				// A committed manifest entry (not the built `dist/` one) runs on every
				// install: the #6210 guard sat in no list while its log writer did not
				// either, so an edit to it alone ran no install cell.
				...pkg.pi.extensions
					.filter((entry) => !entry.startsWith("./dist/"))
					.map((entry) => entry.replace(/^\.\//, "")),
			]);
			// Close over imports and tsconfig links until nothing new appears.
			for (const file of roster) {
				if (/\.m?js$/.test(file)) {
					for (const target of imports(file)) roster.add(target);
				} else if (/tsconfig[\w.-]*\.json$/.test(file)) {
					const config = fs.readFileSync(path.join(root, file), "utf8");
					for (const match of config.matchAll(/"extends":\s*"\.\/([^"]+)"/g))
						roster.add(match[1] ?? "");
					for (const match of config.matchAll(/"(scripts\/[^"*]+\.m?js)"/g))
						roster.add(match[1] ?? "");
				}
			}
			return roster;
		};

		it("derives the files the review found missing, so the derivation is not empty", () => {
			const roster = derive();
			for (const file of [
				"scripts/lib/exec-isolation.mjs",
				"tsconfig.build.json",
				"scripts/strip-dev-deps-for-pack.mjs",
				"scripts/bundle-dist.mjs",
				// One file per derivation arm that no other arm reaches (#5117 verify
				// V2): the package.json `files` arm and the tsconfig `include` arm.
				// Dropping either arm leaves the roster test green without these.
				"scripts/analyze-pi-lens-logs.mjs",
				"scripts/lib/process-scan.mjs",
				// The `pi.extensions` arm, and the guard's dynamic import of the log.
				"extension-build-guard.mjs",
				"scripts/lib/install-log.mjs",
			])
				expect(roster.has(file), file).toBe(true);
			expect(roster.size).toBeGreaterThan(15);
		});

		it("classifies every derived file as an install path", () => {
			const missing = [...derive()].filter((file) => !install([file]));
			expect(missing).toEqual([]);
		});

		// Recurrence: a directory entry whose matcher the roster above never
		// probes (it only names files).
		it.each([["bin/pi-lens"], ["clients/installer/registry.ts"]])(
			"turns on for the directory entry %s",
			(file) => {
				expect(install([file])).toBe(true);
			},
		);
	});

	// Recurrence: the PRs the 10,875-minute lane exists to skip, plus neighbours
	// that look like install paths but are not on the list (a sibling script, a
	// nested package.json, a prefix collision).
	it.each([
		["docs/a.md"],
		["README.md"],
		[".changelog/5112-x.md"],
		["clients/dispatch/runners/foo.ts"],
		["tests/clients/foo.test.ts"],
		["scripts/ci-verdict.mjs"],
		["scripts/lib/safe-rm.mjs"],
		["docs/package.json"],
		["tests/fixtures/x/package.json"],
		["package.json.bak"],
		["package-lock.jsonl"],
		["clients/installer-notes.ts"],
		["clients/bootstrap.test.ts"],
		["binx/a.mjs"],
		["clients/../docs/a.md"],
		[".github/workflows/lint.yml"],
		[".github/workflows/tool-smoke.yml"],
	])("stays off for %s", (file) => {
		expect(install([file])).toBe(false);
	});

	// Recurrence: a rename out of an install path reads as its new path only.
	it("counts the old path of a rename out of an install path", () => {
		const paths = pathsFromPrFiles([
			{ filename: "docs/moved.md", previous_filename: "package-lock.json" },
		]);
		expect(install(paths)).toBe(true);
	});

	// Recurrence: doubt must install (AGENTS.md shape 48), exactly as it runs the
	// full suite for `code`.
	it("turns on for an empty list and for a list at the API cap", () => {
		expect(install([])).toBe(true);
		const capped = Array.from(
			{ length: PR_FILES_API_CAP },
			(_, i) => `docs/f${i}.md`,
		);
		expect(install(capped)).toBe(true);
		expect(install(capped.slice(0, PR_FILES_API_CAP - 1))).toBe(false);
	});
});

// #6358 slice 5: `posix` decides whether ci.yml's macOS install-test leg runs
// the POSIX process-snapshot proof (raw ps corpus upload, parser/owner-tag
// suites, native snapshot probe). Recurrence it keeps out: a macOS parser or
// probe regression shipping unrun because no macOS unit leg exists.
describe("classifyChangedFiles: the macOS POSIX process-snapshot proof (#6358)", () => {
	const posix = (paths: string[]) => classifyChangedFiles(paths).posix;

	it.each(POSIX_PROCESS_PATHS)("turns on for %s", (file) => {
		expect(posix([file])).toBe(true);
		expect(posix(["docs/a.md", file])).toBe(true);
	});

	it("triggers for every required POSIX acquisition path, independently of the list", () => {
		// Literal on purpose: a case derived from POSIX_PROCESS_PATHS itself
		// deletes its own coverage when an entry is dropped (review r1 F2).
		for (const file of [
			"clients/child-unref.ts",
			"clients/instance-reaper.ts",
			"clients/pid-liveness.ts",
			"clients/process-snapshot.ts",
			"clients/resource-sampler.ts",
			"clients/spawn-output-cap.ts",
			"scripts/lib/process-scan.mjs",
			"scripts/lib/process-scan.d.mts",
			".github/workflows/ci.yml",
		]) {
			expect(posix([file]), file).toBe(true);
			expect(POSIX_PROCESS_PATHS, file).toContain(file);
		}
	});

	it("triggers for a workflow-only diff (#6406 r5)", () => {
		// The state table promises a workflow edit runs the proof.
		expect(posix([".github/workflows/ci.yml"])).toBe(true);
	});

	it.each([
		["docs/a.md"],
		["clients/index.ts"],
		["tests/clients/resource-sampler.test.ts"],
		["scripts/ci-verdict.mjs"],
		["clients/process-snapshot-notes.ts"],
	])("stays off for %s", (file) => {
		expect(posix([file])).toBe(false);
	});

	it("counts the old path of a rename out of a POSIX process file", () => {
		const paths = pathsFromPrFiles([
			{
				filename: "clients/old-sampler.ts",
				previous_filename: "clients/resource-sampler.ts",
			},
		]);
		expect(posix(paths)).toBe(true);
	});

	it("fails closed for an empty or capped list", () => {
		expect(posix([])).toBe(true);
		const capped = Array.from(
			{ length: PR_FILES_API_CAP },
			(_, i) => `docs/f${i}.md`,
		);
		expect(posix(capped)).toBe(true);
		expect(posix(capped.slice(0, PR_FILES_API_CAP - 1))).toBe(false);
	});
});

// #5855: `trust` decides whether a pull request triggers the blind adversarial
// review pass. Recurrence: a diff-anchored review misses an authorization or
// trust check the author never wrote (plegma #920). Every doubt (empty, capped,
// unreadable, unclassified path) and the `area:security` label fail closed to
// `trust=true`; a docs-only diff without that label stays `false`.
describe("classifyChangedFiles: trust-boundary blind pass (#5855)", () => {
	const root = path.resolve(import.meta.dirname, "../..");
	const trust = (paths: string[], labels?: readonly string[]) =>
		classifyChangedFiles(paths, labels ? { labels } : undefined).trust;

	// Recurrence: a list entry the matcher cannot read, so the trust seam it
	// names never triggers the blind pass.
	it.each(TRUST_BOUNDARY_PATHS)(
		"turns on for the listed trust-boundary path %s",
		(entry) => {
			const file = entry.endsWith("/**")
				? `${entry.slice(0, -2)}x/y.ts`
				: entry;
			expect(trust([file])).toBe(true);
			expect(trust(["docs/a.md", file])).toBe(true);
		},
	);

	// Recurrence: a rename moving a trust-boundary file out of its path reads as
	// its new path only; `pathsFromPrFiles` carries the old path too.
	it("counts the old path of a rename out of a trust-boundary file", () => {
		const paths = pathsFromPrFiles([
			{
				filename: "clients/moved-spawn.ts",
				previous_filename: "clients/safe-spawn.ts",
			},
		]);
		expect(trust(paths)).toBe(true);
	});

	// Recurrence: a docs-only PR or an ordinary non-trust code change paying for
	// a blind adversarial pass (including `clients/lens-flag-registry.ts`, which
	// registers UI/retention flags rather than trust gates).
	it.each([
		["docs/a.md"],
		["README.md"],
		[".changelog/5855-blind-pass.md"],
		["clients/index.ts"],
		["clients/lens-flag-registry.ts"],
		["tests/clients/foo.test.ts"],
		["scripts/ci-verdict.mjs"],
		["package.json"],
		["clients/installer-notes.ts"],
		["clients/redact-notes.ts"],
	])("stays off for docs-only and non-trust known path %s", (file) => {
		expect(trust([file])).toBe(false);
	});

	// Recurrence: a security-labelled PR (e.g. dependency CVE pin #5866) whose
	// diff touches no path in TRUST_BOUNDARY_PATHS must still trigger the pass.
	it("turns on when labels include area:security, even on docs-only paths", () => {
		expect(trust(["docs/a.md"], [TRUST_LABEL])).toBe(true);
		expect(trust(["clients/index.ts"], ["enhancement", TRUST_LABEL])).toBe(
			true,
		);
		expect(trust(["docs/a.md"], ["enhancement", "priority:p3"])).toBe(false);
	});

	// Recurrence: doubt must fail closed to `trust=true` (AGENTS.md shape 48).
	it("turns on for an empty list and for a list at the API cap", () => {
		expect(trust([])).toBe(true);
		const capped = Array.from(
			{ length: PR_FILES_API_CAP },
			(_, i) => `docs/f${i}.md`,
		);
		expect(trust(capped)).toBe(true);
		expect(trust(capped.slice(0, PR_FILES_API_CAP - 1))).toBe(false);
	});

	// Recurrence (principles "Gates fail closed"): a path outside the known repo
	// layout, or with traversal/absolute/backslash segments, must never pass as
	// non-trust.
	it.each([
		[""],
		["/clients/index.ts"],
		["clients\\index.ts"],
		["docs/../clients/index.ts"],
		["clients/./index.ts"],
		["clients//index.ts"],
		["clients/installer/../index.ts"],
		["unknown-dir/foo.ts"],
		["auth.ts"],
	])("fails closed to trust=true for unclassified path %j", (file) => {
		expect(trust([file])).toBe(true);
	});

	it("matches the area:security label case-insensitively", () => {
		expect(trust(["docs/a.md"], ["Area:Security"])).toBe(true);
	});

	// Recurrence: a list entry with invalid grammar, a renamed/deleted seam left
	// behind as a dead entry, or duplicate entries.
	it.each(TRUST_BOUNDARY_PATHS)(
		"%s uses file or dir/** grammar and exists in the tree",
		(entry) => {
			expect(entry).toMatch(/^[\w./-]+(?:\/\*\*)?$/);
			const target = entry.endsWith("/**") ? entry.slice(0, -3) : entry;
			expect(fs.existsSync(path.join(root, target)), target).toBe(true);
			if (entry.endsWith("/**"))
				expect(fs.statSync(path.join(root, target)).isDirectory()).toBe(true);
		},
	);

	it("lists no TRUST_BOUNDARY_PATHS entry twice", () => {
		expect(new Set(TRUST_BOUNDARY_PATHS).size).toBe(
			TRUST_BOUNDARY_PATHS.length,
		);
	});

	// Recurrence: a trust seam added to formal/coverage-map.json's
	// adopted-root-trust family or project-trust-seam-ratchet.test.ts's
	// SEAM_MODULES drifting off TRUST_BOUNDARY_PATHS.
	it("covers every adopted-root-trust file and project-trust seam module", () => {
		const coverageMap = JSON.parse(
			fs.readFileSync(path.join(root, "formal/coverage-map.json"), "utf8"),
		) as { map?: Record<string, string[] | string | { families?: string[] }> };
		const adoptedTrustFiles = Object.entries(coverageMap.map ?? {})
			.filter(([, value]) => {
				const families = Array.isArray(value)
					? value
					: (value as { families?: string[] }).families;
				return (
					Array.isArray(families) && families.includes("adopted-root-trust")
				);
			})
			.map(([file]) => file);
		expect(adoptedTrustFiles.length).toBeGreaterThan(0);
		for (const file of adoptedTrustFiles) {
			expect(TRUST_BOUNDARY_PATHS, file).toContain(file);
		}
		const ratchetCode = stripSource(
			fs.readFileSync(
				path.join(root, "tests/config/project-trust-seam-ratchet.test.ts"),
				"utf8",
			),
			{ strings: "keep" },
		);
		const seamMatches = [
			...ratchetCode.matchAll(/module:\s*"(clients\/[^"]+\.js)"/g),
		].map((match) => (match[1] ?? "").replace(/\.js$/, ".ts"));
		expect(seamMatches.length).toBeGreaterThan(0);
		for (const file of seamMatches) {
			expect(TRUST_BOUNDARY_PATHS, file).toContain(file);
		}
	});
});

// #5855 F1: TRUST_BOUNDARY_PATHS is a hand-kept list for a population the
// import graph defines. Recurrence: #5882 r1 found 23 of the 39 files that name
// a project-trust export unlisted (runner-helpers.ts's PATH gate, #4268;
// python-environment.ts; opaque-mutation-scan.ts, a gate #5797 added with
// trust=false), so a diff removing the check read as trust=false. The census
// reads comment-blanked text (strings kept), so prose never makes a file a
// member or an exemption; it fails closed on a spelling it cannot resolve.
const SESSION_REPOSITORY_TRUST_NAMES =
	/\b(?:isUntrustedProjectPath|withUnadmittedRootSpawns|unadmittedSpawnRoot|inUnadmittedSpawnRoot)\b/;
const PROJECT_TRUST_PATH_LITERAL = /["'`/]project-trust\.[cm]?[jt]s["'`]/;
const COMPUTED_DYNAMIC_IMPORT = /\bimport\(\s*(?!["'])/;

// The module is named by its directory and stem, never as one string: the
// project-trust seam ratchet counts a whole-module string in argument position
// as a mock site (tests/config/project-trust-seam-ratchet.test.ts).
const resolvesTo = (
	file: string,
	spec: string,
	dir: string,
	stem: string,
): boolean =>
	spec.startsWith(".") &&
	path.posix
		.normalize(path.posix.join(path.posix.dirname(file), spec))
		.replace(/\.[cm]?[jt]s$/, "") === path.posix.join(dir, stem);

/** Why `file` (repo-relative posix) reaches a project-trust verdict; empty = not a member. */
export function trustSeamReasons(file: string, source: string): string[] {
	const code = stripSource(source, { strings: "keep" });
	const specs = importSpecifiers(code);
	const reasons: string[] = [];
	if (specs.some((spec) => resolvesTo(file, spec, "clients", "project-trust")))
		reasons.push("imports clients/project-trust");
	if (PROJECT_TRUST_PATH_LITERAL.test(code))
		reasons.push("spells project-trust.<ext> as a path literal");
	if (
		specs.some((spec) =>
			resolvesTo(file, spec, "clients", "session-repository"),
		) &&
		SESSION_REPOSITORY_TRUST_NAMES.test(code)
	)
		reasons.push("reads a session-repository trust judgment");
	// Dev harnesses under scripts/ load dist/ by a computed path throughout; the
	// production roots do not, so an unresolved import() there is a hit.
	if (!file.startsWith("scripts/") && COMPUTED_DYNAMIC_IMPORT.test(code))
		reasons.push("import() of a value the census cannot resolve");
	return reasons;
}

/**
 * Members that are not a trust boundary, each with its reason. A row whose
 * file is not a member, or is already listed, is stale and reds.
 */
const TRUST_SEAM_EXEMPT: Record<string, string> = {
	"clients/config-core/provenance.ts":
		"type-only import: TrustDecision aliases ProjectTrustState inside a provenance record; it reads no trust state",
	"clients/deps/ast-grep-napi.ts":
		"import() of the resolved ast-grep package entry (a dependency loader); no trust verdict",
	"clients/deps/web-tree-sitter.ts":
		"import() of the resolved web-tree-sitter package entry (a dependency loader); no trust verdict",
	"scripts/test-smells/check-test-smells.mjs":
		"maintenance host that latches trusted for its own process (#4530); never shipped and pi trust is not consulted",
	"scripts/run-astgrep-pi-lens.mjs":
		"maintenance host that latches trusted for its own process (#4530); never shipped and pi trust is not consulted",
	"scripts/lib/lsp-fixture-workspace.mjs":
		"fixture host adopting trust for its own process; its callers are pinned by tests/config/lsp-script-trust-census.test.ts",
	"scripts/bench-discovery.mjs":
		"benchmark host adopting trust for its own process through scripts/lib/lsp-fixture-workspace.mjs; never shipped and pi trust is not consulted",
};

describe("TRUST_BOUNDARY_PATHS census (#5855 F1)", () => {
	const root = path.resolve(import.meta.dirname, "../..");
	const isListed = (file: string) => classifyChangedFiles([file]).trust;
	const members = () => {
		const files = [
			...["clients", "mcp", "tools", "rules", "scripts"].flatMap((dir) =>
				listSourceFiles(path.join(root, dir), {
					extensions: [".ts", ".mjs"],
				}),
			),
			path.join(root, "index.ts"),
		];
		assertNonEmptyScan("trust-seam census files", files.length, 200);
		return files
			.map((file) => relativePosix(root, file))
			.filter(
				(file) =>
					trustSeamReasons(file, fs.readFileSync(path.join(root, file), "utf8"))
						.length > 0,
			);
	};

	it(
		"lists, or exempts with a reason, every source file that reaches a trust verdict",
		() => {
			const population = members();
			assertNonEmptyScan("trust-seam census members", population.length, 20);
			expect(
				population.filter(
					(file) => !isListed(file) && !(file in TRUST_SEAM_EXEMPT),
				),
				"members absent from TRUST_BOUNDARY_PATHS and from TRUST_SEAM_EXEMPT",
			).toEqual([]);
			expect(
				Object.keys(TRUST_SEAM_EXEMPT).filter(
					(file) => !population.includes(file) || isListed(file),
				),
				"exemption rows that name a non-member or an already-listed file",
			).toEqual([]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	// Recurrence: an enumerated gate misses the next spelling (AGENTS.md shape
	// 48). Each plant is a form the census author did not write a row for. The
	// import plants spell the specifier without an extension so the path-literal
	// arm cannot satisfy them: each reds only when the import arm is neutered.
	it.each([
		[
			"an alias of an export",
			'import { getProjectTrustState as t } from "../project-trust";',
			true,
		],
		[
			"a dynamic import of the module",
			'const m = await import("../project-trust");',
			true,
		],
		["a re-export", 'export * from "../project-trust";', true],
		[
			"a path literal reached through another binding",
			'const n = "project-trust.js";\nconst p = path.join(dir, "project-trust.js");',
			true,
		],
		[
			"an import() of a value reached through another binding",
			'const p = "../project-trust.js";\nawait import(p);',
			true,
		],
		[
			"a session-repository trust judgment",
			'import { isUntrustedProjectPath as untrusted } from "../session-repository.js";',
			true,
		],
		[
			"session-repository imported for an unrelated export",
			'import { sessionRepositoryJudge } from "../session-repository.js";',
			false,
		],
		[
			"prose naming the module",
			'// see project-trust.js\n/* import { x } from "../project-trust.js" */\nconst a = 1;',
			false,
		],
		[
			"an unrelated sibling module",
			'import { x } from "../project-trusted.js";',
			false,
		],
	])("reads %s as code, not prose", (_label, source, member) => {
		expect(trustSeamReasons("clients/lsp/probe.ts", source).length > 0).toBe(
			member,
		);
	});
});

// N2 (#3861): the per-line parse `ghPrFiles` wraps is the ONE place a
// `pulls/{n}/files` body is read; a malformed `--jq` line must throw (the
// full-suite direction) rather than read as an empty list. `exec` is the
// process boundary, so the fake stands in for `gh`, not for the parse.
describe("ghPrFiles: one JSON object per gh --jq line (#3861 N2)", () => {
	it("parses every non-empty line and carries a rename's previous path", () => {
		const exec = () =>
			'{"filename":"clients/a.ts"}\n\n{"filename":"docs/b.md","previous_filename":"clients/c.ts"}\n';
		expect(ghPrFiles("acme/repo", "1", exec)).toEqual([
			"clients/a.ts",
			"docs/b.md",
			"clients/c.ts",
		]);
	});

	it("throws on a malformed line, never reads it as an empty file list", () => {
		const exec = () => '{"filename":"clients/a.ts"}\nnot json\n';
		expect(() => ghPrFiles("acme/repo", "1", exec)).toThrow(
			/malformed gh api --jq line/,
		);
	});

	// #3861 A1: only a whitespace-only line is a blank `--jq` separator; the
	// trim must catch tabs and a bare carriage return too, so none of them
	// reaches `JSON.parse`.
	it("skips whitespace-only and carriage-return-only lines", () => {
		const exec = () =>
			'{"filename":"clients/a.ts"}\n   \n\t\n\r\n{"filename":"docs/b.md"}\n';
		expect(ghPrFiles("acme/repo", "1", exec)).toEqual([
			"clients/a.ts",
			"docs/b.md",
		]);
	});

	// #3861 A2: the error excerpt is bounded to 200 characters; a longer
	// malformed line must not carry its tail into the message.
	it("caps the malformed-line excerpt at 200 characters", () => {
		const exec = () => `${"Z".repeat(250)}TRAILING\n`;
		let message = "";
		try {
			ghPrFiles("acme/repo", "1", exec);
		} catch (error) {
			message = error instanceof Error ? error.message : String(error);
		}
		expect(message).toContain("malformed gh api --jq line");
		expect(message.endsWith("Z".repeat(200))).toBe(true);
	});
});

describe("run (the CLI the changes job calls)", () => {
	function withOutput(
		test: (files: { output: string; summary: string }) => void,
	) {
		const dir = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-changed-files-"),
		);
		try {
			test({
				output: path.join(dir, "output"),
				summary: path.join(dir, "summary"),
			});
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}
	const prArgs = [
		"--event",
		"pull_request",
		"--repo",
		"apmantza/pi-lens",
		"--pr",
		"3807",
	];
	const outputs = (file: string) =>
		Object.fromEntries(
			fs
				.readFileSync(file, "utf8")
				.trim()
				.split("\n")
				.map((line) => line.split("=")),
		);

	it("writes code=false for a docs-only pull request and reads the PR it was given", () => {
		withOutput((files) => {
			const seen: string[][] = [];
			const code = run(prArgs, {
				env: {
					GITHUB_OUTPUT: files.output,
					GITHUB_STEP_SUMMARY: files.summary,
				},
				fetchFiles: (repo: string, pr: string) => {
					seen.push([repo, pr]);
					return ["docs/a.md", ".changelog/b.md"];
				},
				log: () => {},
			});
			expect(code).toBe(0);
			expect(seen).toEqual([["apmantza/pi-lens", "3807"]]);
			expect(outputs(files.output)).toEqual({
				code: "false",
				formal: "false",
				formal_dirs: "all",
				smoke: "false",
				hotpath: "false",
				install: "false",
				posix: "false",
				trust: "false",
				macos: "false",
			});
			expect(fs.readFileSync(files.summary, "utf8")).toMatch(
				/^changes: code=false formal=false smoke=false hotpath=false install=false posix=false trust=false macos=false -- docs-only diff/,
			);
		});
	});

	it("writes trust=true when --labels includes area:security on a docs-only PR", () => {
		withOutput((files) => {
			const code = run([...prArgs, "--labels", "enhancement, area:security"], {
				env: {
					GITHUB_OUTPUT: files.output,
					GITHUB_STEP_SUMMARY: files.summary,
				},
				fetchFiles: () => ["docs/a.md"],
				log: () => {},
			});
			expect(code).toBe(0);
			expect(outputs(files.output)).toEqual({
				code: "false",
				formal: "false",
				formal_dirs: "all",
				smoke: "false",
				hotpath: "false",
				install: "false",
				posix: "false",
				trust: "true",
				macos: "false",
			});
			expect(fs.readFileSync(files.summary, "utf8")).toMatch(
				/^changes: code=false formal=false smoke=false hotpath=false install=false posix=false trust=true macos=false -- docs-only diff/,
			);
		});
	});

	// Recurrence: master losing the full suite when a non-PR event was read as
	// docs-only. Only a pull_request is ever classified; every other event runs
	// everything and never reads the API.
	it.each(["push", "workflow_dispatch", "schedule"])(
		"runs everything for a %s event without reading the API",
		(event) => {
			withOutput((files) => {
				const code = run(["--event", event], {
					env: { GITHUB_OUTPUT: files.output },
					fetchFiles: () => {
						throw new Error("must not be called");
					},
					log: () => {},
				});
				expect(code).toBe(0);
				expect(outputs(files.output)).toEqual({
					code: "true",
					formal: "true",
					formal_dirs: "all",
					smoke: "true",
					hotpath: "true",
					install: "true",
					posix: "true",
					trust: "true",
					macos: "true",
				});
			});
		},
	);

	// Recurrence: an API failure reading as docs-only (skipping the suite on an
	// unread diff) or crashing the job red. It must run everything and exit 0.
	it("runs everything when the file list cannot be read", () => {
		withOutput((files) => {
			const code = run(prArgs, {
				env: { GITHUB_OUTPUT: files.output },
				fetchFiles: () => {
					throw new Error("HTTP 502: bad gateway\nsecond line");
				},
				log: () => {},
			});
			expect(code).toBe(0);
			expect(outputs(files.output)).toEqual({
				code: "true",
				formal: "true",
				formal_dirs: "all",
				smoke: "true",
				hotpath: "true",
				install: "true",
				posix: "true",
				trust: "true",
				macos: "true",
			});
		});
	});

	// Recurrence: a rename CODE -> docs deleting a code file. The API lists the
	// new path as `filename` and the old one only as `previous_filename`.
	it("counts a rename's previous path", () => {
		const paths = pathsFromPrFiles([
			{ filename: "docs/moved.md", previous_filename: "clients/old-name.ts" },
			{ filename: "docs/plain.md" },
		]);
		expect(paths).toEqual([
			"docs/moved.md",
			"clients/old-name.ts",
			"docs/plain.md",
		]);
		expect(classifyChangedFiles(paths).code).toBe(true);
		expect(classifyChangedFiles(["docs/moved.md", "docs/plain.md"]).code).toBe(
			false,
		);
	});

	it("rejects bad arguments with exit 2 and writes nothing", () => {
		withOutput((files) => {
			for (const args of [
				[],
				["--event", "pull_request"],
				["--event", "pull_request", "--repo", "nope", "--pr", "1"],
				["--event", "pull_request", "--repo", "a/b", "--pr", "x1"],
				["--event", "push", "--bogus", "1"],
				["--event", "push", "--labels"],
			]) {
				expect(
					run(args, {
						env: { GITHUB_OUTPUT: files.output },
						fetchFiles: () => ["docs/a.md"],
						log: () => {},
					}),
				).toBe(2);
			}
			expect(fs.existsSync(files.output)).toBe(false);
		});
	});

	it("parses the workflow's exact argument shape (an empty --pr on a push)", () => {
		expect(
			parseArgs(["--event", "push", "--repo", "apmantza/pi-lens", "--pr", ""]),
		).toEqual({
			event: "push",
			repo: "apmantza/pi-lens",
			pr: "",
			labels: [],
			before: null,
			after: null,
		});
	});

	it("parses comma-separated --labels and ignores empty entries", () => {
		expect(
			parseArgs([
				"--event",
				"pull_request",
				"--repo",
				"apmantza/pi-lens",
				"--pr",
				"5855",
				"--labels",
				" area:security , , priority:p3 ",
			]),
		).toEqual({
			event: "pull_request",
			repo: "apmantza/pi-lens",
			pr: "5855",
			labels: ["area:security", "priority:p3"],
			before: null,
			after: null,
		});
	});
});

// #3878: a master push model-checks only a model or tooling change; the full
// TLC run is the nightly's. The range comes from git, injected here at the
// process boundary; the real step's inputs are ci.yml's BEFORE and AFTER.
describe("run on a push (#3878)", () => {
	const BEFORE = "a".repeat(40);
	const AFTER = "b".repeat(40);
	const pushArgs = [
		"--event",
		"push",
		"--repo",
		"apmantza/pi-lens",
		"--pr",
		"",
		"--before",
		BEFORE,
		"--after",
		AFTER,
	];
	const FULL = {
		formal_dirs: "all",
		code: "true",
		smoke: "true",
		hotpath: "true",
		install: "true",
		posix: "true",
		trust: "true",
		macos: "true",
	};
	function push(
		args: string[],
		fetchPushFiles: (before: string, after: string) => string[],
	) {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-push-files-"));
		try {
			const output = path.join(dir, "output");
			const lines: string[] = [];
			expect(
				run(args, {
					env: { GITHUB_OUTPUT: output },
					fetchPushFiles,
					log: (line) => lines.push(line),
				}),
			).toBe(0);
			return {
				out: Object.fromEntries(
					fs
						.readFileSync(output, "utf8")
						.trim()
						.split("\n")
						.map((line) => line.split("=")),
				),
				line: lines.join("\n"),
			};
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}

	// Recurrence: master model-checked on every push (63% of 13,800 TLC runner
	// minutes in the 2026-12-10 audit). A push that moves no model must not.
	it.each([
		["a source file", ["clients/index.ts"], "true"],
		["a docs file", ["docs/ci.md"], "false"],
		["a test file", ["tests/a.test.ts", ".changelog/1-x.md"], "false"],
	])("leaves TLC to the nightly for a push of %s", (_label, files, hotpath) => {
		const seen: string[][] = [];
		const { out, line } = push(pushArgs, (before, after) => {
			seen.push([before, after]);
			return files;
		});
		expect(seen).toEqual([[BEFORE, AFTER]]);
		expect(out).toEqual({ ...FULL, formal: "false", hotpath });
		expect(line).toContain("waits for the nightly");
	});

	it.each([
		["a model", ["clients/index.ts", "formal/file-locks/FileLock.tla"]],
		["a model config", ["formal/read-guard/ReadGuard.cfg"]],
		["the checker", ["scripts/check-tla-models.mjs"]],
		["the cost table", ["scripts/tla-model-costs.json"]],
		["ci.yml", [".github/workflows/ci.yml"]],
	])("model-checks a push that moves %s", (_label, files) => {
		const { out, line } = push(pushArgs, () => files);
		expect(out).toEqual({
			...FULL,
			formal: "true",
			hotpath: ["a model", "ci.yml"].includes(_label) ? "true" : "false",
		});
		expect(line).toContain("push: TLA+ runs");
	});

	// Recurrence: the failure direction of every classifier is the full suite
	// (AGENTS.md shape 48). A range this run cannot read must not read as
	// "no model moved".
	it.each([
		[
			"a thrown diff",
			() => {
				throw new Error("fatal: bad object\nsecond line");
			},
		],
		["an empty diff", () => []],
		[
			"a capped diff",
			() =>
				Array.from({ length: PR_FILES_API_CAP }, (_, i) => "docs/" + i + ".md"),
		],
	])("model-checks a push whose range is %s", (_label, fetch) => {
		const { out, line } = push(pushArgs, fetch);
		expect(out).toEqual({ ...FULL, formal: "true" });
		expect(line).not.toContain("second line");
	});

	// Recurrence: a push event with no range (an older caller, the empty
	// `github.event.before` of a first push) keeps the unconditional run.
	it.each([
		["no --before or --after", ["--event", "push"]],
		[
			"an empty --before",
			[...pushArgs.slice(0, 6), "--before", "", "--after", AFTER],
		],
		[
			"an empty --after",
			[...pushArgs.slice(0, 6), "--before", BEFORE, "--after", ""],
		],
	])("model-checks a push given %s without reading git", (_label, args) => {
		const { out } = push(args, () => {
			throw new Error("git must not be read without a range");
		});
		expect(out).toEqual({ ...FULL, formal: "true" });
	});

	// Only a push narrows. Dispatch and schedule still run the full suite.
	it.each(["schedule", "workflow_dispatch"])(
		"keeps formal=true for a %s event that carries a range",
		(event) => {
			const args = ["--event", event, ...pushArgs.slice(2)];
			expect(push(args, () => ["docs/ci.md"]).out).toEqual({
				...FULL,
				formal: "true",
			});
		},
	);
});

describe("gitPushFiles (#3878)", () => {
	const BEFORE = "a".repeat(40);
	const AFTER = "b".repeat(40);
	// git's documented contract at the process boundary: without -z, a path with
	// a non-ASCII byte prints C-quoted (core.quotePath); with -z it prints raw
	// and NUL-terminated. A real git was probed for both forms (see the PR body).
	const fakeGit = (_file: string, args: string[]) =>
		args.includes("-z")
			? "formal/\u00e9/M.cfg\0clients/a.ts\0"
			: '"formal/\\303\\251/M.cfg"\nclients/a.ts\n';

	// Recurrence: CodeRabbit on PR #6036. The newline form printed a quoted
	// path no classifier rule matches, so a push that only moved
	// formal/<non-ASCII>/M.cfg read formal=false and skipped TLC.
	it("returns an unquoted non-ASCII path, so a model change there is still a model change", () => {
		const files = gitPushFiles(BEFORE, AFTER, fakeGit);
		expect(files).toEqual(["formal/\u00e9/M.cfg", "clients/a.ts"]);
		expect(classifyChangedFiles(files).formal).toBe(true);
	});

	it("diffs without rename detection, so a rename contributes both paths", () => {
		let argv: string[] = [];
		gitPushFiles(BEFORE, AFTER, (_file, args) => {
			argv = args;
			return "";
		});
		expect(argv).toEqual([
			"diff",
			"-z",
			"--no-renames",
			"--name-only",
			BEFORE,
			AFTER,
		]);
	});

	// SHA-1 and SHA-256 object ids are the two shapes git has.
	it.each([[40], [64]])(
		"passes a %d-digit object id through to git",
		(size) => {
			const id = "c".repeat(size);
			let argv: string[] = [];
			gitPushFiles(id, id, (_file, args) => {
				argv = args;
				return "";
			});
			expect(argv.slice(-2)).toEqual([id, id]);
		},
	);

	// Recurrence: an option-shaped ref reaching git (`--output=<file>` writes a
	// file). Only full object ids pass; run() falls back to the full suite.
	it.each([
		["--output=x"],
		["HEAD~1"],
		["main"],
		[""],
		["a".repeat(39)],
		["a".repeat(41)],
		["a".repeat(63)],
		["a".repeat(65)],
		["--" + "a".repeat(40)],
		["a".repeat(40) + "\n--output=x"],
		["A".repeat(40)],
	])("refuses %j as a ref before spawning git", (ref) => {
		const exec = () => {
			throw new Error("git was spawned");
		};
		expect(() => gitPushFiles(ref, AFTER, exec)).toThrow(
			"not a full commit id",
		);
		expect(() => gitPushFiles(BEFORE, ref, exec)).toThrow(
			"not a full commit id",
		);
	});
});

// #5182: a pull request model-checks only the formal/ folders its diff moves.
// Recurrence: every formal/ edit ran all models, about 22 runner minutes a head.
describe("classifyChangedFiles: which TLA+ model folders a diff moves (#5182)", () => {
	it.each([
		// The diff of merge 4e0537505 (PR #6578) for formal/ plus its code.
		[
			"one model folder",
			[
				"clients/dispatch/dispatcher.ts",
				"formal/blocker-pending/BlockerPending.tla",
				"formal/blocker-pending/CarryGateB.cfg",
				"formal/blocker-pending/README.md",
			],
			"blocker-pending",
		],
		[
			"two folders and the two non-model files",
			[
				"formal/read-guard/ReadGuard.cfg",
				"formal/file-locks/FileLock.tla",
				"formal/coverage-map.json",
				"formal/switch-pins.json",
			],
			"file-locks,read-guard",
		],
		["no formal path", ["clients/index.ts"], "all"],
		[
			"the checker",
			["formal/read-guard/A.cfg", "scripts/check-tla-models.mjs"],
			"all",
		],
		[
			"the cost table",
			["formal/read-guard/A.cfg", "scripts/tla-model-costs.json"],
			"all",
		],
		["ci.yml", ["formal/read-guard/A.cfg", ".github/workflows/ci.yml"], "all"],
		[
			"the classifier",
			["formal/read-guard/A.cfg", "scripts/ci-changed-files.mjs"],
			"all",
		],
		["the shard packer", ["scripts/lib/test-shard-assignment.mjs"], "all"],
		[
			"a file at formal/ root",
			["formal/read-guard/A.cfg", "formal/new.json"],
			"all",
		],
		["an unknown extension", ["formal/file-locks/repro.mjs"], "all"],
		["a nested path", ["formal/read-guard/sub/A.cfg"], "all"],
		["a traversal", ["formal/read-guard/../A.cfg"], "all"],
		["a non-ASCII folder", ["formal/\u00e9/M.cfg"], "all"],
	])("%s", (_label, paths, dirs) => {
		expect(classifyChangedFiles(paths).formalDirs).toBe(dirs);
	});

	it.each([
		["scripts/ci-changed-files.mjs"],
		["scripts/lib/test-shard-assignment.mjs"],
	])("model-checks a diff of %s", (path) => {
		expect(classifyChangedFiles([path]).formal).toBe(true);
	});
});

// #5182: most model changes also touch the cost table. Only its rows may
// narrow the run; every doubt about the table checks every model.
describe("the TLA+ cost table selects the folders of its changed rows (#5182)", () => {
	const TABLE = "scripts/tla-model-costs.json";
	const base = {
		note: "n",
		files: { "formal/file-locks/A.cfg": 1, "formal/read-guard/B.cfg": 2 },
		states: { "formal/file-locks/A.cfg": 10 },
	};
	const dirsFor = (head: unknown, before: unknown = base) => {
		const text = (value: unknown) =>
			typeof value === "string" ? value : JSON.stringify(value);
		return classifyChangedFiles([TABLE], {
			costTables: { base: text(before), head: text(head) },
		}).formalDirs;
	};

	it.each([
		[
			"a changed row",
			{ ...base, files: { ...base.files, "formal/read-guard/B.cfg": 3 } },
			"read-guard",
		],
		[
			"an added row",
			{ ...base, files: { ...base.files, "formal/lsp-crash/C.cfg": 1 } },
			"lsp-crash",
		],
		[
			"a removed row",
			{ ...base, files: { "formal/file-locks/A.cfg": 1 } },
			"read-guard",
		],
		[
			"a changed state count",
			{ ...base, states: { "formal/file-locks/A.cfg": 11 } },
			"file-locks",
		],
	])("narrows to %s", (_name, head, dirs) => {
		expect(dirsFor(head)).toBe(dirs);
	});

	const moved = { ...base.files, "formal/read-guard/B.cfg": 3 };
	it.each([
		["a head that does not parse", "{", base],
		["a base that does not parse", { ...base, files: moved }, "{"],
		["a change outside the rows", { ...base, files: moved, note: "m" }, base],
		["a new key", { ...base, files: moved, max: 1 }, base],
		["rows that are not an object", { ...base, files: 5 }, base],
		["a table that is not an object", "null", base],
		[
			"a row that names no model config",
			{ ...base, files: { ...moved, "formal/x.cfg": 1 } },
			base,
		],
		["no changed row", base, base],
	])("checks every model for %s", (_name, head, before) => {
		expect(dirsFor(head, before)).toBe("all");
	});

	// `sources` names the runs the timings came from; no model is picked by it.
	it("ignores `sources` beside a changed row, which alone selects no folder", () => {
		const sourced = { ...base, sources: ["run-2"] };
		expect(dirsFor({ ...sourced, files: moved })).toBe("read-guard");
		expect(dirsFor(sourced)).toBe("all");
		expect(
			classifyChangedFiles([TABLE, "formal/lsp-crash/C.tla"], {
				costTables: {
					base: JSON.stringify(base),
					head: JSON.stringify(sourced),
				},
			}).formalDirs,
		).toBe("lsp-crash");
	});

	it("checks every model when no tables were read", () => {
		expect(classifyChangedFiles([TABLE]).formalDirs).toBe("all");
	});

	const outputFor = (fetchCostTables: () => { base: string; head: string }) => {
		const lines: string[] = [];
		run(["--event", "pull_request", "--repo", "o/r", "--pr", "1"], {
			env: {},
			fetchFiles: () => [TABLE, "formal/blocker-pending/X.tla"],
			fetchCostTables,
			log: (line: string) => lines.push(line),
		});
		return lines.join("\n");
	};

	it("adds the rows' folders to the diff's own in the CLI", () => {
		const head = { ...base, files: moved };
		expect(
			outputFor(() => ({
				base: JSON.stringify(base),
				head: JSON.stringify(head),
			})),
		).toContain("formal_dirs=blocker-pending,read-guard");
	});

	it("checks every model in the CLI when the base cannot be read", () => {
		expect(
			outputFor(() => {
				throw new Error("no base");
			}),
		).toContain("formal_dirs=all");
	});

	it("reads both sides of the pull request merge commit", () => {
		const calls: string[] = [];
		const tables = gitCostTables((_file: string, args: string[]) => {
			calls.push(args.join(" "));
			return args[0] === "show" ? args[1] : "";
		});
		expect(calls[0]).toBe("rev-parse --verify --quiet HEAD^2");
		expect(tables).toEqual({ base: `HEAD^1:${TABLE}`, head: `HEAD:${TABLE}` });
	});
});

// #3801: `macos` decides whether a pull request runs the macOS leg of ci.yml.
describe("classifyChangedFiles macos", () => {
	const macos = (paths: string[]) => classifyChangedFiles(paths).macos;

	it.each([
		// The classifier decides whether the leg runs at all.
		"scripts/ci-changed-files.mjs",
		"package.json",
		"clients/installer/index.ts",
		"clients/safe-spawn.ts",
		"clients/spawn-output-cap.ts",
		"clients/process-snapshot.ts",
		"clients/runtime-session.ts",
		"clients/path-utils.ts",
		"clients/lsp/launch.ts",
		"clients/lsp/client.ts",
		"clients/lsp/capability-detection.ts",
		"clients/process-bridge.ts",
		"clients/diagnostic-dispositions.ts",
		"clients/host-tool-path.ts",
		"clients/spawn-abort-scope.ts",
		"index.ts",
	])("covers the install, startup or process file %s", (file) => {
		expect(macos(["docs/a.md", file])).toBe(true);
	});

	it.each(["docs/a.md", "clients/formatters.ts", "tests/clients/foo.test.ts"])(
		"is false for %s",
		(file) => {
			expect(macos([file])).toBe(false);
		},
	);

	it("is true when the list cannot be trusted", () => {
		expect(macos([])).toBe(true);
		expect(
			macos(Array.from({ length: PR_FILES_API_CAP }, (_, i) => `docs/${i}.md`)),
		).toBe(true);
	});
});

// #3801 F7: recurrence prevented: an edit to a test only the macOS leg runs for
// real skipped that leg, or selected it with every check step switched off.
describe("the macOS leg's own test files (#3801)", () => {
	const listed = [
		...fs
			.readFileSync(
				new URL("../../.github/workflows/ci.yml", import.meta.url),
				"utf8",
			)
			.matchAll(/^\s+node_modules\/\.bin\/vitest run (.+)$/gm),
	].flatMap(([, args]) =>
		args.split(" ").filter((arg) => arg.startsWith("tests/")),
	);

	it("are all read from the leg", () => {
		expect(listed).toHaveLength(9);
	});

	it.each(listed)("runs the leg and its checks for %s", async (file) => {
		const result = classifyChangedFiles([file]);
		expect(result.macos).toBe(true);
		expect(result.hotpath).toBe(true);
	});
});
