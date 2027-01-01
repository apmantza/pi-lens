/**
 * The turn-end TRIVY lane (#6165): dependency CVEs and licence risk (#131)
 * from the scan session_start cached (surfaces `runtime-turn:trivy-*`).
 *
 * One call, not the three stages of `lane.ts`: these rows name a PACKAGE, not
 * a file:line, so there is no cited path for the shared freshness pass to stat
 * and nothing to declare in `collect` (#1634). The cache can be arbitrarily
 * old, so each section states its age instead. The secrets of the same store
 * do cite files and belong to `lanes/secrets.ts`.
 */

import { filterFindingsByDisposition } from "../../dispatch/finding-policy.js";
import { formatCacheAgeLabel } from "../../finding-delivery-gate.js";
import { trivyFindingToProjectDiagnostic } from "../../project-diagnostics/runner-adapters/trivy.js";
import { trivyEvidenceFiles, type TrivyResult } from "../../trivy-client.js";
import type { TurnEndLaneParts } from "../lane.js";
import type { TurnEndPart } from "../message.js";

/** Rows each section names; the rest are counted. */
const TRIVY_MAX_SHOWN = 5;

/** One package row, and the dependency declaration the scan read it from. */
type PackageRow = { text: string; target: string | undefined };

/**
 * The sections of one cached scan. A CRITICAL CVE is a blocker (a known
 * exploitable CVE in a shipped dependency is real production risk); the rest
 * is advisory. The agent gets the upgrade target as a hint and decides: we
 * never auto-edit lockfiles.
 */
export function renderTrivySections(
	cwd: string,
	data: TrivyResult | undefined,
): TurnEndLaneParts {
	const cacheAge = formatCacheAgeLabel(data?.scannedAt);
	// #4617: a package row's evidence IS its dependency declaration, so each
	// section cites the targets its own rows name. Empty when the declaration is
	// gone, which leaves the section unaccounted (fail closed).
	const section = (header: string, rows: PackageRow[]): TurnEndPart[] => {
		if (rows.length === 0) return [];
		const shown = rows.slice(0, TRIVY_MAX_SHOWN);
		let part = `${header}\n`;
		for (const row of shown) part += `  ${row.text}\n`;
		if (rows.length > shown.length) {
			part += `  … and ${rows.length - shown.length} more\n`;
		}
		const targets = shown.map((row) => row.target);
		const cites = trivyEvidenceFiles(cwd, targets);
		return [{ text: part, speaksFor: { cites } }];
	};
	const { kept, suppressed } = filterFindingsByDisposition(
		data?.findings ?? [],
		cwd,
		(finding) => trivyFindingToProjectDiagnostic(cwd, finding),
	);
	const cves = (critical: boolean): PackageRow[] =>
		kept
			.filter((f) => (f.severity === "CRITICAL") === critical)
			.map((f) => {
				const installed = f.installedVersion ? `@${f.installedVersion}` : "";
				const fix = f.fixedVersion
					? `upgrade to ${f.fixedVersion} or later`
					: "no fix yet, track upstream";
				const text = `${f.vulnerabilityId} (${f.pkgName}${installed}) — ${fix}`;
				return { text, target: f.target };
			});
	// Advisory only: a copyleft or restricted licence is a compliance signal,
	// not a build break (#131 Mode 4).
	const licenses = (data?.licenses ?? []).map((l): PackageRow => {
		const risk = `${l.severity}${l.category ? `, ${l.category}` : ""}`;
		return {
			text: `${l.pkgName} — ${l.license} (${risk})`,
			target: l.filePath,
		};
	});
	return {
		dispositionSuppressed: { trivy: suppressed },
		blockers: section(
			`🔴 STOP — CRITICAL dependency CVEs (trivy, ${cacheAge}). Upgrade before shipping:`,
			cves(true),
		),
		advisories: [
			...section(
				`🛡️ Dependency CVEs (trivy, ${cacheAge}) — upgrade where possible:`,
				cves(false),
			),
			...section(
				`📜 Dependency license risk (trivy, ${cacheAge}) — review for compliance:`,
				licenses,
			),
		],
	};
}
