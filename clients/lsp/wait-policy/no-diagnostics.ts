/**
 * #6175: the one owner of "this server declares it reports no diagnostics, and
 * negotiated capability or an observed publish does not contradict it":
 * declared, not pull, no `diagnosticProvider`, never published. Both the
 * wait-tier classifier and the touch's skip decision read it here.
 */

import {
	noDiagnosticsDeclarationFor,
	type DeviationBearer,
} from "../spec-contract.js";

export type NegotiatedNoDiagnostics = {
	workspaceDiagnosticsSupport?: { mode?: string } | undefined;
	diagnosticsPublished?: boolean | undefined;
	rawCapabilityKeys?: readonly string[] | undefined;
};

export function reportsNoDiagnostics(
	declared: boolean,
	capabilities: NegotiatedNoDiagnostics | undefined,
): boolean {
	if (!declared) return false;
	if (!capabilities) return false;
	if (capabilities.workspaceDiagnosticsSupport?.mode === "pull") return false;
	if (capabilities.rawCapabilityKeys?.includes("diagnosticProvider") === true)
		return false;
	if (capabilities.diagnosticsPublished === true) return false;
	return true;
}

export function serverReportsNoDiagnostics(
	server: DeviationBearer | undefined,
	capabilities: NegotiatedNoDiagnostics | undefined,
): boolean {
	return reportsNoDiagnostics(
		noDiagnosticsDeclarationFor(server) !== undefined,
		capabilities,
	);
}
