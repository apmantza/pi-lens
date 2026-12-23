import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	CHANGELOG_AREAS,
	EMPTY_UNRELEASED,
	INTERNAL_HEADING,
	extractSection,
	findDuplicateEntries,
	lintSectionBody,
	parseSectionEntries,
	parseSections,
	readHighlights,
	renderDuplicateChecklist,
	userEntryShapeProblems,
} from "./lib/changelog.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";

export const CHANGELOG_SECTIONS = [
	"Added",
	"Changed",
	"Deprecated",
	"Removed",
	"Fixed",
	"Security",
];

// `user` entries land in their section and in the release notes; `internal`
// entries (CI, tests, formal/, contributor docs, orchestration, refactors with
// no observable change) land in the collapsed Internal block (#3852).
const AUDIENCES = ["user", "internal"];

const AUDIENCE_HINT =
	"user = anything a pi-lens user or an agent using pi-lens can observe (tools, diagnostics, messages, config, install, performance, a fixed bug they could hit); internal = CI, tests, formal/, contributor docs, orchestration, refactors with no observable change";

const AREA_HINT = `area is the part of pi-lens the change belongs to, one of ${CHANGELOG_AREAS.map((area) => area.id).join(", ")}`;

export function isEntryBullet(line) {
	return /^[-*]\s+\S/.test(line);
}

function fail(file, message) {
	throw new Error(`Invalid changelog entry ${file}: ${message}`);
}

export function parseEntry(text, file = "entry") {
	const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
	if (lines[0] !== "---") fail(file, "expected YAML front matter");
	const end = lines.indexOf("---", 1);
	if (end < 0) fail(file, "front matter is not closed");
	const marker = lines
		.slice(1, end)
		.find((line) => /^section:\s*\S+\s*$/.test(line));
	if (!marker) fail(file, "missing section marker");
	const section = marker.replace(/^section:\s*/, "");
	if (!CHANGELOG_SECTIONS.includes(section)) {
		fail(file, `section must be one of ${CHANGELOG_SECTIONS.join(", ")}`);
	}
	const audienceMarker = lines
		.slice(1, end)
		.find((line) => /^audience:\s*\S+\s*$/.test(line));
	if (!audienceMarker) {
		fail(
			file,
			`missing audience marker; add \`audience: user\` or \`audience: internal\` to the front matter next to \`section:\` (${AUDIENCE_HINT})`,
		);
	}
	const audience = audienceMarker.replace(/^audience:\s*/, "").trim();
	if (!AUDIENCES.includes(audience)) {
		fail(file, `audience must be one of ${AUDIENCES.join(", ")}`);
	}
	const areaMarker = lines
		.slice(1, end)
		.find((line) => /^area:\s*\S+\s*$/.test(line));
	const area = areaMarker?.replace(/^area:\s*/, "").trim();
	if (area !== undefined && !CHANGELOG_AREAS.some(({ id }) => id === area)) {
		fail(
			file,
			`area must be one of ${CHANGELOG_AREAS.map(({ id }) => id).join(", ")}`,
		);
	}
	if (audience === "user" && area === undefined) {
		fail(
			file,
			`missing area marker; add \`area: <id>\` to the front matter next to \`audience:\` (${AREA_HINT})`,
		);
	}
	const body = lines
		.slice(end + 1)
		.join("\n")
		.trim();
	const topLevelEntries = body.split(/\r?\n/).filter(isEntryBullet);
	if (topLevelEntries.length !== 1) {
		fail(
			file,
			`expected exactly one top-level entry, found ${topLevelEntries.length}; column-0 Markdown bullets inside fenced examples also count, so indent example content`,
		);
	}
	if ((body.match(/```/g) ?? []).length % 2 !== 0) {
		fail(file, "unclosed Markdown code fence");
	}
	const hasExplicitHeading = /^#{2,4}\s/m.test(body);
	const problems = lintSectionBody(body).filter(
		(problem) => hasExplicitHeading || problem.kind !== "orphan",
	);
	for (const problem of problems) {
		const hint =
			problem.kind === "orphan"
				? "move the entry below its first Markdown heading"
				: "keep the complete bold entry title on one physical line";
		fail(file, `${problem.kind} at body line ${problem.line}: ${hint}`);
	}
	return { section, audience, area, entry: body };
}

function readEntries(entriesDir) {
	if (!fs.existsSync(entriesDir)) return [];
	return fs
		.readdirSync(entriesDir, { withFileTypes: true })
		.filter(
			(entry) =>
				entry.isFile() &&
				entry.name.endsWith(".md") &&
				entry.name !== "README.md",
		)
		.sort((a, b) => a.name.localeCompare(b.name))
		.map(({ name }) => {
			const file = path.join(entriesDir, name);
			return { file, ...parseEntry(fs.readFileSync(file, "utf8"), name) };
		});
}

// The fail-closed shape of a user entry (#5351). Released sections are never
// re-parsed here: only the fragments still waiting for the next release.
export function validateChangelogEntries({
	rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
} = {}) {
	const entries = readEntries(path.join(rootDir, ".changelog"));
	for (const entry of entries) {
		if (entry.audience !== "user") continue;
		const problems = userEntryShapeProblems(entry.entry);
		if (problems.length > 0)
			fail(path.basename(entry.file), problems.join("; "));
	}
	validateHighlights(rootDir);
	return entries;
}

// Every file under `.changelog/highlights/` must be `<x.y.z>.md` in the shape
// readHighlights() accepts; any other name or a subdirectory is refused (#5351).
function validateHighlights(rootDir) {
	const dir = path.join(rootDir, ".changelog", "highlights");
	if (!fs.existsSync(dir)) return;
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const version = entry.name.match(/^(\d+\.\d+\.\d+)\.md$/)?.[1];
		if (!entry.isFile() || version === undefined)
			fail(
				`highlights/${entry.name}`,
				"expected a file named <x.y.z>.md in .changelog/highlights/",
			);
		readHighlights(rootDir, version);
	}
}

// Sections CHANGELOG.md can hold per release: the Keep a Changelog ones, then
// the Internal block for `audience: internal` fragments (#3852).
const RELEASE_SECTIONS = [...CHANGELOG_SECTIONS, INTERNAL_HEADING];

// The wrapper renderBody puts around Internal entries; bucketing strips it so a
// re-roll of an existing version re-wraps once instead of nesting.
const INTERNAL_WRAPPER_LINE =
	/^(<details>|<\/details>|<summary>.*<\/summary>)$/;

function bucketSectionBody(body) {
	const buckets = new Map(RELEASE_SECTIONS.map((section) => [section, []]));
	if (!body) return buckets;
	let section;
	let lines = [];
	const flush = () => {
		const content = lines.join("\n").trim();
		if (section && content) buckets.get(section).push(content);
		lines = [];
	};
	for (const line of body.split(/\r?\n/)) {
		const heading = line.match(/^###\s+(.+?)\s*$/);
		if (heading) {
			flush();
			section = RELEASE_SECTIONS.find((candidate) => candidate === heading[1]);
		} else if (
			section &&
			!(section === INTERNAL_HEADING && INTERNAL_WRAPPER_LINE.test(line.trim()))
		) {
			lines.push(line);
		}
	}
	flush();
	return buckets;
}

// Merge a section's chunks so each area appears under one `#### <area title>`
// heading, in the closed list's order, with entries that carry no area (legacy
// Unreleased content) above every heading (#5351). A chunk's area never leaks
// into the next chunk, so re-rolling a version whose section already has area
// headings folds a late entry into the existing heading.
function mergeAreaGroups(chunks) {
	const groups = new Map();
	for (const chunk of chunks) {
		let area = null;
		let lines = [];
		const flush = () => {
			const text = lines.join("\n").trim();
			if (text) groups.set(area, [...(groups.get(area) ?? []), text]);
			lines = [];
		};
		for (const line of chunk.split(/\r?\n/)) {
			const heading = line.match(/^#### (.+?)\s*$/);
			const known = CHANGELOG_AREAS.find(({ title }) => title === heading?.[1]);
			if (known) {
				flush();
				area = known.title;
			} else lines.push(line);
		}
		flush();
	}
	return [
		...(groups.get(null) ?? []),
		...CHANGELOG_AREAS.filter(({ title }) => groups.has(title)).map(
			({ title }) => `#### ${title}\n\n${groups.get(title).join("\n\n")}`,
		),
	];
}

function renderInternal(entries) {
	// Chunks, not entries: one chunk can hold several bullets after a bucketing.
	const count = entries.join("\n").split(/\r?\n/).filter(isEntryBullet).length;
	const summary = `${count} internal ${count === 1 ? "change" : "changes"}: tests, CI, tooling, and refactors`;
	return `### ${INTERNAL_HEADING}\n\n<details>\n<summary>${summary}</summary>\n\n${entries.join("\n\n")}\n\n</details>`;
}

function renderBody(bodies) {
	const combined = new Map(RELEASE_SECTIONS.map((section) => [section, []]));
	for (const body of bodies) {
		const buckets = bucketSectionBody(body);
		for (const section of RELEASE_SECTIONS)
			combined.get(section).push(...buckets.get(section));
	}
	return RELEASE_SECTIONS.map((section) => {
		const content = combined.get(section).filter(Boolean);
		if (!content.length) return "";
		return section === INTERNAL_HEADING
			? renderInternal(content)
			: `### ${section}\n\n${mergeAreaGroups(content).join("\n\n")}`;
	})
		.filter(Boolean)
		.join("\n\n");
}

const KNOWN_ISSUES_HEADING = "Known issues";

// Five recent releases keep skipped-update notes useful without shipping the
// full historical changelog to pi's uncapped Extension Updates renderer (#5198).
export const USER_RELEASE_LIMIT = 5;

// One count line per release for pi's Extension Updates view (#5264). Added counts
// as features, Fixed as fixes, and every other user-facing bucket (Changed,
// Removed, Security, Deprecated, any other heading) as other changes. Known
// issues are not changes, so they count nowhere. Internal entries are not
// user-facing: parseSectionEntries counts them apart and never buckets them. The
// counts come from parseSectionEntries, the parse summarizeSection renders from.
export function userCountLine(body) {
	const { buckets } = parseSectionEntries(body);
	let features = 0;
	let fixes = 0;
	let other = 0;
	for (const [heading, items] of buckets) {
		if (heading === "Added") features += items.length;
		else if (heading === "Fixed") fixes += items.length;
		else if (heading !== KNOWN_ISSUES_HEADING) other += items.length;
	}
	const counted = [
		[features, "feature", "features"],
		[fixes, "fix", "fixes"],
		[other, "other change", "other changes"],
	]
		.filter(([count]) => count > 0)
		.map(([count, one, many]) => `${count} ${count === 1 ? one : many}`);
	return counted.length ? `${counted.join(", ")}.` : "No user-facing changes.";
}

export function renderUserChangelog({
	rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
} = {}) {
	const source = fs.readFileSync(path.join(rootDir, "CHANGELOG.md"), "utf8");
	const sections = parseSections(source);
	const releases = sections
		.filter((section) => /^\d+\.\d+\.\d+$/.test(section.label))
		.slice(0, USER_RELEASE_LIMIT)
		.map(
			(section) =>
				`${section.heading}\n\n${userCountLine(section.body)}\n\nFull notes: https://github.com/apmantza/pi-lens/releases/tag/v${section.label}`,
		);
	return `# User changelog\n\n${releases.join("\n\n")}\n`;
}

export function writeUserChangelog(options = {}) {
	const rootDir =
		options.rootDir ??
		path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
	fs.writeFileSync(
		path.join(rootDir, "CHANGELOG-USER.md"),
		renderUserChangelog({ rootDir }),
	);
}

export function checkUserChangelog(options = {}) {
	const rootDir =
		options.rootDir ??
		path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
	if (
		fs.readFileSync(path.join(rootDir, "CHANGELOG-USER.md"), "utf8") !==
		renderUserChangelog({ rootDir })
	)
		throw new Error(
			"CHANGELOG-USER.md is stale; run node scripts/rollup-changelog.mjs --user",
		);
}

// The release PR body's duplicate checklist for one CHANGELOG.md section (#5351).
// It reads the file and edits nothing; the maintainer resolves each box by hand.
export function duplicateChecklist(
	version,
	{
		rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
	} = {},
) {
	const body = extractSection(
		fs.readFileSync(path.join(rootDir, "CHANGELOG.md"), "utf8"),
		version,
	);
	if (body === null)
		throw new Error(
			`CHANGELOG.md has no [${version}] section; usage: node scripts/rollup-changelog.mjs --duplicates <version>`,
		);
	return renderDuplicateChecklist(version, findDuplicateEntries(body));
}

export function rollupChangelog(
	version,
	{
		rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
		date = new Date().toISOString().slice(0, 10),
	} = {},
) {
	if (!/^\d+\.\d+\.\d+$/.test(version))
		throw new Error(`Invalid version "${version}"; expected X.Y.Z`);
	const changelogPath = path.join(rootDir, "CHANGELOG.md");
	// The release refuses what the PR-time check refuses: a fragment first added
	// in the release PR never met that check.
	const entries = validateChangelogEntries({ rootDir });
	const changelog = fs.readFileSync(changelogPath, "utf8");
	const unreleasedBody = extractSection(changelog, "Unreleased");
	if (unreleasedBody === null)
		throw new Error("CHANGELOG is missing the [Unreleased] heading");
	const existingBody = extractSection(changelog, version);
	if (
		entries.length === 0 &&
		existingBody !== null &&
		!/^\s*[-*]\s/m.test(unreleasedBody)
	) {
		writeUserChangelog({ rootDir });
		return { version, files: [], changelogPath };
	}

	// An internal entry leaves its Keep a Changelog section for the Internal block.
	const entryBody = renderBody(
		RELEASE_SECTIONS.map((section) => {
			const picked = entries.filter((entry) =>
				section === INTERNAL_HEADING
					? entry.audience === "internal"
					: entry.audience === "user" && entry.section === section,
			);
			if (!picked.length) return "";
			// A user entry carries its area heading; renderBody merges the groups.
			const content = picked.map(({ area, entry }) => {
				const title =
					section === INTERNAL_HEADING
						? undefined
						: CHANGELOG_AREAS.find(({ id }) => id === area)?.title;
				return title ? `#### ${title}\n\n${entry}` : entry;
			});
			return `### ${section}\n\n${content.join("\n\n")}`;
		}),
	);
	const releasedBody = renderBody([existingBody, unreleasedBody, entryBody]);
	if (!releasedBody)
		throw new Error("No Unreleased or per-entry changelog content to release.");

	const unreleasedHeading = /^## \[Unreleased\][^\n]*$/m;
	const unreleasedStart = changelog.search(unreleasedHeading);
	const afterUnreleased = changelog.slice(unreleasedStart).search(/\n## \[/);
	const unreleasedEnd =
		afterUnreleased < 0
			? changelog.length
			: unreleasedStart + afterUnreleased + 1;
	let remainder = changelog.slice(unreleasedEnd);
	if (existingBody !== null) {
		const versionHeading = new RegExp(
			`^## \\[${version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\][^\\n]*$`,
			"m",
		);
		const versionStart = remainder.search(versionHeading);
		if (versionStart >= 0) {
			const afterVersion = remainder.slice(versionStart).search(/\n## \[/);
			const versionEnd =
				afterVersion < 0 ? remainder.length : versionStart + afterVersion + 1;
			remainder =
				remainder.slice(0, versionStart) + remainder.slice(versionEnd);
		}
	}
	const prefix = changelog.slice(0, unreleasedStart);
	const next = `${prefix}${EMPTY_UNRELEASED}\n\n## [${version}] - ${date}\n\n${releasedBody}\n\n${remainder.replace(/^\s+/, "")}`;
	fs.writeFileSync(changelogPath, next.replace(/\s*$/, "\n"), "utf8");
	for (const entry of entries) fs.unlinkSync(entry.file);
	writeUserChangelog({ rootDir });
	return { version, files: entries.map(({ file }) => file), changelogPath };
}

if (isMainModule(import.meta.url)) {
	const version = process.argv[2];
	if (version === "--check") {
		try {
			const entries = validateChangelogEntries();
			checkUserChangelog();
			console.log(
				`Validated ${entries.length} changelog entr${entries.length === 1 ? "y" : "ies"}.`,
			);
		} catch (error) {
			console.error(error instanceof Error ? error.message : error);
			process.exitCode = 1;
		}
	} else if (version === "--user") {
		writeUserChangelog();
	} else if (version === "--duplicates") {
		try {
			console.log(duplicateChecklist(process.argv[3] ?? ""));
		} catch (error) {
			console.error(error instanceof Error ? error.message : error);
			process.exitCode = 1;
		}
	} else if (!version) {
		console.error(
			"Usage: node scripts/rollup-changelog.mjs <version>|--check|--user|--duplicates <version>",
		);
		process.exitCode = 1;
	} else {
		try {
			const result = rollupChangelog(version);
			console.log(
				`Rolled up ${result.files.length} changelog entr${result.files.length === 1 ? "y" : "ies"} for ${version}.`,
			);
		} catch (error) {
			console.error(error instanceof Error ? error.message : error);
			process.exitCode = 1;
		}
	}
}
