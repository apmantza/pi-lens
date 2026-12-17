// #6293: every workflow with a `schedule:` trigger has one failure follow-up,
// or a stated reason it needs none. Recurrence: tool-smoke's last scheduled
// runs and osv-scan's two of three went red with no one told, the weekly
// unit-windows run failed three times before anyone acted (#6293), and
// `.github/workflows/install-smoke-notify.yml` named only install-smoke and
// Grammar health, so nothing reds when a sixth or seventh scheduled workflow
// is added with no follow-up.
//
// A scheduled workflow is accounted for in exactly one way:
//   covered      its `name:` is in the notifier's `workflow_run.workflows`;
//   own-tracker  it files its own tracking issue (it holds `issues: write`),
//                and listing it too would file two issues for one red night;
//   housekeeping a repository-chore workflow whose red run is not a signal
//                a tracker would carry.
// Anything else, a workflow file this table has never seen, fails. The scan
// reads the PARSED workflow (`on:` as a string, a list or a map, a `.yml` or a
// `.yaml` file), never the YAML text, so a spelling nobody planned for still
// counts as scheduled or reds as unreadable.
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
	effectivePermissions,
	workflowDocument,
	workflowTriggers,
} from "../../scripts/dispatch-safety.mjs";
import { assertNonEmptyScan } from "../support/sweep-kit.js";

const ROOT = resolve(import.meta.dirname, "../..");
const WORKFLOWS = resolve(ROOT, ".github/workflows");
const NOTIFY_FILE = "install-smoke-notify.yml";

type Doc = {
	name?: unknown;
	on?: unknown;
	permissions?: unknown;
	jobs?: Record<string, { permissions?: unknown } | null | undefined>;
};

interface Scheduled {
	file: string;
	name: string;
	issuesWrite: boolean;
}

function parse(file: string): Doc {
	return workflowDocument(
		readFileSync(resolve(WORKFLOWS, file), "utf8"),
	) as Doc;
}

const workflowFiles = readdirSync(WORKFLOWS)
	.filter((f) => /\.ya?ml$/.test(f))
	.sort();

function scheduledWorkflows(
	entries: Array<{ file: string; doc: Doc }> = workflowFiles.map((file) => ({
		file,
		doc: parse(file),
	})),
): Scheduled[] {
	const out: Scheduled[] = [];
	for (const { file, doc } of entries) {
		if (!workflowTriggers(doc.on).includes("schedule")) continue;
		out.push({
			file,
			// An unnamed workflow answers to its path, which no `workflow_run`
			// list can name by `name:`: refused below, never guessed.
			name: typeof doc.name === "string" ? doc.name : "",
			issuesWrite: Object.values(doc.jobs ?? {}).some(
				(job) =>
					effectivePermissions(doc.permissions, job?.permissions).issues ===
					"write",
			),
		});
	}
	return out;
}

/** The notifier's `workflow_run.workflows`, read from the parsed file. */
function notifierWorkflows(): string[] {
	const on = parse(NOTIFY_FILE).on as
		| { workflow_run?: { workflows?: unknown } }
		| undefined;
	const list = on?.workflow_run?.workflows;
	expect(Array.isArray(list), "workflow_run.workflows is a list").toBe(true);
	return list as string[];
}

type Exemption =
	| { kind: "own-tracker"; reason: string }
	| { kind: "housekeeping"; reason: string };

// File name -> why it has no follow-up through the notifier. An entry is a
// claim `own-tracker` entries are checked against (the file holds
// `issues: write`); a `housekeeping` entry carries its reason in prose.
const EXEMPT: Record<string, Exemption> = {
	"compat-smoke.yml": {
		kind: "own-tracker",
		reason: "compat-smoke-alert files and closes the one drift-alert issue",
	},
	"shuffle-census-nightly.yml": {
		kind: "own-tracker",
		reason: "publish-issue files and closes the census tracking issue",
	},
	"strict-install.yml": {
		kind: "own-tracker",
		reason:
			"host-latest-notify files the install-drift issue; host-latest-smoke is the only job a scheduled run starts",
	},
	"tla-nightly.yml": {
		kind: "own-tracker",
		reason: "the report job files, refreshes and closes the nightly issue",
	},
	"tool-smoke-windows.yml": {
		kind: "own-tracker",
		reason: "the notify job files and closes the Windows drift issue",
	},
	"tool-smoke.yml": {
		kind: "own-tracker",
		reason:
			"tool-smoke-notify and test-history-notify file the red-night and drift issues (#6136 is the open one)",
	},
	"unit-windows-nightly.yml": {
		kind: "own-tracker",
		reason: "windows-nightly-notify files and closes the weekly issue",
	},
	"cache-prune.yml": {
		kind: "housekeeping",
		reason:
			"deletes stale Actions caches; a red run costs cache space, not a verdict",
	},
	"stale-open-issues.yml": {
		kind: "housekeeping",
		reason:
			"posts the weekly stale-issue comment itself; red means it did not post",
	},
	"stale.yml": {
		kind: "housekeeping",
		reason: "labels and closes stale issues; red means a chore did not run",
	},
	"untriaged-issues.yml": {
		kind: "housekeeping",
		reason:
			"its red IS the finding (an open issue without a type or priority label), so a tracker would restate it",
	},
};

describe("scheduled workflows have a failure follow-up (#6293)", () => {
	const scheduled = scheduledWorkflows();
	const listed = notifierWorkflows();

	// Recurrence: a scan that finds no workflows reads as every one accounted for.
	it("finds the scheduled workflows it is meant to judge", () => {
		assertNonEmptyScan("scheduled workflows", scheduled.length, 18);
		assertNonEmptyScan("workflow files", workflowFiles.length, 20);
	});

	// Recurrence (#6293): a new scheduled workflow went red unreported because
	// nothing required it to be listed. Fail closed: a file with no notifier
	// entry and no exemption is the failure, whatever it is called.
	it("every scheduled workflow is covered by the notifier or exempt, and none is unnamed", () => {
		const unaccounted = scheduled
			.filter(
				(w) =>
					w.name === "" ||
					!(listed.includes(w.name) || Object.hasOwn(EXEMPT, w.file)),
			)
			.map((w) => w.file);
		expect(unaccounted).toEqual([]);
	});

	// Recurrence: filing twice for one red night. A workflow that files its own
	// tracker and is also named in the notifier opens two issues.
	it("no workflow is both covered and exempt", () => {
		const both = scheduled
			.filter((w) => listed.includes(w.name) && Object.hasOwn(EXEMPT, w.file))
			.map((w) => w.file);
		expect(both).toEqual([]);
	});

	// Recurrence: a rename or deletion leaving a name in the notifier's list that
	// no scheduled workflow answers to, so the entry silently watches nothing.
	it("every name the notifier lists is a scheduled workflow, once", () => {
		const names = scheduled.map((w) => w.name);
		expect(listed.filter((n) => !names.includes(n))).toEqual([]);
		expect(new Set(listed).size).toBe(listed.length);
	});

	// Recurrence: the tracker title carries the workflow's `name:`, and
	// `workflow_run.workflows` matches by name. Two workflow files with one name
	// share one tracker, so one's green run closes the other's open issue.
	it("no two workflow files share a name", () => {
		const names = workflowFiles.map((file) => parse(file).name);
		const dupes = names.filter(
			(name, at) => typeof name === "string" && names.indexOf(name) !== at,
		);
		expect(dupes).toEqual([]);
	});

	// Recurrence: an exemption outliving its workflow (removed, or no longer
	// scheduled) keeps excusing a name a future workflow could reuse.
	it("every exemption names a workflow that is still scheduled", () => {
		const files = scheduled.map((w) => w.file);
		expect(Object.keys(EXEMPT).filter((f) => !files.includes(f))).toEqual([]);
	});

	// Recurrence: "files its own tracker" asserted for a workflow that does not,
	// the way tool-smoke was filed as having none. The claim is checked against
	// the parsed permissions: a writer holds `issues: write`.
	it("every own-tracker exemption names a workflow that holds issues: write", () => {
		const liars = scheduled
			.filter((w) => EXEMPT[w.file]?.kind === "own-tracker" && !w.issuesWrite)
			.map((w) => w.file);
		expect(liars).toEqual([]);
	});

	// Recurrence (#6295 review F1/B1): checking workflow-level permissions
	// alongside job permissions without inheritance passes a workflow whose
	// top-level `issues: write` every job overrides (or that has no jobs), and
	// fails `permissions: write-all`.
	it.each([
		[
			"workflow-level issues: write overridden by every job",
			[
				"name: Overridden",
				"on: schedule",
				"permissions:",
				"  issues: write",
				"jobs:",
				"  a:",
				"    permissions:",
				"      contents: read",
				"    runs-on: ubuntu-latest",
			].join("\n"),
			false,
		],
		[
			"workflow-level issues: write with no jobs",
			[
				"name: Empty",
				"on: schedule",
				"permissions:",
				"  issues: write",
				"jobs: {}",
			].join("\n"),
			false,
		],
		[
			"workflow-level permissions: write-all inherited by a job",
			[
				"name: WriteAll",
				"on: schedule",
				"permissions: write-all",
				"jobs:",
				"  a:",
				"    runs-on: ubuntu-latest",
			].join("\n"),
			true,
		],
	])(
		"judges issues: write by per-job effective permissions: %s",
		(_label, yaml, expected) => {
			const [entry] = scheduledWorkflows([
				{ file: "fixture.yml", doc: workflowDocument(yaml) as Doc },
			]);
			expect(entry?.issuesWrite).toBe(expected);
		},
	);
});
