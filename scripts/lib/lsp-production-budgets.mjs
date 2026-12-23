// #6163: pure row classification for the `--lsp-budgets` smoke layer.
//
// The nightly used to prove each LSP server answered under a generous budget
// (`serverCountReady > 0`). These classifiers judge the same servers at the
// budgets users run with — read by the runner from the built wait policy and
// dispatch ceilings, never copied here — so a warm clean edit that waits out
// its whole budget (#6161), a finding path that loses a seeded finding
// (#6162), and an auxiliary publish that arrives late or never each report
// as a named row instead of passing silently.

// A touch that resolves at or near its budget waited for a publish that never
// came: the wall time equals the budget within a small slack for timer jitter.
export const BUDGET_BURN_SLACK_MS = 50;

export function isValidTiming(elapsedMs, budgetMs) {
	return (
		typeof elapsedMs === "number" &&
		Number.isFinite(elapsedMs) &&
		elapsedMs >= 0 &&
		typeof budgetMs === "number" &&
		Number.isFinite(budgetMs) &&
		budgetMs > 0
	);
}

export function isBudgetBurn(elapsedMs, budgetMs) {
	if (!isValidTiming(elapsedMs, budgetMs)) return false;
	return elapsedMs >= budgetMs - BUDGET_BURN_SLACK_MS;
}

/**
 * The production diagnostics wait for one server: its strategy
 * `aggregateWaitMs` capped by the dispatch runner's ceiling. `touchFile`
 * applies the same min (the strategy caps the caller's ceiling), so the row
 * budget is the wait a user edit actually pays.
 */
export function productionBudgetMs(strategyWaitMs, dispatchCeilingMs) {
	const strategy = Number(strategyWaitMs);
	const ceiling = Number(dispatchCeilingMs);
	if (!Number.isFinite(strategy) || strategy <= 0) return ceiling;
	if (!Number.isFinite(ceiling) || ceiling <= 0) return strategy;
	return Math.min(strategy, ceiling);
}

/** #6475: the warm-clean reds whose row must say what was left. */
export const VERDICTS_NAMING_LEFTOVER = new Set([
	"unexpected-findings",
	"landing-unconfirmed",
	"unconfirmed",
	"budget-burn",
]);
export const LEFTOVER_DIAGNOSTIC_CAP = 10;
export const LEFTOVER_PULL_FAILURE_CAP = 3;
export const LEFTOVER_TEXT_CAP = 160;

/**
 * #6475: what a red clean row was left with, on one line (the drift parser
 * reads rows line by line, so every server-supplied field goes through
 * `clean`). `touched` is the judged `touchFile` result, `diags` what it was
 * read as, `judged` the [server, document version] pairs sent for it,
 * `versionOf` the published version of a diagnostic when one was seen,
 * `pullFailures` the failed pulls of the judged window.
 */
export function describeLeftover({
	touched,
	diags,
	judged = [],
	versionOf = () => undefined,
	pullFailures = [],
}) {
	// Control and line or paragraph separator characters would split the row.
	const clean = (value) => {
		const text = String(value ?? "").replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ");
		return text.length > LEFTOVER_TEXT_CAP
			? `${text.slice(0, LEFTOVER_TEXT_CAP)}...`
			: text;
	};
	const quote = (value) => JSON.stringify(clean(value));
	const answer = touched
		? [
				`confirmation=${clean(touched.confirmation ?? "none")}`,
				...[
					"inconclusiveReason",
					"inconclusiveDetail",
					"inconclusiveServerIds",
					"unconfirmedServerIds",
					"diagnosticsUnsupportedServerIds",
				]
					.filter((key) => touched[key] !== undefined)
					.map((key) => `${key}=${clean([touched[key]].flat().join("+"))}`),
			].join(", ")
		: "touchFile returned nothing";
	const pulls = pullFailures
		.slice(0, LEFTOVER_PULL_FAILURE_CAP)
		.map(
			(p) =>
				`${clean(p.server)} ${clean(p.method)} code=${clean(p.code ?? "none")} ${quote(p.message)}`,
		);
	if (pullFailures.length > pulls.length)
		pulls.push(`+${pullFailures.length - pulls.length} more dropped`);
	let leftover = "no server answered";
	if (diags) {
		const shown = diags.slice(0, LEFTOVER_DIAGNOSTIC_CAP).map((d, i) => {
			const version = versionOf(d);
			return [
				`[${i + 1}] source=${clean(d.source ?? "none")}`,
				...(d.serverId ? [`server=${clean(d.serverId)}`] : []),
				`code=${clean(d.code ?? "none")}`,
				`line=${d.range ? Number(d.range.start.line) + 1 : "unknown"}`,
				...(typeof version === "number" ? [`published=v${version}`] : []),
				quote(d.message),
			].join(" ");
		});
		if (diags.length > shown.length)
			shown.push(`+${diags.length - shown.length} more dropped`);
		leftover = `leftover (${diags.length}): ${shown.join("; ") || "none"}`;
	}
	return [
		`answer: ${answer}`,
		`judged version: ${judged.map(([server, v]) => `${clean(server)}=v${Number(v)}`).join(", ") || "none sent"}`,
		...(pulls.length ? [`pull failed: ${pulls.join("; ")}`] : []),
		leftover,
	].join(" | ");
}

function row(state, verdict, detail) {
	return { state, verdict, detail };
}

/**
 * #6475: the auxiliaries a touch result says did not answer. They are named on
 * the row; they do not make the primary's answer unconfirmed.
 */
export function unconfirmedHelpers(touched, auxiliaryIds) {
	const ids = touched?.unconfirmedServerIds;
	return Array.isArray(ids) ? ids.filter((id) => auxiliaryIds?.has(id)) : [];
}

/**
 * #6475: did the primary answer this touch, by the result's own fields.
 * `partial` counts only when every server it names is an auxiliary; a missing
 * field reads as not confirmed.
 */
export function primaryConfirmed(touched, auxiliaryIds) {
	if (touched?.confirmation === "confirmed") return true;
	const ids = touched?.unconfirmedServerIds;
	return (
		touched?.confirmation === "partial" &&
		touched.primaryAnswered === true &&
		Array.isArray(ids) &&
		ids.length > 0 &&
		ids.every((id) => auxiliaryIds?.has(id))
	);
}

/** (a) Warm clean edit at production budget. */
export function classifyWarmClean({
	elapsedMs,
	budgetMs,
	confirmed,
	diagCount,
}) {
	if (!isValidTiming(elapsedMs, budgetMs)) {
		return row(
			"fail",
			"invalid-timing",
			`warm clean edit received invalid timing (elapsed=${elapsedMs}ms, budget=${budgetMs}ms) (invalid-timing)`,
		);
	}
	if (
		typeof diagCount !== "number" ||
		!Number.isFinite(diagCount) ||
		diagCount < 0
	) {
		return row(
			"fail",
			"invalid-timing",
			`warm clean edit received invalid diagCount (${diagCount}) (invalid-timing)`,
		);
	}
	if (!confirmed) {
		return row(
			"fail",
			"unconfirmed",
			`warm clean edit unconfirmed after ${elapsedMs}ms (budget ${budgetMs}ms)`,
		);
	}
	if (diagCount > 0) {
		return row(
			"fail",
			"unexpected-findings",
			`warm clean edit returned ${diagCount} diagnostic(s) in ${elapsedMs}ms (budget ${budgetMs}ms)`,
		);
	}
	if (isBudgetBurn(elapsedMs, budgetMs)) {
		return row(
			"fail",
			"budget-burn",
			`warm clean edit waited out its budget: ${elapsedMs}ms of ${budgetMs}ms budget (budget-burn)`,
		);
	}
	return row(
		"pass",
		"clean-in-budget",
		`warm clean edit confirmed in ${elapsedMs}ms of ${budgetMs}ms budget`,
	);
}

/**
 * Harness ceiling rows (run 49394921505): the clean landing never read
 * confirmed clean within its ceiling, or the per-server total ceiling was
 * already spent before this cell ran. A landing that never lands is a
 * harness/setup outcome (run 49412838944 triage): the judged clean edit
 * would judge input the harness never established, so it records
 * `setup-failed`, not a product failure counted against the server. A
 * #6175 baseline entry still admits it as known-defect.
 */
export function classifyLandingUnconfirmed({
	elapsedMs,
	ceilingMs,
	attempts,
	diags,
}) {
	return {
		...row(
			"setup-failed",
			"landing-unconfirmed",
			`clean text never landed confirmed clean after ${attempts} touch(es) over ${elapsedMs}ms (landing ceiling ${ceilingMs}ms) (landing-unconfirmed)`,
		),
		landingDiags: diags?.length,
	};
}

export function classifyServerCeiling({ cell, elapsedMs, ceilingMs }) {
	return row(
		"fail",
		"server-ceiling",
		`${cell}: per-server ceiling already spent (${elapsedMs}ms of ${ceilingMs}ms) before this cell ran (server-ceiling)`,
	);
}

/** (b) One finding path (edit / sweep) carrying a seeded known finding. */
export function classifySeededPath({
	pathCell,
	found,
	elapsedMs,
	budgetMs,
	from,
}) {
	if (found) {
		return row(
			"pass",
			"found",
			`${pathCell} path returned the seeded finding in ${elapsedMs}ms${from ? ` from ${from}` : ""} (budget ${budgetMs}ms)`,
		);
	}
	return row(
		"fail",
		"lost-path",
		`${pathCell} path lost the seeded finding after ${elapsedMs}ms (budget ${budgetMs}ms) (lost-path)`,
	);
}

/** (b) Turn end: delivered inline, collected late from pending coverage, or lost. */
export function classifyTurnEndCell({ inlineFound, pendingCollected }) {
	if (inlineFound) {
		return row(
			"pass",
			"inline",
			"turn-end: seeded finding already delivered inline on the edit path",
		);
	}
	if (pendingCollected) {
		return row(
			"pass",
			"collected-late",
			"turn-end: seeded finding collected from pending coverage",
		);
	}
	return row(
		"fail",
		"lost-path",
		"turn-end: seeded finding neither delivered inline nor pending for collection (lost-path)",
	);
}

/** A message as the sweep renders it: one line, single spaces. */
const oneLine = (text) =>
	String(text ?? "")
		.replace(/\s+/g, " ")
		.trim();

/**
 * Does `diags` carry the fixture's seeded finding (#6475)? A fixture names it
 * once, `finding: { server, line, message | code }`, and every layer reads that:
 * the named server, the 1-based line, and the message text or the code. A
 * fixture that names none never passes. `lineShift` is the number of lines the
 * harness put above the seeded text.
 */
export function seededDiagnosticFound(diags, fx = {}, { lineShift = 0 } = {}) {
	const finding = fx.finding;
	if (!finding) return false;
	const line = finding.line + lineShift;
	return (diags ?? []).some((d) => {
		if (d?.serverId !== finding.server) return false;
		if ((d.range?.start?.line ?? d.line) + 1 !== line) return false;
		if (finding.code !== undefined)
			return String(d.code ?? d.rule ?? "") === finding.code;
		return (
			Boolean(finding.message) &&
			oneLine(d.message).includes(oneLine(finding.message))
		);
	});
}

/**
 * The same question of a `lens_diagnostics mode=full` text, which shows each
 * finding as `L<line>: <message>` and names no server.
 */
export function sweepTextHasFinding(text, fx = {}, { lineShift = 0 } = {}) {
	const finding = fx.finding;
	if (!finding) return false;
	const at = `L${finding.line + lineShift}: `;
	const wanted = oneLine(finding.message ?? finding.code);
	return (
		wanted !== "" &&
		String(text ?? "")
			.split("\n")
			.some((row) => row.includes(at) && row.includes(wanted))
	);
}

/** The findings of an answer as `server line N: message`, for a red row. */
export function describeFindings(diags) {
	return (diags ?? [])
		.slice(0, 5)
		.map(
			(d) =>
				`${d.serverId ?? "?"} line ${(d.range?.start?.line ?? d.line ?? -1) + 1}: ${oneLine(d.message).slice(0, 120)}`,
		)
		.join(" | ");
}

/**
 * Known-red baseline for the production-budget layer (#6161/#6162), in the
 * phase grid's `knownRed` shape (#5949): keyed `<serverHint>|<cell>`, each
 * entry names the verdict it admits and the open issue that owns it. A
 * matching red reports `known-defect` (not a failure, not a pass); a pass
 * under an entry reports `fail` (stale — remove the entry); a different
 * verdict under an entry is a new red and fails. An entry marked
 * `intermittent: true` is the exception: a pass reports the observed
 * pass and keeps the entry, and a matching red still reports
 * `known-defect`.
 *
 * Standing admission rule, applied to every row and re-derived from
 * the completed budget-table runs each round (TRIAGE.md's per-row
 * history table; a timed-out run with no table counts for neither side):
 * a row that both passed and failed across those runs is
 * `intermittent`; a row that failed in every run stays strict, so a
 * real fix still forces its removal. Admit by that evidence, never
 * per incident: a single pass under a strict row reclassifies it only
 * because the same history shows earlier failures, and a row with no
 * pass in any completed run never gains the mark.
 */
export const LSP_BUDGET_KNOWN_RED = {
	// #6499: opengrep loses its answer when it is sent the same text twice in a
	// row. The harness names that verdict only when the wire shows the double
	// send and a finding published by opengrep; any other lost-path stays red.
	"opengrep (auxiliary)|auxiliary:opengrep": {
		verdict: "lost-path-resent",
		issue: "#6499 opengrep loses the answer to a text sent twice",
		intermittent: true,
	},
	// marksman warm-clean (#6161) has no row: #6169 fixed its path and run
	// 49611490718 passed it. A new red there now fails the gate.
	// Run 49611490718 passed marksman sweep once; it was red in the four earlier
	// completed runs and no merged fix cites it, so it stays intermittent.
	"marksman|sweep": {
		verdict: "lost-path",
		issue: "#6162 marksman sweep lost-path",
		intermittent: true,
	},
	// #6164 triage (run 49384701349): the two rows whose measured shape matches
	// a precise open issue exactly. Every other red from that run is either a
	// harness fix in the same PR, an ENV skip, or a TBD shape named in
	// TRIAGE.md until the orchestrator files its issue — no row enters this
	// baseline without its number.
	// #6013 is closed. The wait in both typos rows is marksman's 1300 ms quiet
	// window for a server silent on clean files (typos answers in about 1 ms;
	// a 300 ms window gave 311-316 ms, 1700 ms the red row). The auxiliary row
	// also passed in runs 50739527308, 51032185268 and 51007270867:
	// intermittent. The warm-clean row has no entry: it passed in 1.33 s of
	// 1.5 s in runs 51339520514 and 51328482560.
	"typos (auxiliary)|auxiliary:typos": {
		verdict: "over-budget",
		issue: "#6175 typos fixture waits on marksman's silent-on-clean window",
		intermittent: true,
	},
	"lua-language-server|warm-clean": {
		verdict: "budget-burn",
		issue: "#6125 lua silentOnClean drift (silent server, full-budget wait)",
		// Budget-burn in runs 49384701349, 49412838944 and 49424876577,
		// passed in 49431583032 (1416 ms of 2000 ms): intermittent by the
		// standing rule in the header above.
		intermittent: true,
	},
	// Run 49394921505 triage (round 4): issues now exist for the shapes the
	// r3 triage left as TBD placeholders. The RUNNER-MARGIN rows stay OUT
	// until a completed run shows whether they repeat (TRIAGE.md).
	"typescript-language-server (nested rootMarkers)|sweep": {
		verdict: "lost-path",
		issue:
			"#6162 sweep loses a finding the edit path returned (widened population)",
	},
	// Sweep rows red in the four earlier completed runs and passed once in
	// run 49611490718 with no merged fix: intermittent by the standing rule.
	"clangd|sweep": {
		verdict: "lost-path",
		issue:
			"#6162 sweep loses a finding the edit path returned (widened population)",
		intermittent: true,
	},
	"docker-langserver|sweep": {
		verdict: "lost-path",
		issue:
			"#6162 sweep loses a finding the edit path returned (widened population)",
		intermittent: true,
	},
	"fallow-lsp (auxiliary)|sweep": {
		verdict: "lost-path",
		issue:
			"#6162 sweep loses a finding the edit path returned (widened population)",
	},
	"lua-language-server|sweep": {
		verdict: "lost-path",
		issue:
			"#6162 sweep loses a finding the edit path returned (widened population)",
		intermittent: true,
	},
	"tinymist|sweep": {
		verdict: "lost-path",
		issue:
			"#6162 sweep loses a finding the edit path returned (widened population)",
		intermittent: true,
	},
	"rust-analyzer (cargo check)|edit": {
		verdict: "lost-path",
		issue:
			"#6094 rust-analyzer cargo-check push lands after the touchFile pull answer (fix PR #6174)",
	},
	"rust-analyzer (cargo check)|sweep": {
		verdict: "lost-path",
		issue:
			"#6094 rust-analyzer cargo-check push lands after the touchFile pull answer (fix PR #6174)",
	},
	"rust-analyzer (cargo check)|turn-end": {
		verdict: "lost-path",
		issue:
			"#6094 rust-analyzer cargo-check push lands after the touchFile pull answer (fix PR #6174)",
	},
	// Run 49412838944 triage (round 5): the same servers waited out their
	// budget in both completed runs (49384701349, 49412838944), so the
	// RUNNER-MARGIN rows are settled under #6175 — every warm-clean cell
	// that reads unconfirmed, plus docker-official / Expert, whose
	// clean text never lands within the landing ceiling and whose edit,
	// sweep and turn-end cells lose the seeded finding at the same deadline.
	// Run 49424876577: css, csharp and deno passed after burning in run
	// 49412838944, so they carry `intermittent: true` below; terraform
	// (after #6298) and tinymist joined the intermittent set later (below).
	// Run 49611490718 passed cue once after it was red in the four earlier runs.
	// Run 49991417219 passed gleam once (1024 ms of 1500 ms) after it burned in
	// 49696084753, 49848293687 and 49975201469 (1560, 1628 and 1614 ms), and no
	// merged fix cites it (#6175 measured it silent on a clean edit, 3 of 3
	// reps): intermittent by the standing rule, not stale (#6136).
	// Run 50050290664 (scheduled, master) burned terraform at 1546 ms of
	// 1500 ms and run 50082336614 (manual, master) passed it at 977 ms;
	// branch run 50088515795 burned it again at 1567 ms. It both burned
	// and passed since #6298, so the row is intermittent by the standing
	// rule, not stale (#6175).
	"vscode-css-language-server|warm-clean": {
		verdict: "unconfirmed",
		issue: "#6175 css warm clean edit waits out its budget",
		intermittent: true,
	},
	"terraform-ls|warm-clean": {
		verdict: "unconfirmed",
		issue: "#6175 terraform-ls warm clean edit waits out its budget",
		intermittent: true,
	},
	// #6475: the server publishes nothing for a clean file, which one night
	// reads as `unconfirmed` and another as `landing-unconfirmed`.
	"CUE Language Server (cue lsp serve)|warm-clean": {
		verdict: ["unconfirmed", "landing-unconfirmed"],
		emptyLanding: true,
		issue: "#6175 cue warm clean edit waits out its budget",
		intermittent: true,
	},
	"csharp-ls|warm-clean": {
		verdict: "unconfirmed",
		issue: "#6175 csharp warm clean edit waits out its budget",
		intermittent: true,
	},
	// #6475: the server publishes nothing for a clean file, which one night
	// reads as `unconfirmed` and another as `landing-unconfirmed`.
	"gleam lsp|warm-clean": {
		verdict: ["unconfirmed", "landing-unconfirmed"],
		emptyLanding: true,
		issue: "#6175 gleam warm clean edit waits out its budget",
		intermittent: true,
	},
	// Runs 50739527308 and 50976778508 passed tinymist (850 and 1081 ms of
	// 1500 ms) and runs 50619295900, 50671759412 and 50816810048 burned it
	// (1569, 1594, 1599 ms): intermittent by the standing rule (#6468).
	"tinymist|warm-clean": {
		verdict: "unconfirmed",
		issue: "#6175 tinymist warm clean edit waits out its budget",
		intermittent: true,
	},
	"deno (alternate of typescript)|warm-clean": {
		verdict: "unconfirmed",
		issue: "#6175 deno warm clean edit waits out its budget",
		intermittent: true,
	},
	// php passed runs 49384701349 and 49412838944 and burned in
	// 49424876577 and 49431583032. Dart failed runs 49384701349,
	// 49412838944 and 49424876577, then passed in 49431583032
	// (907 ms of 1500 ms). By the standing rule in the header above,
	// both are intermittent; neither is patched per incident.
	"intelephense|warm-clean": {
		verdict: "budget-burn",
		issue: "#6175 php warm clean edit waits out its budget",
		intermittent: true,
	},
	"dart language-server|warm-clean": {
		verdict: "unconfirmed",
		issue: "#6175 dart warm clean edit waits out its budget",
		intermittent: true,
	},
	"docker-language-server (official)|warm-clean": {
		verdict: "landing-unconfirmed",
		issue:
			"#6175 docker-official clean text never lands in its landing ceiling",
	},
	"docker-language-server (official)|edit": {
		verdict: "lost-path",
		issue:
			"#6175 docker-official edit loses the seeded finding at the same deadline",
	},
	"docker-language-server (official)|sweep": {
		verdict: "lost-path",
		issue:
			"#6175 docker-official sweep loses the seeded finding at the same deadline",
	},
	"docker-language-server (official)|turn-end": {
		verdict: "lost-path",
		issue:
			"#6175 docker-official turn-end loses the seeded finding at the same deadline",
	},
	"Expert (alternate of ElixirLS)|warm-clean": {
		verdict: "landing-unconfirmed",
		issue: "#6175 Expert clean text never lands in its landing ceiling",
	},
	// #6475: run 51350107816 returned the finding in 1248 ms of the 1500 ms
	// budget and delivered it at turn end, after runs that lost it.
	"Expert (alternate of ElixirLS)|edit": {
		intermittent: true,
		verdict: "lost-path",
		issue: "#6175 Expert edit loses the seeded finding at the same deadline",
	},
	"Expert (alternate of ElixirLS)|turn-end": {
		intermittent: true,
		verdict: "lost-path",
		issue:
			"#6175 Expert turn-end loses the seeded finding at the same deadline",
	},
	// Run 49412838944 triage (round 5): plain rust-analyzer loses the seeded
	// finding exactly as the cargo-check row does — its edit answer is
	// instant/lost at the same #6094 shape, so it joins rust-borrow here.
	"rust-analyzer|edit": {
		verdict: "lost-path",
		issue:
			"#6094 rust-analyzer push lands after the touchFile pull answer (plain rust row)",
	},
	"rust-analyzer|sweep": {
		verdict: "lost-path",
		issue:
			"#6094 rust-analyzer push lands after the touchFile pull answer (plain rust row)",
	},
	"rust-analyzer|turn-end": {
		verdict: "lost-path",
		issue:
			"#6094 rust-analyzer push lands after the touchFile pull answer (plain rust row)",
	},
	// Run 49424876577 triage (round 6): both rust rows' clean texts never
	// confirm clean within the 20 s landing ceiling on CI (12 touches over
	// ~21.2 s), recorded as `setup-failed` by the harness. That is the
	// #6094 late/progress-answer shape (fix PR #6174), so the warm-clean
	// cell admits it as a known setup outcome; until #6174 lands the
	// warm-clean cell cannot judge rust.
	"rust-analyzer|warm-clean": {
		verdict: "landing-unconfirmed",
		issue:
			"#6094 rust-analyzer clean text never lands in its landing ceiling (warm-clean cell cannot judge rust until #6174 lands)",
	},
	"rust-analyzer (cargo check)|warm-clean": {
		verdict: "landing-unconfirmed",
		issue:
			"#6094 rust-analyzer (cargo check) clean text never lands in its landing ceiling (warm-clean cell cannot judge rust until #6174 lands)",
	},
};

export function applyBudgetBaseline(verdict, entry) {
	if (!entry || verdict.state === "skip") return verdict;
	if (verdict.state === "pass") {
		if (entry.intermittent) {
			return {
				...verdict,
				detail: `${verdict.detail} (intermittent known-red passed this run; entry kept: ${entry.issue})`,
			};
		}
		return {
			state: "fail",
			verdict: "stale-known-red",
			detail: `now passes, so the known-red baseline entry is stale: remove it (${entry.issue}): ${verdict.detail}`,
		};
	}
	const admitted = [entry.verdict].flat();
	// #6475: a finding that stays on the fixed text is not a silent server.
	const stale =
		entry.emptyLanding &&
		verdict.verdict === "landing-unconfirmed" &&
		verdict.landingDiags !== 0;
	if (!stale && admitted.includes(verdict.verdict)) {
		return {
			...verdict,
			state: "known-defect",
			detail: `${verdict.detail} (known: ${entry.issue})`,
		};
	}
	return {
		...verdict,
		state: "fail",
		detail: `${verdict.detail} (baseline for this cell admits ${admitted.join(" or ")} via ${entry.issue}; this verdict is new)`,
	};
}

/**
 * #6164 F5: extract the leading owning issue number (`#NNN`) from a
 * `LSP_BUDGET_KNOWN_RED` entry's `issue` field (ignoring any parenthetical PR
 * reference such as `(fix in PR #6169)`).
 */
export function budgetBaselineOwningIssue(entry) {
	if (typeof entry?.issue !== "string") return null;
	const match = /^#(\d+)\b/.exec(entry.issue.trim());
	return match ? Number(match[1]) : null;
}

/** Sorted unique owning issue numbers cited across `LSP_BUDGET_KNOWN_RED`. */
export function budgetBaselineCitedIssues(baseline = LSP_BUDGET_KNOWN_RED) {
	const seen = new Set();
	for (const entry of Object.values(baseline)) {
		const num = budgetBaselineOwningIssue(entry);
		if (num !== null) seen.add(num);
	}
	return [...seen].sort((a, b) => a - b);
}

/**
 * #6164 F5: fail-closed check of `LSP_BUDGET_KNOWN_RED` entries against live
 * GitHub issue states. Every entry (strict AND `intermittent: true`) must name
 * a leading `#NNN` issue whose live state is `"OPEN"`. A `"CLOSED"`, missing,
 * or unrecognized state reports a problem so fixed issues stop masking.
 */
export function budgetBaselineIssueProblems(
	baseline = LSP_BUDGET_KNOWN_RED,
	issueStates = new Map(),
) {
	const problems = [];
	const readState = (num) =>
		issueStates instanceof Map
			? issueStates.get(num)
			: issueStates?.[String(num)];
	for (const [key, entry] of Object.entries(baseline)) {
		const num = budgetBaselineOwningIssue(entry);
		if (num === null) {
			problems.push(
				`${key}: missing leading #NNN owning issue in ${JSON.stringify(entry?.issue ?? "")}`,
			);
			continue;
		}
		const state = readState(num);
		if (state === "OPEN") continue;
		if (state === "CLOSED") {
			problems.push(
				`${key}: owning issue #${num} is CLOSED — remove stale baseline entry (${entry.issue})`,
			);
		} else {
			problems.push(
				`${key}: owning issue #${num} live state is ${JSON.stringify(state)} (expected OPEN)`,
			);
		}
	}
	return problems;
}

/** (c) Auxiliary server: seeded finding within the auxiliary budget, one touch. */
export function classifyAuxiliaryPublish({
	found,
	elapsedMs,
	budgetMs,
	available,
}) {
	if (available === false) {
		return row(
			"skip",
			"unavailable",
			"auxiliary server unavailable (tool not installed; kept distinct from a lost finding)",
		);
	}
	if (!found) {
		return row(
			"fail",
			"lost-path",
			`auxiliary seeded finding did not arrive within ${budgetMs}ms (after ${elapsedMs}ms) (lost-path)`,
		);
	}
	if (!isValidTiming(elapsedMs, budgetMs)) {
		return row(
			"fail",
			"invalid-timing",
			`auxiliary seeded finding received invalid timing (elapsed=${elapsedMs}ms, budget=${budgetMs}ms) (invalid-timing)`,
		);
	}
	if (elapsedMs > budgetMs) {
		return row(
			"fail",
			"over-budget",
			`auxiliary seeded finding arrived after its budget: ${elapsedMs}ms of ${budgetMs}ms (over-budget)`,
		);
	}
	return row(
		"pass",
		"in-budget",
		`auxiliary seeded finding arrived in ${elapsedMs}ms of ${budgetMs}ms budget`,
	);
}
