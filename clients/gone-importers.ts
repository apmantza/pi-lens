/**
 * #6541: what a delete costs the files that imported it. No byte of an
 * importer moves when its dependency is deleted, so the freshness checks that
 * read an importer's bytes and the mtimes of what it imports see nothing, and
 * its old answer stayed: a clean row read as clean, a finding as current.
 *
 * The two stores pay differently for a mistake, so they ask for different
 * evidence:
 *
 * - a widget row is no longer final when the file may depend on what is gone
 *   (`judgeDependencyScope`: a shared name is enough). Its next check
 *   replaces it.
 * - a blocker is marked only when an import of its file resolves to the deleted
 *   path itself (`importWouldResolveTo`). The commit gate releases on that
 *   mark, and a guess may not release a finding.
 *
 * Only language-server findings are demoted: a secret an ast-grep rule found
 * does not stop being one because an import went away (#1631 F4).
 */
import * as nodeFs from "node:fs";
import * as path from "node:path";
import type { BlockerLedger, InlineBlockerRecord } from "./blocker-ledger.js";
import { hashContentBytes } from "./content-stamp.js";
import {
	extractForwardImports,
	type ForwardImports,
} from "./blocker-freshness.js";
import { recordDegradationOnce } from "./degradation-ledger.js";
import { freshnessFromMtime } from "./freshness.js";
import { detectFileKind } from "./file-kinds.js";
import { reexportsFrom } from "./lsp/created-import-targets.js";
import { judgeDependencyScope } from "./lsp/dependency-scope.js";
import {
	globalScopeRoleByName,
	implicitScopeOf,
	inOneGoPackage,
	isGoSourceFile,
	isGoTestFile,
} from "./lsp/implicit-scope.js";
import { isWithinForm, normalizeMapKey, relativeInside } from "./path-utils.js";
import {
	fileAnswerNames,
	importSourceNameParts,
	importWouldResolveTo,
} from "./review-graph/import-resolvers.js";
import { resolveTreeSitterLanguage } from "./tree-sitter-shared.js";
import {
	listWidgetCheckedFiles,
	markWidgetFileDependencyGone,
	widgetAnswerOf,
} from "./widget-state.js";

/** One path a delete named, and the files pi-lens knew at or under it. */
export interface GonePath {
	/** The file or folder, absolute. */
	filePath: string;
	/** The path itself for a file; for a folder, what pi-lens knew under it. */
	files: readonly string[];
}

/**
 * Where the bytes a finding is about may be now: each arrived file, or file at
 * the same place under an arrived folder, that holds them. The recorded hash
 * decides, so `cp` then `rm` is found as `mv` is. Two moved files with the same
 * bytes cannot be told apart, so each destination is named. A file of another
 * language takes no finding, nor does one whose present bytes a check has found
 * clean (#6746). `undefined`: another change took this file away, and equal
 * bytes are no move of it.
 */
export function movedToAmong(
	arrived: readonly string[],
	gone: readonly string[],
): (blocked: InlineBlockerRecord) => string[] | undefined {
	return ({ filePath, recordedHash, recordedSize }) => {
		const key = normalizeMapKey(filePath);
		const inside = gone
			.map((dir) => relativeInside(normalizeMapKey(dir), key))
			.find((relative) => relative !== undefined);
		if (inside === undefined) return undefined;
		if (recordedHash === undefined) return [];
		const kind = detectFileKind(filePath);
		const places = new Set<string>();
		for (const place of arrived)
			for (const candidate of [place, path.join(place, inside)])
				try {
					const stat = nodeFs.statSync(candidate);
					if (
						stat.isFile() &&
						detectFileKind(candidate) === kind &&
						answerForPresentBytes(candidate, stat)?.clean !== true &&
						(recordedSize === undefined || stat.size === recordedSize) &&
						hashContentBytes(nodeFs.readFileSync(candidate)) === recordedHash
					)
						places.add(candidate);
				} catch {
					// none: not this one, it is gone again or not readable.
				}
		return [...places];
	};
}

/** The widget's answer for `file`, unless the file changed after it. */
function answerForPresentBytes(
	file: string,
	{ ctimeMs }: nodeFs.Stats,
): { clean: boolean } | undefined {
	const answer = widgetAnswerOf(file);
	// ctime: a rename keeps the mtime and moves this one.
	return answer &&
		freshnessFromMtime({ mtimeMs: ctimeMs, referenceMs: answer.atMs })
			.verdict === "fresh"
		? answer
		: undefined;
}

/**
 * #6746: the files of `created` that may be a blocked file moved and edited:
 * its language, on disk since the verdict, and not checked since. An older
 * scratch file is none, so a plain deletion holds no commit (#5950 B1).
 */
export function uncheckedAmong(
	created: readonly string[],
): (blocked: InlineBlockerRecord) => string[] {
	return ({ filePath, recordedAtMs = 0 }) => {
		const kind = detectFileKind(filePath);
		return created.filter((file) => {
			if (detectFileKind(file) !== kind) return false;
			const stat = nodeFs.statSync(file, { throwIfNoEntry: false });
			return (
				// Git lists a nested checkout as one path, whatever its name.
				stat?.isFile() === true &&
				stat.ctimeMs >= recordedAtMs &&
				answerForPresentBytes(file, stat) === undefined
			);
		});
	};
}

/** Files one importer's walk through re-exporting modules may read. */
const MAX_REEXPORT_WALK = 32;
/**
 * Wall time the importers of one delete may take, inside the `tool_result`
 * bound. An importer past it reads `unknown`: its clean row still falls.
 */
export const GONE_IMPORTERS_BUDGET_MS = 300;

/** A module whose folder's name, not its own, is what an import spells. */
const FOLDER_ENTRY_STEMS = new Set(["index", "__init__", "mod", "lib"]);

/** The names an import source could spell a gone file by. */
function namesOfGoneFile(file: string): string[] {
	const [stem = "", folder] = fileAnswerNames(file);
	const byFolder = FOLDER_ENTRY_STEMS.has(stem) || /\.(?:go|java)$/i.test(file);
	return byFolder && folder ? [stem, folder] : [stem];
}

interface GoneSet {
	label: string;
	/** Normalized gone paths, to skip a candidate that is gone itself. */
	keys: readonly string[];
	names: readonly string[];
	files: readonly string[];
	kinds: ReadonlySet<string | undefined>;
	feedsGlobalScope: boolean;
}

function goneSetOf(gone: readonly GonePath[]): GoneSet {
	const files = new Set<string>();
	const names = new Set<string>();
	for (const { filePath, files: known } of gone) {
		names.add(path.basename(filePath).split(".")[0] ?? "");
		for (const file of known) {
			files.add(file);
			for (const name of namesOfGoneFile(file)) names.add(name);
		}
	}
	names.delete("");
	const keys = gone.map(({ filePath }) => normalizeMapKey(filePath));
	return {
		label: keys[0] ?? "",
		keys,
		names: [...names],
		files: [...files],
		kinds: new Set([...files].map((file) => detectFileKind(file))),
		feedsGlobalScope: [...files].some(
			(file) => globalScopeRoleByName(file) === "feeds",
		),
	};
}

/** The Go files of the set a Go file at `key` compiles with or imports. */
function goPeerGone(key: string, gone: GoneSet): boolean {
	return (
		isGoSourceFile(key) &&
		gone.files.some(
			(file) =>
				(!isGoTestFile(file) || isGoTestFile(key)) &&
				inOneGoPackage(key, normalizeMapKey(file)),
		)
	);
}

type ImportsOf = (file: string) => Promise<ForwardImports>;

/** What a delete costs one importer: the deleted path it imports, or a doubt. */
type ImporterVerdict = { imports: string } | "unknown" | "out";

/** The deleted file an unresolved import of `file` names. */
function goneImportOf(
	root: string,
	file: string,
	unresolved: readonly string[],
	gone: GoneSet,
): string | undefined {
	const language = resolveTreeSitterLanguage(file);
	if (language === undefined) return undefined;
	for (const source of unresolved) {
		const path = importWouldResolveTo(root, file, language, source, gone.files);
		if (path !== undefined) return path;
	}
	return undefined;
}

/**
 * Judge one importer, through the modules it imports that re-export: an
 * `index.ts` left behind by a deleted module breaks the files that import the
 * index too. `past` is the reconcile's deadline.
 */
async function judgeImporter(
	root: string,
	importer: string,
	gone: GoneSet,
	importsOf: ImportsOf,
	past: () => boolean,
	reexports: Map<string, boolean>,
): Promise<ImporterVerdict> {
	const queue = [importer];
	const seen = new Set(queue.map(normalizeMapKey));
	// A doubt about a file of another language is none: a deleted `.md` is no
	// dependency of a Swift file. A folder pi-lens knew nothing under may hold
	// any language.
	const doubt =
		gone.files.length > 0 && !gone.kinds.has(detectFileKind(importer))
			? "out"
			: "unknown";
	let answer: "unknown" | "out" = "out";
	for (let at = 0; at < queue.length; at += 1) {
		// Its imports are not read, so not even their language is known.
		if (at >= MAX_REEXPORT_WALK || past()) return "unknown";
		const file = queue[at]!;
		const key = normalizeMapKey(file);
		const imports = await importsOf(file);
		const imported = goneImportOf(root, file, imports.unresolved, gone);
		// Through a re-exporting module the import still resolves, to that module.
		if (imported !== undefined)
			return file === importer ? { imports: imported } : "unknown";
		const verdict = judgeDependencyScope(
			{
				self: key,
				// A gone path resolves to nothing, so only a Go package can still
				// be imported by a file beside the gone one.
				importsPath: () =>
					imports.targets.some((target) =>
						goPeerGone(normalizeMapKey(target), gone),
					),
				unresolvedNames: new Set(
					imports.unresolved.flatMap(importSourceNameParts),
				),
				implicit: implicitScopeOf(key) && (() => implicitlyGone(key, gone)),
				complete: imports.complete,
			},
			gone.label,
			() => gone.names,
		);
		if (verdict === "in") return "unknown";
		if (verdict === "unknown") answer = doubt;
		for (const target of imports.targets) {
			const targetKey = normalizeMapKey(target);
			if (seen.has(targetKey)) continue;
			if (
				!reexportsFrom(target, reexports) &&
				path.basename(target) !== "__init__.py"
			)
				continue;
			seen.add(targetKey);
			queue.push(target);
		}
	}
	return answer;
}

/** The gone files `key` depended on with no import naming them. */
function implicitlyGone(key: string, gone: GoneSet): boolean {
	return isGoSourceFile(key) ? goPeerGone(key, gone) : gone.feedsGlobalScope;
}

export interface GoneImportersResult {
	/** Importers whose finding or clean row now needs a new check. */
	marked: number;
	/** Judged files, for the row the caller logs. */
	judged: number;
}

/**
 * Mark every importer of `gone` under `root`. O(checked files), bounded by
 * {@link GONE_IMPORTERS_BUDGET_MS}; the imports of an unchanged file are
 * parsed once per session.
 */
export async function markImportersOfGone(
	root: string,
	gone: readonly GonePath[],
	blockers: BlockerLedger | undefined,
): Promise<GoneImportersResult> {
	const set = goneSetOf(gone);
	const rootKey = normalizeMapKey(root);
	const deadline = performance.now() + GONE_IMPORTERS_BUDGET_MS;
	const past = (): boolean => performance.now() > deadline;
	const imports = new Map<string, Promise<ForwardImports>>();
	const importsOf: ImportsOf = (file) => {
		let found = imports.get(file);
		if (!found) {
			found = extractForwardImports(root, file);
			imports.set(file, found);
		}
		return found;
	};
	const reexports = new Map<string, boolean>();
	const candidate = (file: string): boolean => {
		const key = normalizeMapKey(file);
		return (
			isWithinForm(key, rootKey) &&
			!set.keys.some((goneKey) => isWithinForm(key, goneKey))
		);
	};
	const byLsp = (blockers?.peekInlineBlockers() ?? []).filter(
		(blocked) =>
			blocked.sources !== undefined &&
			blocked.sources.length > 0 &&
			blocked.sources.every((source) => source === "lsp") &&
			candidate(blocked.filePath),
	);
	// Blockers first: under the budget they are what a wrong answer costs most.
	const lspBlocked = new Set(
		byLsp.map(({ filePath }) => normalizeMapKey(filePath)),
	);
	const files = new Map<string, string>();
	for (const filePath of [
		...byLsp.map((blocked) => blocked.filePath),
		...listWidgetCheckedFiles().filter(candidate),
	])
		files.set(normalizeMapKey(filePath), filePath);
	let marked = 0;
	for (const [key, filePath] of files) {
		const verdict = await judgeImporter(
			root,
			filePath,
			set,
			importsOf,
			past,
			reexports,
		);
		if (verdict === "out") continue;
		const imported = verdict === "unknown" ? undefined : verdict.imports;
		const blocker =
			imported !== undefined &&
			lspBlocked.has(key) &&
			blockers?.markImportGone(filePath, imported);
		const row = markWidgetFileDependencyGone(filePath, imported !== undefined);
		if (blocker || row) marked += 1;
	}
	if (past())
		recordDegradationOnce({
			kind: "gone-importers-incomplete",
			subject: rootKey,
			reason: `the importers of a deleted path were not all read within ${GONE_IMPORTERS_BUDGET_MS} ms; each one not read shows as not checked, and a blocker in one stays`,
		});
	return { marked, judged: files.size };
}
