/**
 * What a language server can do, read from its `initialize` reply and its
 * dynamic registrations (#6758 split). Pure: the client stores the answers.
 */

import { lstat } from "node:fs/promises";
import { minimatch } from "../deps/minimatch.js";
import { decodeFileUri, toPosix } from "../path-utils.js";
import type {
	DynamicRegistration,
	LSPOperationSupport,
	LSPWorkspaceDiagnosticsSupport,
} from "./client.js";
import type { LspCreatedFileNotice } from "./server-traits.js";

export function detectWorkspaceDiagnosticsSupport(
	initResult: unknown,
): LSPWorkspaceDiagnosticsSupport {
	const capabilities =
		typeof initResult === "object" && initResult !== null
			? (initResult as { capabilities?: Record<string, unknown> }).capabilities
			: undefined;
	const diagnosticProvider = capabilities?.diagnosticProvider;
	if (!diagnosticProvider) {
		return {
			advertised: false,
			mode: "push-only",
			workspaceDiagnostics: false,
			diagnosticProviderKind: "none",
		};
	}

	if (typeof diagnosticProvider === "boolean") {
		return {
			advertised: diagnosticProvider,
			mode: diagnosticProvider ? "pull" : "push-only",
			// The boolean form of diagnosticProvider only signals document pull.
			workspaceDiagnostics: false,
			diagnosticProviderKind: "boolean",
		};
	}

	if (typeof diagnosticProvider === "object") {
		return {
			advertised: true,
			mode: "pull",
			workspaceDiagnostics:
				(diagnosticProvider as { workspaceDiagnostics?: unknown })
					.workspaceDiagnostics === true,
			diagnosticProviderKind: "object",
		};
	}

	return {
		advertised: false,
		mode: "push-only",
		workspaceDiagnostics: false,
		diagnosticProviderKind: typeof diagnosticProvider,
	};
}

export function detectExecuteCommands(initResult: unknown): string[] {
	const capabilities =
		typeof initResult === "object" && initResult !== null
			? (initResult as { capabilities?: Record<string, unknown> }).capabilities
			: undefined;
	const provider = capabilities?.executeCommandProvider;
	if (typeof provider !== "object" || provider === null) return [];
	const commands = (provider as { commands?: unknown }).commands;
	if (!Array.isArray(commands)) return [];
	return commands.filter((cmd): cmd is string => typeof cmd === "string");
}

export function detectOperationSupport(
	initResult: unknown,
): LSPOperationSupport {
	const capabilities =
		typeof initResult === "object" && initResult !== null
			? (initResult as { capabilities?: Record<string, unknown> }).capabilities
			: undefined;

	const hasProvider = (key: string): boolean => {
		const value = capabilities?.[key];
		if (value === undefined || value === null) return false;
		if (typeof value === "boolean") return value;
		return isCapabilityRecord(value);
	};
	const codeActionProvider = capabilities?.codeActionProvider;
	const workspace = capabilities?.workspace;
	const fileOperations = isCapabilityRecord(workspace)
		? workspace.fileOperations
		: undefined;

	return {
		definition: hasProvider("definitionProvider"),
		typeDefinition: hasProvider("typeDefinitionProvider"),
		declaration: hasProvider("declarationProvider"),
		references: hasProvider("referencesProvider"),
		hover: hasProvider("hoverProvider"),
		signatureHelp: hasProvider("signatureHelpProvider"),
		documentSymbol: hasProvider("documentSymbolProvider"),
		workspaceSymbol: hasProvider("workspaceSymbolProvider"),
		codeAction: hasProvider("codeActionProvider"),
		codeActionResolve:
			isCapabilityRecord(codeActionProvider) &&
			codeActionProvider.resolveProvider === true,
		rename: hasProvider("renameProvider"),
		willRenameFiles:
			isCapabilityRecord(fileOperations) &&
			isFileOperationRegistrationOptions(fileOperations.willRename),
		didRenameFiles:
			isCapabilityRecord(fileOperations) &&
			isFileOperationRegistrationOptions(fileOperations.didRename),
		didCreateFiles:
			isCapabilityRecord(fileOperations) &&
			isFileOperationRegistrationOptions(fileOperations.didCreate),
		implementation: hasProvider("implementationProvider"),
		callHierarchy: hasProvider("callHierarchyProvider"),
	};
}

type FileOperation = "didCreate" | "willRename" | "didRename";

/** The server's `workspace.fileOperations` registrations at initialize. */
export function readFileOperationRegistrations(
	initResult: unknown,
	createdFileNotice: LspCreatedFileNotice | undefined,
): {
	malformed: Set<FileOperation>;
	filters?: Partial<Record<FileOperation, LSPFileOperationFilter[]>>;
} {
	const capabilities = ((initResult as { capabilities?: unknown })
		?.capabilities ?? {}) as Record<string, unknown>;
	const workspace = isCapabilityRecord(capabilities.workspace)
		? capabilities.workspace
		: undefined;
	const fileOperations = isCapabilityRecord(workspace)
		? workspace.fileOperations
		: undefined;
	const malformed = new Set<FileOperation>();
	if (!isCapabilityRecord(fileOperations)) return { malformed };
	for (const operation of ["didCreate", "willRename", "didRename"] as const) {
		if (
			fileOperations[operation] !== undefined &&
			parseFileOperationFilters(fileOperations[operation]) === undefined
		) {
			malformed.add(operation);
		}
	}
	return {
		malformed,
		filters: {
			// #6712: no filter, so none of the three senders names a path.
			didCreate:
				createdFileNotice === "leaves-stale"
					? undefined
					: parseFileOperationFilters(fileOperations.didCreate),
			willRename: parseFileOperationFilters(fileOperations.willRename),
			didRename: parseFileOperationFilters(fileOperations.didRename),
		},
	};
}

/** Top-level keys of the raw ServerCapabilities from initialize, sorted. */
export function readRawCapabilityKeys(initResult: unknown): string[] {
	return Object.keys(
		(initResult as { capabilities?: Record<string, unknown> })?.capabilities ??
			{},
	).sort((a, b) => a.localeCompare(b));
}

function isCapabilityRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFileOperationRegistrationOptions(value: unknown): boolean {
	return parseFileOperationFilters(value) !== undefined;
}

/** One parsed `FileOperationFilter` from a registration-options object. */
export interface LSPFileOperationFilter {
	scheme: string | undefined;
	glob: string;
	matches: "file" | "folder" | undefined;
	ignoreCase: boolean;
}

/**
 * Parse the filters of a `FileOperationRegistrationOptions` object. Returns
 * `undefined` when the options are absent or malformed — callers treat that as
 * "no interest declared" and fail closed, never sending the operation.
 */
function parseFileOperationFilters(
	value: unknown,
): LSPFileOperationFilter[] | undefined {
	if (!isCapabilityRecord(value) || !Array.isArray(value.filters)) {
		return undefined;
	}
	const filters: LSPFileOperationFilter[] = [];
	for (const entry of value.filters) {
		if (!isCapabilityRecord(entry)) return undefined;
		const pattern = entry.pattern;
		if (
			!isCapabilityRecord(pattern) ||
			typeof pattern.glob !== "string" ||
			pattern.glob.trim() === ""
		) {
			return undefined;
		}
		if (
			entry.scheme !== undefined &&
			(typeof entry.scheme !== "string" ||
				entry.scheme.trim() === "" ||
				!/^[A-Za-z][A-Za-z0-9+.-]*$/.test(entry.scheme))
		) {
			return undefined;
		}
		const matches = pattern.matches;
		if (matches !== undefined && matches !== "file" && matches !== "folder") {
			return undefined;
		}
		if (pattern.options !== undefined && !isCapabilityRecord(pattern.options)) {
			return undefined;
		}
		const options = isCapabilityRecord(pattern.options)
			? pattern.options
			: undefined;
		if (
			options?.ignoreCase !== undefined &&
			typeof options.ignoreCase !== "boolean"
		) {
			return undefined;
		}
		filters.push({
			scheme: entry.scheme?.toLowerCase(),
			glob: pattern.glob,
			matches: matches === "file" || matches === "folder" ? matches : undefined,
			ignoreCase: options?.ignoreCase === true,
		});
	}
	return filters;
}

/**
 * Whether ANY parsed filter expresses interest in either path of a rename.
 * Conservative by design: unsupported URI schemes, an unresolved explicit
 * file/folder kind, malformed URIs, and zero filters all match nothing.
 */
export async function fileOperationFiltersMatch(
	filters: LSPFileOperationFilter[] | undefined,
	oldUri: string,
	newUri: string,
	oldFilePath: string,
	newFilePath: string,
): Promise<boolean> {
	if (!filters || filters.length === 0) return false;
	const candidates = [oldUri, newUri].flatMap(fileOperationUriCandidates);
	const entityKind = filters.some((filter) => filter.matches !== undefined)
		? await probeRenameEntityKind(oldFilePath, newFilePath)
		: undefined;
	for (const filter of filters) {
		if (filter.scheme !== undefined && filter.scheme !== "file") continue;
		if (filter.matches !== undefined && filter.matches !== entityKind) continue;
		for (const candidate of candidates) {
			try {
				if (
					minimatch(candidate, filter.glob, {
						nocase: filter.ignoreCase,
						dot: true,
					})
				) {
					return true;
				}
			} catch {
				// Malformed glob implementations must never widen server fan-out.
			}
		}
	}
	return false;
}

function fileOperationUriCandidates(uri: string): string[] {
	// pi-lens performs local filesystem renames only. Even when a caller supplies
	// preserved URI spelling, another scheme cannot describe that operation, and
	// a file URI no path can name matches nothing (#5970: the seam decodes a
	// drive or UNC URI with Windows rules on every host).
	const filePath = decodeFileUri(uri);
	return filePath === undefined ? [] : [toPosix(filePath)];
}

async function probeRenameEntityKind(
	oldFilePath: string,
	newFilePath: string,
): Promise<"file" | "folder" | undefined> {
	for (const filePath of [oldFilePath, newFilePath]) {
		try {
			const info = await lstat(filePath);
			return info.isDirectory() ? "folder" : "file";
		} catch {
			// Before the rename the old path normally exists; after it, the new path
			// does. Probe both instead of deriving behavior from the host OS.
		}
	}
	return undefined;
}

// Methods that can be registered dynamically and map to operationSupport keys
const DYNAMIC_OPERATION_METHOD_MAP: Record<string, keyof LSPOperationSupport> =
	{
		"textDocument/definition": "definition",
		"textDocument/typeDefinition": "typeDefinition",
		"textDocument/declaration": "declaration",
		"textDocument/references": "references",
		"textDocument/hover": "hover",
		"textDocument/signatureHelp": "signatureHelp",
		"textDocument/documentSymbol": "documentSymbol",
		"workspace/symbol": "workspaceSymbol",
		"textDocument/codeAction": "codeAction",
		"textDocument/rename": "rename",
		"textDocument/implementation": "implementation",
		"textDocument/prepareCallHierarchy": "callHierarchy",
	};

/**
 * What the registrations standing now change. `support` is set only when the
 * diagnostics support is replaced, `startsPull` when it moved to pull.
 */
export function readDynamicCapabilities(
	registrations: readonly DynamicRegistration[],
	current: LSPWorkspaceDiagnosticsSupport,
	staticDiagnosticsMode: LSPWorkspaceDiagnosticsSupport["mode"],
): {
	support?: LSPWorkspaceDiagnosticsSupport;
	startsPull: boolean;
	operations: (keyof LSPOperationSupport)[];
} {
	const registeredMethods = new Set(registrations.map((r) => r.method));

	const hasDynamicPull =
		registeredMethods.has("textDocument/diagnostic") ||
		registeredMethods.has("workspace/diagnostic");

	let support: LSPWorkspaceDiagnosticsSupport | undefined;
	if (hasDynamicPull) {
		support = {
			advertised: true,
			mode: "pull",
			// #1667: the spec declares workspace pull as
			// `registerOptions.workspaceDiagnostics` on a `textDocument/diagnostic`
			// registration; the method name is a fallback for servers that register
			// it anyway. pi-lens sends no workspace pull: the nightly matrix
			// reports this.
			workspaceDiagnostics:
				registrations.some((r) => r.workspaceDiagnostics === true) ||
				registeredMethods.has("workspace/diagnostic"),
			diagnosticProviderKind: "dynamic",
		};
	} else if (
		staticDiagnosticsMode === "push-only" &&
		current.diagnosticProviderKind === "dynamic"
	) {
		// Was only dynamically registered, now unregistered — revert to push-only
		support = {
			advertised: false,
			mode: "push-only",
			workspaceDiagnostics: false,
			diagnosticProviderKind: "none",
		};
	}

	return {
		...(support ? { support } : {}),
		startsPull: hasDynamicPull && current.mode !== "pull",
		operations: Object.entries(DYNAMIC_OPERATION_METHOD_MAP)
			.filter(([method]) => registeredMethods.has(method))
			.map(([, key]) => key),
	};
}
