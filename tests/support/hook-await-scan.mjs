/**
 * Pure detection logic for the #2523 hook-await-bounds sweep
 * (`tests/config/hook-await-bounds.test.ts`), pulled out so it has exactly
 * ONE home: the governance test imports it to build the guard, and
 * `scripts/rekey-hook-await-exemptions.mjs` imports the SAME functions to
 * recompute occurrence keys mechanically after a merge shifts lines near a
 * flagged site. A vitest test file cannot be `import()`ed by a plain Node
 * script (its top-level `describe()`/`it()` calls need a running vitest
 * worker), so the detector has to live somewhere script-reachable — this
 * module, not a second hand-copied implementation (the single-source-of-truth
 * rule: a script that reimplements the regexes would drift from the test the
 * moment either one changes).
 *
 * No vitest import anywhere in this file — that is what makes it importable
 * from a bare `node` process.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { jsTsCandidatePaths } from "../../clients/review-graph/import-resolvers.js";
import { lineContentHash } from "../../clients/read-guard.js";
import {
	listSourceFiles,
	matchingCloseIndex,
	nextNonSpace,
	readWalkedFile,
	relativePosix,
	stableOccurrenceKey,
	stripSource,
} from "./sweep-kit.js";
/** The one module allowed to spell a timeout race: the canonical implementation. */
export const DEFINITION_FILE = "clients/deadline-utils.ts";
/** An `await` token that is a KEYWORD, not a property name or an identifier tail. */
const AWAIT_TOKEN = /(?<![.\w$])await(?![\w$])/g;
/** Every mention of the `Promise` global, value or type. */
const PROMISE_TOKEN = /(?<![\w$])Promise(?![\w$])/g;
/**
 * What may follow a `Promise` mention that is neither a race nor a timer: type
 * arguments, or a static that settles on its own inputs. `race` and `any` are
 * absent on purpose, and so is `withResolvers`, whose settle functions leave
 * the call.
 */
const HARMLESS_AFTER_PROMISE =
	/^\s*(?:<|\.\s*(?:all|allSettled|resolve|reject)(?![\w$]))/;
/** Anything that arms a timer, a renamed or injected `setTimeout` included. */
const TIMER_ARM = /setTimeout|setInterval|\bAbortSignal\s*\.\s*timeout/;
/**
 * `setTimeout` read as a value (`const arm = setTimeout`, `import { setTimeout
 * as delay }`): the timer is then armed under a name the scan does not know.
 */
const TIMER_REFERENCE =
	/(?<!typeof\s+)(?<![\w$])setTimeout(?![\w$])(?!\s*(?:\?\.\s*)?\()/g;
/** An executor's parameter list: plain names only. */
const EXECUTOR_PARAMS = /^\(\s*(?:\(([\w$\s,]*)\)|([\w$]+))\s*=>/;
/** The only call shape that carries a real bound. See {@link SWEEP_HEURISTIC_LIMITS}. */
const BOUNDED_CALL = /^\s*bounded\s*\(/;
/**
 * Text of the call's own parentheses, starting at the `(` at or after
 * `from`. Paren matching over STRIPPED source, so a paren inside a comment or
 * string cannot unbalance it. Bounded by `maxChars` so one pathological
 * expression cannot turn this into a whole-file scan.
 */
function callArguments(stripped, from, maxChars = 4000) {
	const open = stripped.indexOf("(", from);
	if (open < 0) return "";
	const end = Math.min(stripped.length, open + maxChars);
	// #3134: the depth count is `sweep-kit.ts`'s `matchingCloseIndex`, run
	// over a `maxChars`-bounded WINDOW (`stripped.slice(open, end)`, not the
	// whole `stripped` prefix) so the cap this function exists for — "one
	// pathological expression cannot turn this into a whole-file scan" —
	// still bounds both the scan and the allocation, not just the scan.
	const window = stripped.slice(open, end);
	const close = matchingCloseIndex(window, 0, "(", ")");
	return close === -1 ? window : window.slice(0, close + 1);
}
/**
 * Is the expression starting at `at` (just past an `await`) bounded?
 *
 * Exactly ONE accepted form: `bounded(...)` (#2530 round 3 F1). Round 1
 * accepted a second, `withDeadline`/`withTimeout`/`withBudget`/
 * `withinRemaining` whenever the word `signal` appeared anywhere in the
 * call's own parentheses — but none of those helpers takes a `signal`
 * parameter at all (`DeadlineOptions` has no such field), so the match was
 * pure text: `withBudget(sweep(cwd, { signal }), 500)` read as bounded
 * because `signal` was in the argument list, even though it is threaded to
 * the WRAPPED work, not to the race that decides how long this await waits.
 * That is exactly the deadline-only hole #2523 exists to close, reopened by
 * substring match. Zero sites in the scanned tree relied on it (measured:
 * the flagged set is identical with or without the allowance), so dropping
 * it costs nothing today and closes a hole slice 2 would otherwise walk
 * into.
 */
function isBoundedAwait(stripped, at) {
	const head = stripped.slice(at, at + 80);
	return BOUNDED_CALL.test(head);
}
/** 1-based line number of `offset` in `source`. */
function lineOf(source, offset) {
	return source.slice(0, offset).split("\n").length;
}
/**
 * Every unbounded-await LINE in one already-stripped source, 1-based.
 *
 * Exported so the detector itself can be pinned against synthetic fixtures
 * (the mutation tests in `tests/config/hook-await-bounds.test.ts`) rather
 * than only against whatever happens to be in the tree today — a detector
 * that quietly stops detecting is defect shape 10 wearing a green check.
 */
export function findUnboundedAwaitLines(stripped) {
	const hits = new Set();
	for (const match of stripped.matchAll(AWAIT_TOKEN)) {
		const at = match.index + match[0].length;
		if (isBoundedAwait(stripped, at)) continue;
		hits.add(lineOf(stripped, match.index));
	}
	return [...hits].sort((a, b) => a - b);
}
/** The index just past a `<...>` list starting at `open`; `=>` closes nothing. */
function afterTypeArguments(stripped, open) {
	let depth = 0;
	for (let i = open; i < stripped.length; i++) {
		if (stripped[i] === "<") depth++;
		else if (stripped[i] === ">" && stripped[i - 1] !== "=" && --depth === 0) {
			return i + 1;
		}
	}
	return stripped.length;
}
/**
 * Is this `new Promise(...)` argument text free of a timer race? True when it
 * arms no timer, or when it is a plain delay: one `setTimeout` whose own
 * parentheses hold every use of the executor's settle parameters, so nothing
 * but the timer can settle it.
 */
function isTimerFreeOrDelay(executor) {
	const arm = TIMER_ARM.exec(executor);
	if (!arm) return true;
	const call = /^setTimeout\s*\(/.exec(executor.slice(arm.index));
	const params = EXECUTOR_PARAMS.exec(executor);
	if (!call || !params) return false;
	const open = arm.index + call[0].length - 1;
	const close = matchingCloseIndex(executor, open, "(", ")");
	const outside =
		executor.slice(params[0].length, open) + executor.slice(close + 1);
	const names = (params[1] ?? params[2]).split(",").map((name) => name.trim());
	const used = new Set(outside.match(/[\w$]+/g));
	return !names.some((name) => used.has(name));
}
/**
 * Every line in one already-stripped source, 1-based, that spells a hand-rolled
 * timeout race or a form this scan cannot read as something else (#6387).
 *
 * It classifies each `Promise` mention and admits only type uses, `instanceof`,
 * the statics in {@link HARMLESS_AFTER_PROMISE}, and a `new Promise` that
 * {@link isTimerFreeOrDelay} accepts. Every `race` and `any` is a hit whether
 * or not a timer is in view: the timer arm may be built in a helper, and a
 * line window missed the one `clients/lsp/client.ts` arms 50 lines up.
 */
export function findHandRolledRaceLines(stripped) {
	const offsets = [...stripped.matchAll(TIMER_REFERENCE)].map((m) => m.index);
	for (const { index } of stripped.matchAll(PROMISE_TOKEN)) {
		const end = index + "Promise".length;
		const before = stripped.slice(Math.max(0, index - 60), index);
		if (/\bnew\s+(?:globalThis\s*\.\s*)?$/.test(before)) {
			let open = nextNonSpace(stripped, end);
			if (stripped[open] === "<") {
				open = nextNonSpace(stripped, afterTypeArguments(stripped, open));
			}
			const close =
				stripped[open] === "("
					? matchingCloseIndex(stripped, open, "(", ")")
					: -1;
			if (close !== -1 && isTimerFreeOrDelay(stripped.slice(open, close + 1))) {
				continue;
			}
		} else if (
			/\binstanceof\s+$/.test(before) ||
			HARMLESS_AFTER_PROMISE.test(stripped.slice(end, end + 60))
		) {
			continue;
		}
		offsets.push(index);
	}
	return [...new Set(offsets.map((offset) => lineOf(stripped, offset)))].sort(
		(a, b) => a - b,
	);
}
/**
 * A CALL to {@link DEFINITION_FILE}'s `bounded()`, as opposed to any of the
 * `bounded*` identifiers around it. The lookbehind refuses a property access
 * (`deps.bounded(`) and an identifier tail (`unbounded(`); requiring `(` after
 * an optional type-argument list refuses `boundedLspCall(`, `boundedNumber(`
 * and `BoundedFifoMap`.
 */
const BOUNDED_CALL_HEAD = /(?<![.\w$])bounded\s*(?:<[^<>()]*>\s*)?\(/g;
/**
 * The `signal` property inside a `bounded()` options object, in either
 * spelling: `signal: expr` or the shorthand `signal` (followed by `,` or the
 * object's closing brace).
 */
const SIGNAL_PROPERTY = /(?:^|[,{(\s])signal\s*(?::|,|\})/;
/**
 * Every shipped `bounded()` CALL line in one already-stripped source, 1-based
 * — reported at the `signal:` property when the call spells one, and at the
 * call head otherwise.
 *
 * ## What this family is for (#2557 review F2)
 *
 * `bounded()`'s `signal` is a REQUIRED property typed `AbortSignal |
 * undefined`: the key must be written (so a deadline-only call cannot
 * compile), but several real seams hold an optional signal and pass it
 * straight through, which leaves them on ONE live bound whenever the caller
 * genuinely had none. That is weaker than #2523's contract, so it is not
 * forbidden — it is ENUMERATED, and the enumeration is what this detector
 * feeds.
 *
 * Round 1 of this PR enumerated the same fact by counting a `NEVER_ABORTED`
 * sentinel constant instead. The sentinel duplicated behaviour `bounded()`
 * already had (it treats a missing signal as one that never aborts), so it was
 * a second concept on an issue whose entire premise is that one primitive
 * replaces the private copies — the reviewer's net-count finding. Deleting it
 * loses nothing here: the registry keys on the CALL, not on a spelling a
 * caller has to remember to use, so it also covers the sites that never named
 * the sentinel.
 *
 * Deliberately NOT a heuristic over the argument's TEXT. "Is this expression
 * possibly `undefined`" is a type question; a regex for `??` / `||` /
 * `undefined` would call `signal: options.signal` — the bootstrap seam, whose
 * parameter is optional and which is the single most important site here —
 * clean, which is the false-negative direction a guard must never take. Every
 * call is registered instead, and its entry states where its signal comes
 * from.
 */
export function findBoundedCallLines(stripped) {
	return [...new Set(findBoundedCalls(stripped).map((call) => call.line))].sort(
		(a, b) => a - b,
	);
}
/**
 * The first top-level argument of a call's own `(...)` text, and the text
 * after the comma that ends it (`rest` is `""` for a one-argument call).
 * Depth is counted over `([{` so a thunk's parameter list, an object literal
 * and a nested call cannot end the argument early.
 */
function splitFirstArgument(args) {
	let depth = 0;
	for (let i = 1; i < args.length; i++) {
		const ch = args[i];
		if (ch === "(" || ch === "[" || ch === "{") depth++;
		else if (ch === ")" || ch === "]" || ch === "}") depth--;
		else if (ch === "," && depth === 0) {
			return {
				first: args.slice(1, i),
				rest: args.slice(i + 1),
				restFrom: i + 1,
			};
		}
	}
	return { first: args.slice(1, -1), rest: "", restFrom: args.length };
}
/**
 * Is `first` (the already-stripped first argument of a `bounded()` call) a
 * function LITERAL: the thunk form (#5550)? Admits `function`, an arrow with
 * a parenthesised parameter list (with or without a return type) and a bare
 * `x => ...`, each optionally `async`. Everything else, an identifier, a
 * call, a member access, a conditional, an arrow bound to a local first, is
 * the promise form: the detector cannot see what a name holds, so it never
 * credits one with the thunk's cancel (a gate admits the known-good literal
 * and refuses the rest).
 */
export function isThunkLiteral(first) {
	const text = first.replace(/^\s+/, "").replace(/^async\b\s*/, "");
	if (/^function\b/.test(text)) return true;
	if (/^[A-Za-z_$][\w$]*\s*=>/.test(text)) return true;
	if (!text.startsWith("(")) return false;
	const close = matchingCloseIndex(text, 0, "(", ")");
	if (close === -1) return false;
	return /^\s*(?::[^=;]*?)?=>/.test(text.slice(close + 1));
}
/**
 * Every shipped `bounded()` CALL in one already-stripped source: the line
 * {@link findBoundedCallLines} keys it on, and its form, `"thunk"` (a function
 * literal, #5550) or `"promise"` (anything else).
 *
 * The `signal` property is looked up AFTER the first argument only: a thunk's
 * body spells `signal` too (it is the parameter), and keying on that line
 * would let the options' own `signal` change without re-keying the row.
 */
export function findBoundedCalls(stripped) {
	const calls = [];
	for (const match of stripped.matchAll(BOUNDED_CALL_HEAD)) {
		const head = lineOf(stripped, match.index);
		const args = callArguments(stripped, match.index + match[0].length - 1);
		const { first, rest, restFrom } = splitFirstArgument(args);
		const restLines = rest.split("\n");
		const offset = restLines.findIndex((l) => SIGNAL_PROPERTY.test(l));
		const restLineBase = args.slice(0, restFrom).split("\n").length - 1;
		calls.push({
			line: offset < 0 ? head : head + restLineBase + offset,
			form: isThunkLiteral(first) ? "thunk" : "promise",
		});
	}
	return calls;
}
/**
 * A module specifier naming {@link DEFINITION_FILE} (`./deadline-utils.js`,
 * `../clients/deadline-utils`), read from RAW source because the strip blanks
 * strings.
 */
const DEADLINE_UTILS_SPECIFIER =
	/["'][^"'\n]*\/deadline-utils(?:\.js|\.ts)?["']/;
/**
 * Every OTHER way a module that imports {@link DEFINITION_FILE} can reach
 * `bounded()`: an alias (`const b = bounded`, `import { bounded as b }`), a
 * value passed on (`run(bounded, p, o)`), a re-export (named, or
 * `export * from`, which hands every name to a barrel's consumers), a namespace import
 * (`import * as du from ".../deadline-utils.js"`, whose `du.bounded(` the call
 * detector cannot see) and a dynamic `import(".../deadline-utils.js")`. The
 * call detector cannot see where such a reference ends up called, so the form
 * is refused instead of guessed at (#5550; AGENTS.md shape 69). Admitted: the
 * call head itself and a plain, un-aliased `import { bounded }` specifier.
 * Takes RAW source (it needs the specifier strings the strip blanks).
 */
export function findBoundedReferenceLines(raw) {
	if (!DEADLINE_UTILS_SPECIFIER.test(raw)) return [];
	const stripped = stripSource(raw);
	const hits = new Set();
	const rawWithStrings = stripSource(raw, { strings: "keep" });
	for (const match of rawWithStrings.matchAll(
		/(?:\*\s+as\s+[\w$]+\s+from\s*|\bexport\s*(?:type\s+)?\*\s*from\s*|\bimport\s*\(\s*|\brequire\s*\(\s*)["'][^"'\n]*\/deadline-utils(?:\.js|\.ts)?["']/g,
	)) {
		hits.add(lineOf(rawWithStrings, match.index));
	}
	// A module that imports deadline-utils WITHOUT `bounded` can use the word as
	// a local name; the identifier rule applies only where `bounded` is imported.
	const importsBounded =
		/\bimport\s+(?:type\s+)?\{[^}]*(?<![\w$])bounded(?![\w$])[^}]*\}/.test(
			stripped,
		);
	const exportsBounded =
		/\bexport\s*\{[^}]*(?<![\w$])bounded(?![\w$])[^}]*\}/.test(stripped);
	if (!importsBounded && !exportsBounded)
		return [...hits].sort((a, b) => a - b);
	const callHeads = new Set(
		[...stripped.matchAll(BOUNDED_CALL_HEAD)].map((m) => m.index),
	);
	const plainImports = new Set();
	for (const clause of stripped.matchAll(
		/\bimport\s+(?:type\s+)?\{([^}]*)\}/g,
	)) {
		const base = clause.index + clause[0].indexOf("{") + 1;
		for (const spec of clause[1].matchAll(
			/(?<![\w$])bounded(?![\w$])(?!\s+as\b)/g,
		)) {
			plainImports.add(base + spec.index);
		}
	}
	for (const match of stripped.matchAll(/(?<![\w$])bounded(?![\w$])/g)) {
		if (callHeads.has(match.index) || plainImports.has(match.index)) continue;
		// `typeof bounded` is a type position: it can name the function's
		// signature but never call it.
		if (
			/\btypeof\s+$/.test(
				stripped.slice(Math.max(0, match.index - 12), match.index),
			)
		)
			continue;
		hits.add(lineOf(stripped, match.index));
	}
	return [...hits].sort((a, b) => a - b);
}
/**
 * Nearest non-blank RAW line in `direction` from `index`, or `""` at the edge
 * of the file.
 */
function neighbourLine(rawLines, index, direction) {
	for (
		let i = index + direction;
		i >= 0 && i < rawLines.length;
		i += direction
	) {
		const line = rawLines[i] ?? "";
		if (line.trim().length > 0) return line;
	}
	return "";
}
/**
 * `stableOccurrenceKey` over the RAW lines, plus a neighbourhood suffix. See
 * `tests/config/hook-await-bounds.test.ts`'s module doc for the collision
 * measurements that justify the suffix.
 */
export function awaitOccurrenceKey(rel, rawLines, index) {
	const base = stableOccurrenceKey(rel, rawLines, index);
	// NUL separator: `lineContentHash` strips whitespace, so a newline would
	// vanish and `a\nb` would hash the same as `ab`.
	const context = lineContentHash(
		[
			neighbourLine(rawLines, index, -1),
			neighbourLine(rawLines, index, 1),
		].join("\u0000"),
	);
	return `${base}~${context}`;
}
/** The four file groups a registered hook handler and its direct deps live in. */
export function hookPathFiles(repoRoot) {
	const files = [];
	// Mechanical, never a hand-kept list: a NEW clients/runtime-*.ts is in
	// scope the moment it lands, which is the whole point of a governance
	// registry (a hand-maintained mirror of a directory is the defect).
	for (const absolute of listSourceFiles(path.join(repoRoot, "clients"), {
		skipTests: true,
	})) {
		const rel = relativePosix(repoRoot, absolute);
		if (/^clients\/runtime-[^/]+\.ts$/.test(rel)) files.push(absolute);
	}
	for (const rel of ["index.ts", "mcp/server.ts", "clients/mcp/session.ts"]) {
		const absolute = path.join(repoRoot, rel);
		if (fs.existsSync(absolute)) files.push(absolute);
	}
	return files.sort();
}
/**
 * A relative module specifier in an `import` / `export ... from` /
 * `await import()` / `require()`. Only RELATIVE ones: a bare specifier is an
 * npm package or a builtin and has no file in this repo.
 */
const LOCAL_SPECIFIER =
	/(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*)["'](\.\.?\/[^"']*)["']/g;
/**
 * A whole `import type { … } from "…"` / `export type { … } from "…"`
 * DECLARATION — one where the `type` keyword sits immediately after `import`/
 * `export`, not a per-specifier `{ type Foo, bar }` inline modifier inside an
 * otherwise-real import (#2557 review friction). A hook handler that imports
 * only a TYPE from a helper never calls into it at runtime, so counting that
 * edge as "reached" is a false positive: the reviewer measured 9 modules /
 * 128 unbounded-await entries (`clients/lsp/client.ts` alone contributing 75)
 * that existed in the helper set ONLY through an edge like this, and that 22%
 * of recently merged PRs would have tripped the pin on one. `[^;]*?`
 * non-greedy up to the clause's own `from "…"` — it stops at the first match,
 * so it cannot swallow a later, unrelated `import` on the next line.
 */
const TYPE_ONLY_IMPORT_CLAUSE =
	/\b(?:import|export)\s+type\b[^;]*?\bfrom\s*["'](\.\.?\/[^"']*)["']/g;
/**
 * Resolve one relative specifier written the way this repo writes them —
 * `nodenext`, so `./x.js` names the SOURCE `./x.ts` — to an absolute `.ts`
 * path, or `undefined` when nothing exists there.
 *
 * Candidate generation is `clients/review-graph/import-resolvers.ts`'s
 * `jsTsCandidatePaths` (#2557 review F-C): this file used to hand-roll the
 * SAME `./x.js` → sibling `.ts`/`.tsx`/`index.ts` mapping that the review
 * graph's warm jsts builder and cold `module_report` path already share
 * (#694's single-source-of-truth rule for exactly this resolution). The
 * existence check and return shape (a raw `path.resolve()`-based, OS-native
 * path — not `resolveImportToFiles`'s realpath-canonicalized one, which
 * `hookHelperModules`'s `target.startsWith(repoRoot)` check below is not
 * written to survive) stay local, so this module's callers see no behaviour
 * change.
 */
function resolveLocalSpecifier(fromFile, specifier) {
	for (const candidate of jsTsCandidatePaths(fromFile, specifier)) {
		if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
			return candidate;
		}
	}
	return undefined;
}
/** Every repo-local `.ts` module `absolute` imports, resolved and deduplicated. */
export function localImportTargets(absolute) {
	// `strings: "keep"` — the thing being searched for IS a string literal, so
	// the default blanking policy (which every other scan in this file wants,
	// because an identifier inside a string is not a call) would erase every
	// specifier and return an empty set. It did, on the first cut here.
	// readWalkedFile: callers pass paths a directory walk produced (the
	// flake-shape ratchet's import graph walks every tests/**/*.test.ts), and a
	// path that vanished between the walk and the read imports nothing (#3082).
	const source = readWalkedFile(absolute);
	if (source === undefined) return [];
	const stripped = stripSource(source, {
		strings: "keep",
	});
	// Every `import type …` / `export type …` declaration's span — a type
	// edge is not a call, so a `from "…"` match landing inside one of these
	// spans is skipped below (#2557 review friction).
	const typeOnlySpans = [...stripped.matchAll(TYPE_ONLY_IMPORT_CLAUSE)].map(
		(match) => [match.index, match.index + match[0].length],
	);
	const targets = new Set();
	for (const match of stripped.matchAll(LOCAL_SPECIFIER)) {
		if (
			typeOnlySpans.some(
				([start, end]) => match.index >= start && match.index < end,
			)
		) {
			continue;
		}
		const resolved = resolveLocalSpecifier(absolute, match[1] ?? "");
		if (resolved !== undefined && !resolved.endsWith(".d.ts")) {
			targets.add(resolved);
		}
	}
	return [...targets].sort();
}
/**
 * The HELPER modules a registered hook handler reaches in ONE import hop.
 *
 * DERIVED, never spelled (#2557 review F4). Round 1 of this PR listed six
 * module names by hand — `clients/pipeline.ts`, `clients/bootstrap.ts`,
 * `clients/actionable-warnings.ts`, `clients/dispatch/dispatcher.ts`,
 * `clients/quiet-window.ts`, `clients/format-service.ts` — which is defect
 * shape 34 exactly: a guard that enumerates SPELLINGS is blind to everything
 * it did not think of. The reviewer's probe planted 18 unbounded awaits in
 * `clients/observed-mutation.ts` and 148 in `clients/lsp/index.ts` — two
 * modules this very PR labels hook-reached — and the sweep stayed green.
 *
 * One hop, not the transitive closure, and that is a deliberate limit rather
 * than an oversight: `index.ts` alone reaches most of `clients/` transitively,
 * so the closure is "the codebase" and would make this a whole-repo
 * unbounded-await ratchet — a different, much larger promise than #2523's, and
 * one whose numbers no reviewer could check. One hop is the set a hook handler
 * calls DIRECTLY, which is where the work a hook actually awaits lives. The
 * limit is stated in `SWEEP_HEURISTIC_LIMITS`.
 *
 * A whole `import type …` / `export type …` DECLARATION is excluded (#2557
 * review friction) — a type edge is not a call, so a hook handler that
 * imports only a TYPE from a helper never actually calls into it. Measured
 * before this exclusion: 9 modules / 128 unbounded-await entries
 * (`clients/lsp/client.ts` alone contributing 75) existed in this set ONLY
 * through an edge like this, and 22% of recently merged PRs would have
 * tripped the pin below on one. A MIXED clause (`import { type A, b } from
 * "…"`) is not excluded — the declaration itself does not start with `type`,
 * and `b` is a real value import, so the module genuinely is called into.
 */
export function hookHelperModules(repoRoot) {
	const handlers = hookPathFiles(repoRoot);
	const handlerSet = new Set(handlers);
	const helpers = new Set();
	// The turn end's blocker rules are the composer's own code in a second file:
	// what they import is still one hop from the handler.
	const importers = [
		...handlers,
		path.join(repoRoot, "clients/turn-end/blockers.ts"),
	];
	for (const handler of importers) {
		for (const target of localImportTargets(handler)) {
			if (handlerSet.has(target)) continue;
			if (!target.startsWith(repoRoot)) continue;
			helpers.add(target);
		}
	}
	return [...helpers].sort();
}
/** Every shipped source file the hand-rolled-race scan covers. */
export function shippedSourceFiles(repoRoot) {
	const files = ["clients", "mcp", "tools"].flatMap((dir) => {
		const absolute = path.join(repoRoot, dir);
		return fs.existsSync(absolute)
			? listSourceFiles(absolute, { skipTests: true })
			: [];
	});
	const indexTs = path.join(repoRoot, "index.ts");
	if (fs.existsSync(indexTs)) files.push(indexTs);
	return files.sort();
}
/**
 * Run one line detector over one file group and key every hit.
 *
 * `prefix` namespaces the two families inside the single exemption table, so
 * an `await` and a race on the same line can never be confused for one
 * another (and `auditRegistry`'s stale check stays exact for both).
 */
export function scanFiles(repoRoot, files, detect, prefix, skipRel) {
	const occurrences = [];
	let scanned = 0;
	for (const absolute of files) {
		const rel = relativePosix(repoRoot, absolute);
		if (skipRel?.(rel)) continue;
		scanned++;
		const raw = fs.readFileSync(absolute, "utf8");
		// Layout-preserving, so these line numbers and the hash inputs derived
		// from them line up with the raw source.
		const stripped = stripSource(raw);
		const rawLines = raw.split("\n");
		for (const line of detect(stripped)) {
			occurrences.push({
				key: `${prefix}${awaitOccurrenceKey(rel, rawLines, line - 1)}`,
				detail: `${rel}:${line}  ${(rawLines[line - 1] ?? "").trim().slice(0, 100)}`,
			});
		}
	}
	return { occurrences, scanned };
}
/**
 * Occurrence key (as {@link scanFiles} builds it with the `call:` prefix) ->
 * the call's form, over the same files and the same key derivation, so the
 * registry's `work` word can be checked against what the call actually passes
 * (#5550). Two calls that key alike keep the thunk form only when both are
 * thunks: the weaker reading wins, never the stronger.
 */
export function scanBoundedCallForms(repoRoot, files, skipRel) {
	const forms = new Map();
	for (const absolute of files) {
		const rel = relativePosix(repoRoot, absolute);
		if (skipRel?.(rel)) continue;
		const raw = fs.readFileSync(absolute, "utf8");
		const stripped = stripSource(raw);
		const rawLines = raw.split("\n");
		for (const call of findBoundedCalls(stripped)) {
			const key = `call:${awaitOccurrenceKey(rel, rawLines, call.line - 1)}`;
			forms.set(key, forms.get(key) === "promise" ? "promise" : call.form);
		}
	}
	return forms;
}
