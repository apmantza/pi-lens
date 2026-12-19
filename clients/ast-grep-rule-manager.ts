import * as fs from "node:fs";
import type { RuleDescription } from "./ast-grep-types.js";
import type { BundledResourceHealth } from "./bundled-resource-health.js";
import {
	type AstGrepRuleSource,
	getAstGrepRuleFingerprint,
	getAstGrepRuleSources,
	listAstGrepRuleFiles,
} from "./sgconfig.js";

/**
 * Classify whether the resolved bundled rule sources yield any loadable rule
 * description — mirroring `loadRuleDescriptions`'s OWN resolution (every
 * existing source directory, the same recursive walk the rule-source owner
 * uses), so this never reports a status `loadRuleDescriptions` itself would
 * disagree with. Purely observational: never throws, and does not gate what
 * `AstGrepClient` uses (#2636, following #2626 review F1 — the acceptance
 * criteria ask for a RECORD, never a changed resolution).
 */
export function checkAstGrepRulesHealth(
	sources: readonly AstGrepRuleSource[],
): BundledResourceHealth {
	let existing = 0;
	let entryCount = 0;
	for (const source of sources) {
		let entries: string[];
		try {
			// Keep the owner's walk (recursive, nested language directories) and
			// let a direct read classify absent (ENOENT) from unreadable.
			fs.readdirSync(source.dir);
			entries = listAstGrepRuleFiles(source.dir);
		} catch (error) {
			const fsErrorCode = (error as NodeJS.ErrnoException)?.code;
			if (fsErrorCode === "ENOENT") continue;
			return { status: "unreadable", fsErrorCode: fsErrorCode ?? "UNKNOWN" };
		}
		existing += 1;
		entryCount += entries.length;
	}
	if (existing === 0) return { status: "absent" };
	return entryCount > 0
		? { status: "healthy", entryCount }
		: { status: "empty" };
}

export class AstGrepRuleManager {
	private ruleDescriptions: Map<string, RuleDescription> | null = null;
	private ruleFingerprint: string | null = null;

	constructor(
		private projectRoot: string,
		private log: (msg: string) => void,
		private fingerprint: () => string = () =>
			getAstGrepRuleFingerprint(projectRoot),
	) {}

	loadRuleDescriptions(): Map<string, RuleDescription> {
		const fingerprint = this.fingerprint();
		if (this.ruleDescriptions !== null && this.ruleFingerprint === fingerprint)
			return this.ruleDescriptions;

		const descriptions = new Map<string, RuleDescription>();
		const sources = getAstGrepRuleSources(this.projectRoot);
		const possiblePaths = sources.map((source) => source.dir);
		const rulesPaths = sources
			.filter((source) => source.exists)
			.map((source) => source.dir);
		const rulesPath = rulesPaths[0];

		if (!rulesPath) {
			this.log(
				`Rule descriptions: no rules directory found in ${possiblePaths.join(", ")}`,
			);
			this.ruleDescriptions = descriptions;
			this.ruleFingerprint = fingerprint;
			return descriptions;
		}

		let failureLogged = false;
		const logFailure = (error: NodeJS.ErrnoException) => {
			if (failureLogged) return;
			failureLogged = true;
			this.log(`Failed to load rule descriptions: ${error.message}`);
		};
		try {
			for (const resolvedPath of rulesPaths) {
				const files = listAstGrepRuleFiles(resolvedPath, logFailure);
				this.log(
					`Loaded ${files.length} rule descriptions from ${resolvedPath}`,
				);
				for (const filePath of files) {
					try {
						const content = fs.readFileSync(filePath, "utf-8");
						const rule = this.parseRuleYaml(content);
						if (rule && !descriptions.has(rule.id))
							descriptions.set(rule.id, rule);
					} catch (err: any) {
						logFailure(err);
					}
				}
			}
		} catch (err: any) {
			logFailure(err);
		}

		if (!failureLogged) {
			this.ruleDescriptions = descriptions;
			this.ruleFingerprint = fingerprint;
		}
		return descriptions;
	}

	private parseRuleYaml(content: string): RuleDescription | null {
		const result: Partial<RuleDescription> = {};

		const idMatch = content.match(/^id:\s*(.+)$/m); // NOSONAR S8786: one rule YAML file, bounded only by the file size; no super-linear input found by blank, digit, colon and token-run probes to 16k chars (#6253)
		if (idMatch) result.id = idMatch[1].trim();

		const msgMatch =
			content.match(/^message:\s*"([^"]+)"/m) ||
			content.match(/^message:\s*'([^']+)'/m) ||
			content.match(/^message:\s*(.+)$/m); // NOSONAR S8786: one rule YAML file, bounded only by the file size; no super-linear input found by blank, digit, colon and token-run probes to 16k chars (#6253)
		if (msgMatch)
			result.message = (msgMatch[3] || msgMatch[2] || msgMatch[1]).trim();

		const noteMatch = content.match(
			/^note:\s*\|([\s\S]*?)(?=^\w|\n\n|\nrule:)/m,
		);
		if (noteMatch) {
			result.note = noteMatch[1]
				.split(/\r?\n/)
				.map((line) => line.trim())
				.filter((line) => line.length > 0)
				.join(" ");
		}

		const sevMatch = content.match(/^severity:\s*(.+)$/m); // NOSONAR S8786: one rule YAML file, bounded only by the file size; no super-linear input found by blank, digit, colon and token-run probes to 16k chars (#6253)
		if (sevMatch) result.severity = this.mapSeverity(sevMatch[1].trim());

		const gradeMatch = content.match(/Grade\s+(\d+\.\d+)/i);
		if (gradeMatch) result.grade = parseFloat(gradeMatch[1]);

		const fixMatch = content.match(/^fix:\s*\|?([\s\S]*?)(?=^\w|^rule:|Z)/m); // NOSONAR S8786: one rule YAML file, bounded only by the file size; quadratic on a long blank run (#6253)
		if (fixMatch) {
			result.fix = fixMatch[1]
				.split(/\r?\n/)
				.map((line) => line.replace(/^\s*\|?\s*/, ""))
				.filter((line) => line.length > 0)
				.join("\n");
		}

		if (result.id && result.message) {
			return result as RuleDescription;
		}
		return null;
	}

	private mapSeverity(severity: string): RuleDescription["severity"] {
		const lower = severity.toLowerCase();
		if (lower === "error") return "error";
		if (lower === "warning") return "warning";
		if (lower === "info") return "info";
		return "hint";
	}
}
