/**
 * Host project-trust gate (#1334 S5).
 *
 * pi decides project trust itself: an extension may *answer* the question by
 * registering `pi.on("project_trust", handler)` (returning
 * `{ trusted: "yes" | "no" | "undecided" }`), but every other extension simply
 * *consumes* the outcome through `ExtensionContext.isProjectTrusted()`. pi-lens
 * is a consumer — it must never register the handler and answer the trust
 * question on the user's behalf.
 *
 * Verified against pi 1.5.0's host types
 * (`@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts`):
 *   - `ExtensionContext.isProjectTrusted(): boolean`  (line 257)
 *   - `ProjectTrustEventDecision = "yes" | "no" | "undecided"`  (line 558)
 *
 * Note the asymmetry: the *event* has a three-valued decision, but the *ctx*
 * accessor collapses it to a boolean. pi 1.5.0 declares the accessor on every
 * `ExtensionContext`, so the remaining `unknown` state is "no decision has been
 * adopted yet" (MCP hosts, CLI, tests, adopted roots), never a missing method.
 *
 * Policy:
 *   - `untrusted` — the host said no or its accessor failed. Block every
 *     install/materialization path (including npx and grammar WASM downloads)
 *     and pi-lens-managed materialization. LSP project executables are gated
 *     earlier by `compileLspRegistry`; built-ins and global config remain
 *     available. Discovery and cached/in-process analysis continue; a missing
 *     grammar follows its unavailable path.
 *   - `trusted` — project executable fields may be admitted by the LSP
 *     registry compiler.
 *   - `unknown` — no host decision has been adopted yet. Install policy
 *     remains compatible for pi-lens-owned tools, but project-sourced LSP
 *     executable fields fail closed at the compiler; an unknown caller must
 *     not silently run repository commands.
 *
 * One answer for the process on purpose: `ensureTool()` and the LSP service sit
 * many layers below any `ctx`, and threading trust through every call site
 * would be a far larger and more fragile change than a single latched state
 * refreshed on each `session_start` and `turn_start`.
 *
 * Whose answer it is: the PRIMARY activation's, the session whose project is
 * this process's cwd. pi can run more sessions in the process (an in-process
 * subagent), and it starts those as trusted by default. Such an activation
 * never writes the answer, so it cannot switch an untrusted project's code
 * back on. Its own answer can only take away: while pi refuses it, its own
 * events run inside {@link withProjectTrustRefused} and read `untrusted`,
 * and the primary's events do not. The cell is a process singleton because pi
 * evaluates this module again for each session it loads.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { bounded } from "./deadline-utils.js";
import { HOOK_WALL_BUDGET_MS } from "./hook-budgets.js";
import { logExtension } from "./extension-log.js";
import { getProcessSingleton } from "./process-singletons.js";
import { recordDegradationOnce } from "./degradation-ledger.js";

export type ProjectTrustState = "trusted" | "untrusted" | "unknown";

/**
 * #6098: what an `untrusted` answer switches off, in the one sentence the user
 * (`ui.notify`) and the model (the session-start guidance) are told once per
 * session start. Each clause is what a real untrusted session showed: the
 * registry refuses every language server not admitted from the user's own
 * config, a binary inside the project is refused, every install is blocked, and
 * `project-code-admission.ts` starts no analyzer or test run that can load the
 * project's own code.
 * The built-in tree-sitter, ast-grep and fact-rule checks are NOT a trust
 * decision: a flag (`--no-ast-grep`) or the dispatch config can switch one
 * off, so the notice says only that they MAY still run (#6098 round 3 F8).
 */
export const UNTRUSTED_PROJECT_NOTICE =
	"pi-lens: pi has not trusted this project, so some checks are off: language servers (no type errors), the project's own linters and formatters, tool installs, and the project-wide checks that can run its code (unused code, duplicates, import cycles, vulnerabilities, and tests). The built-in tree-sitter and ast-grep checks may still run, unless you turned one off. A file reported as unchecked is not clean. Run /trust and restart pi, or start a headless run with --approve.";

/**
 * Why a tool, an analyzer or a test run did not start in a refused project.
 * The spawn seam and `project-code-admission.ts` both report this sentence.
 */
export const PROJECT_CODE_REFUSED =
	"pi has not trusted this project, and this check can run the project's own code";

const installRefusalWarnings = new Set<string>();
// Bounded (#1363 review): dynamic contexts (per-formatter/per-server strings)
// must not grow without limit across a long untrusted session. Clearing on
// overflow trades an occasional repeat warning for bounded memory.
const INSTALL_REFUSAL_WARNING_CAP = 200;
// `generation` is a monotonic transition counter (#1363 review): consumers
// needing clear-on-transition semantics compare it lazily at use time instead
// of registering callbacks -- a per-instance listener with no teardown path
// strongly retains every instance ever constructed.
const answer = () =>
	getProcessSingleton("project-trust", 1, () => ({
		state: "unknown" as ProjectTrustState,
		generation: 0,
	}));

/** Built on first use: an active store taxes every promise in the process. */
let refusedScope: AsyncLocalStorage<true> | undefined;
let trustedScope: AsyncLocalStorage<true> | undefined;

/**
 * Run `run`, and all it starts, as a session that pi refuses. For the events
 * of an activation that is not the primary; see the module header.
 */
export function withProjectTrustRefused<T>(run: () => T): T {
	refusedScope ??= new AsyncLocalStorage<true>();
	return refusedScope.run(true, run);
}

/**
 * Run `run`, and all it starts, for a root whose own answer pi allows while the
 * session root is refused. The positive answer covers only the work the caller
 * already admitted for that root.
 */
export function withProjectTrustTrusted<T>(run: () => T): T {
	trustedScope ??= new AsyncLocalStorage<true>();
	return trustedScope.run(true, run);
}

/** Distinct inside both scopes, so a memo never crosses any two answers. */
export function getProjectTrustGeneration(): number {
	const { generation } = answer();
	if (refusedScope?.getStore()) return -1 - generation;
	if (trustedScope?.getStore()) return 1_000_000_000 + generation;
	return generation;
}

function latchProjectTrustState(next: ProjectTrustState): void {
	const latched = answer();
	if (next === latched.state) return;
	latched.state = next;
	installRefusalWarnings.clear();
	latched.generation += 1;
}

/**
 * Read the host trust decision off an event ctx. pi 1.5.0's
 * `ExtensionContext` declares `isProjectTrusted(): boolean`, so a missing or
 * malformed ctx/accessor throws and latches `"untrusted"` (fail-closed).
 * A non-boolean return stays `"unknown"` because the host gave no usable
 * signal.
 */
export function readProjectTrustFromContext(ctx: unknown): ProjectTrustState {
	try {
		const trusted = (
			ctx as { isProjectTrusted: () => unknown }
		).isProjectTrusted();
		if (typeof trusted !== "boolean") return "unknown";
		return trusted ? "trusted" : "untrusted";
	} catch (accessorErr) {
		// Executable content must remain gated until a later adoption works.
		// Log it (#1350 delta review): a host whose accessor throws on every call
		// permanently gates installs/LSP, and without this line the only trace is
		// indirect refusal logs.
		logExtension({
			subsystem: "project-trust",
			level: "warn",
			message: "isProjectTrusted() threw -- latching untrusted (fail-closed)",
			metadata: { error: String(accessorErr) },
		});
		return "untrusted";
	}
}

/** Latch a trust state directly (tests, and the ctx adoption path below). */
export function setProjectTrustState(next: ProjectTrustState): void {
	const previous = answer().state;
	latchProjectTrustState(next);
	if (previous !== next) {
		logExtension({
			subsystem: "project-trust",
			level: "debug",
			message: `project trust state transitioned: ${previous} -> ${next}`,
			metadata: { previous, next },
		});
	}
}

/**
 * Read the host decision off `ctx` and latch it. Called from `session_start`,
 * which fires again on fork/reload/resume — a re-read per session start is
 * exactly right, since the cwd (and therefore the trust decision) can change.
 */
export function adoptProjectTrustFromContext(ctx: unknown): ProjectTrustState {
	const next = readProjectTrustFromContext(ctx);
	const previous = answer().state;
	latchProjectTrustState(next);
	if (previous !== next) {
		logExtension({
			subsystem: "project-trust",
			level: "debug",
			message: `project trust state transitioned: ${previous} -> ${next}`,
			metadata: { previous, next },
		});
	}
	return next;
}

/**
 * Adopt through the canonical host capability boundary, and return the answer
 * that holds for this activation's session. Only the primary's is adopted; any
 * other activation gets its own answer, or the primary's when pi trusts it.
 */
export function adoptProjectTrustFromPorts(
	ports: import("./host-ports.js").HostPorts,
	primary: boolean,
): ProjectTrustState {
	const next = ports.trust.isProjectTrusted();
	if (primary) setProjectTrustState(next);
	else if (next === "trusted") return getProjectTrustState();
	return next;
}

export function getProjectTrustState(): ProjectTrustState {
	if (refusedScope?.getStore()) return "untrusted";
	if (trustedScope?.getStore()) return "trusted";
	return answer().state;
}

/** Test/teardown-only: back to the fail-open default. */
export function resetProjectTrust(): void {
	latchProjectTrustState("unknown");
	installRefusalWarnings.clear();
}

/**
 * False only when the host actively denied trust. Gates tool auto-install
 * (download + execute), never plain discovery of an already-present binary.
 */
export function isToolInstallAllowedByTrust(): boolean {
	return getProjectTrustState() !== "untrusted";
}

/** Central gate for operations that may download or install executable content. */
export function assertInstallAllowed(context: string): boolean {
	if (isToolInstallAllowedByTrust()) return true;
	recordDegradationOnce({
		kind: "trust-refusal",
		subject: context,
		reason: projectTrustDenialReason(),
	});
	if (!installRefusalWarnings.has(context)) {
		if (installRefusalWarnings.size >= INSTALL_REFUSAL_WARNING_CAP) {
			installRefusalWarnings.clear();
		}
		installRefusalWarnings.add(context);
		logExtension({
			subsystem: "project-trust",
			level: "warn",
			message: `install/materialization blocked: ${context}`,
			metadata: { context, trustState: getProjectTrustState() },
		});
	}
	return false;
}

/**
 * False only when the host actively denied trust. The registry compiler gates
 * repository-owned LSP fields when the host signal is absent; this downstream
 * helper preserves the raw-server behavior for unknown-trust callers (MCP,
 * CLI, tests).
 */
export function isLspSpawnAllowedByTrust(): boolean {
	return getProjectTrustState() !== "untrusted";
}

/** Human/log-readable reason, or undefined when nothing is being blocked. */
export function projectTrustDenialReason(): string | undefined {
	return getProjectTrustState() === "untrusted"
		? "project is not trusted (host isProjectTrusted() === false)"
		: undefined;
}

/** The pi adapter supplies its own lazy SDK lookup; non-pi hosts leave it unset. */
export type ProjectTrustSdk = {
	ProjectTrustStore?: new (agentDir: string) => {
		get(root: string): boolean | null;
	};
	getAgentDir?: () => string;
	hasTrustRequiringProjectResources?: (root: string) => boolean;
	SettingsManager?: {
		create(
			cwd: string,
			agentDir: string,
			options: { projectTrusted: boolean },
		): { getGlobalSettings(): { defaultProjectTrust?: string } };
	};
};
let loadProjectTrustSdk: (() => Promise<ProjectTrustSdk>) | undefined;

export function setHostProjectTrustLoader(
	loader: (() => Promise<ProjectTrustSdk>) | undefined,
): void {
	loadProjectTrustSdk = loader;
}

/**
 * Read pi's decision for a foreign cwd without answering or remembering a
 * prompt. `insideTrustedProject` answers for a root pi saved nothing about when
 * it lies inside a project this session was allowed to run.
 */
export async function readAdoptedProjectTrust(
	root: string,
	shutdownSignal?: AbortSignal,
	insideTrustedProject = false,
): Promise<ProjectTrustState> {
	if (!loadProjectTrustSdk) return getProjectTrustState();
	try {
		const sdk = await bounded(loadProjectTrustSdk(), {
			ms: HOOK_WALL_BUDGET_MS.tool_result_read_only,
			signal: undefined,
			...(shutdownSignal ? { shutdownSignal } : {}),
			hook: "off_hook",
			label: "adopted-project-trust-sdk",
		});
		if (
			!sdk?.ProjectTrustStore ||
			!sdk.getAgentDir ||
			!sdk.hasTrustRequiringProjectResources ||
			!sdk.SettingsManager
		) {
			throw new Error("host SDK lacks adopted project trust exports");
		}
		const agentDir = sdk.getAgentDir();
		const saved = new sdk.ProjectTrustStore(agentDir).get(root);
		const trusted =
			insideTrustedProject || !sdk.hasTrustRequiringProjectResources(root)
				? (saved ?? true)
				: (saved ??
					sdk.SettingsManager.create(agentDir, agentDir, {
						projectTrusted: false,
					}).getGlobalSettings().defaultProjectTrust === "always");
		return trusted ? "trusted" : "untrusted";
	} catch (trustErr) {
		recordDegradationOnce({
			kind: "lsp-registry-decision",
			subject: `adopted-trust:${root}`,
			reason: `adopted project trust unavailable: ${String(trustErr)}`,
		});
		return "untrusted";
	}
}
