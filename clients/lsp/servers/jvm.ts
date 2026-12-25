/** Java, Kotlin and Groovy server definitions (#277 step 1). */

import { KIND_EXTENSIONS } from "../../file-kinds.js";
import { pathsEqual, walkUpDirs } from "../../path-utils.js";
import { hasSpawnFailureKind } from "../../safe-spawn.js";
import { logSessionStart } from "../../sessionstart-logger.js";
import { resolveJavaRuntimeEnv } from "../jvm-runtime.js";
import { launchLSP } from "../launch.js";
import { createLombokJdtlsArgs } from "../lombok.js";
import {
	createInteractiveServer,
	launchedServer,
	resolveAndLaunch,
} from "../server-launch.js";
import {
	createRootDetector,
	enforceLspRootCeiling,
	markerExists,
	serverRoot,
	sessionHoistCeiling,
	stripXmlComments,
	withRootMarkers,
	type RootFunction,
} from "../server-roots.js";
import { readBoundedFileAsync } from "../../bounded-file-read.js";
import type { RootMarkerGroups } from "../../tool-cwd.js";
import type { LSPServerInfo } from "../server.js";
import { statSync } from "node:fs";
import path from "node:path";

async function declaresMavenModule(
	parentDir: string,
	parentPomPath: string,
	childDir: string,
): Promise<boolean> {
	const { text } = await readBoundedFileAsync(parentPomPath);
	if (text === undefined) return false;
	const content = stripXmlComments(text);
	const modulesBlock = content.match(/<modules>([\s\S]*?)<\/modules>/);
	if (!modulesBlock) return false;
	const resolvedChild = path.resolve(childDir);
	// `[^<]*` then `trim`, not `\s*([^<]+?)\s*`: the three adjacent whitespace
	// quantifiers took cubic time on a `<module>` followed by a long blank run
	// (SonarCloud typescript:S8786, #6253).
	for (const match of modulesBlock[1].matchAll(/<module>([^<]*)<\/module>/g)) {
		// A blank entry resolves to `parentDir` itself, and `childDir` is always
		// a strict descendant of it, so a blank entry never matches.
		const declared = match[1].trim();
		// Case-insensitive / realpath-aware compare (#1671 F8): a declared
		// `<module>Foo</module>` must still match a directory actually named
		// `foo` on a case-insensitive filesystem, the same class of check the
		// rest of this codebase does via `pathsEqual` (#1139/#1150).
		if (pathsEqual(path.resolve(parentDir, declared), resolvedChild))
			return true;
	}
	return false;
}

/** The `maven-modules` hoist of the `lsp:java` row (clients/tool-cwd.ts). */
function JavaWorkspaceRoot(markers: RootMarkerGroups): RootFunction {
	const moduleRoot = createRootDetector(markers.flat());
	return withRootMarkers(async (file: string): Promise<string | undefined> => {
		const root = await moduleRoot(file);
		if (!root) return undefined;
		// Only a Maven (pom.xml) module chain-hoists here — Gradle/.classpath module
		// roots are returned as found; multi-module Gradle wiring (settings.gradle)
		// is a different shape and out of scope for #1671.
		if (!(await markerExists(root, "pom.xml"))) return root;

		const sessionCwd = process.cwd();
		const stop = sessionHoistCeiling(sessionCwd, file);

		// `current` is the walk CURSOR — it climbs over gap directories (ones
		// with no pom.xml of their own, e.g. a `<module>sub/dir</module>` entry
		// spanning more than one filesystem level). `lastHop` is the last
		// CONFIRMED module boundary; it is what the next ancestor pom's
		// <modules> must declare, and it is what actually gets returned — never
		// the cursor, which can land on a bare gap directory that is not itself
		// a valid module root (#1671 F2).
		let lastHop = root;
		const fsRoot = path.parse(root).root;
		for (const current of walkUpDirs(root, { spelling: true })) {
			if (stop !== undefined && current === stop) break;
			const parent = path.dirname(current);
			if (parent === current || parent === fsRoot) break;
			// No pom.xml at `parent` is a gap directory, not a module boundary:
			// keep climbing without advancing `lastHop`.
			if (!(await markerExists(parent, "pom.xml"))) continue;
			const parentPom = path.join(parent, "pom.xml");
			if (!(await declaresMavenModule(parent, parentPom, lastHop))) break;
			lastHop = parent;
		}
		return enforceLspRootCeiling(lastHop, sessionCwd, file);
	}, moduleRoot.rootMarkers ?? []);
}

export const JavaServer = createInteractiveServer({
	orphanProcess: {
		names: ["jdtls", "org.eclipse.equinox.launcher"],
		images: ["java.exe", "jdtls.exe"],
	},
	id: "java",
	name: "JDT Language Server",
	executesProjectCode: true,
	extensions: KIND_EXTENSIONS["java"],
	root: serverRoot("java", JavaWorkspaceRoot),
	language: "java",
	command: () => process.env.JDTLS_PATH || "jdtls",
	args: (root) => createLombokJdtlsArgs(root),
	runtime: "java",
	// #5675: jdtls 1.63.0 (Temurin 25.0.5+8) answers a didChange that carries
	// the bytes it already holds: the cascade's re-send of an importer at
	// 19.331 was published for the new version at 19.847 (+516 ms, docVersion 1)
	// and republished the other importer at 19.855, 3/3 on the real smoke row
	// (see LspResendRecheck; transcripts in the PR body).
	resendRecheck: "rechecks",
});

export const KotlinServer: LSPServerInfo = launchedServer({
	orphanProcess: {
		names: ["kotlin-lsp", "kotlin-language-server"],
		images: ["java.exe"],
	},
	id: "kotlin",
	idleEviction: "resident",
	role: "language",
	name: "Kotlin Language Server",
	executesProjectCode: true,
	extensions: KIND_EXTENSIONS["kotlin"],
	root: serverRoot("kotlin"),
	// Prefer the newer official Kotlin LSP CLI when available, but keep
	// compatibility with the older fwcd kotlin-language-server command.
	// #3400: a managed fwcd install when no PATH candidate launches. The
	// managed shim is consulted FIRST, but only exists once no PATH
	// candidate answered, so a PATH `kotlin-lsp` wins on a box that had
	// it before the managed install; one added afterwards does not.
	launch: {
		candidates: ["kotlin-lsp", "kotlin-language-server"],
		args: [],
		managedToolId: "kotlin-language-server",
	},
});

/**
 * groovy-language-server (GroovyLanguageServer/groovy-language-server, #5123).
 * The project publishes no release, so nothing is downloaded or installed:
 * a `groovy-language-server` launcher on PATH (Mason builds one) wins, else
 * `java -jar $GROOVY_LANGUAGE_SERVER_JAR` (`./gradlew build` in the repo
 * produces the jar). Both run on a JDK >= 17 resolved the way jdtls resolves
 * it. `.gradle` and `Jenkinsfile` are left to `lsp.servers` config: without
 * the build classpath they only produce unresolved-class noise.
 */
export const GROOVY_LANGUAGE_SERVER_JAR_ENV = "GROOVY_LANGUAGE_SERVER_JAR";

export const GroovyServer: LSPServerInfo = {
	orphanProcess: {
		names: ["groovy-language-server", "groovy-language-server-all"],
		images: ["java.exe"],
	},
	id: "groovy",
	idleEviction: "unmeasured",
	role: "language",
	name: "Groovy Language Server",
	// The server imports the project through the Gradle Tooling API, which
	// evaluates the project's build scripts.
	executesProjectCode: true,
	// The server recompiles an open document from disk on pi-lens's own
	// first-open watched-files notice and publishes an empty set that erases
	// the error it just published (#5131), so it gets no such notice (#6524).
	echoesOwnNotice: true,
	deviations: {
		MIDWRITE_RECOVERY: {
			rule: "MIDWRITE_RECOVERY",
			observed:
				"groovy-language-server compiles the whole project on a change to any file and publishes a version-less empty set for each other file that had an error, fixed or not; a re-send of the file publishes the error again",
			measuredIn: {
				probe: "midwrite-recovery",
				server: "groovy-language-server (local nightly image 378dca63a2ac)",
				asOf: "2026-12-24",
				evidence:
					"#6524: raw LSP driver, two files; jdtls and gopls clear an unsent file only when it is fixed. The nightly midwrite-recovery cell reads one file and cannot see this",
			},
		},
	},
	extensions: [".groovy", ".gvy", ".gy", ".gsh"],
	root: serverRoot("groovy"),
	async spawn(root, options) {
		const env = await resolveJavaRuntimeEnv();
		const viaLauncher = await resolveAndLaunch(
			{
				candidates: ["groovy-language-server"],
				args: [],
				cwd: root,
				...(env ? { env } : {}),
			},
			options?.allowInstall,
		);
		if (viaLauncher) return viaLauncher;
		const jar = process.env[GROOVY_LANGUAGE_SERVER_JAR_ENV];
		const resolvedJar = jar ? path.resolve(jar) : undefined;
		const jarIsFile = resolvedJar
			? (statSync(resolvedJar, { throwIfNoEntry: false })?.isFile() ?? false)
			: false;
		if (resolvedJar && jarIsFile) {
			try {
				const proc = await launchLSP("java", ["-jar", resolvedJar], {
					cwd: root,
					...(env ? { env } : {}),
				});
				return { process: proc, source: "direct" };
			} catch (err) {
				logSessionStart(
					`lsp launch groovy: java -jar ${jar} failed: ${err instanceof Error ? err.message : String(err)}`,
				);
				if (!hasSpawnFailureKind(err, "tool-not-found")) throw err;
			}
		}
		logSessionStart(
			`lsp launch groovy: not installed (no groovy-language-server on PATH; ${GROOVY_LANGUAGE_SERVER_JAR_ENV}=${jar ? `${jar} (${jarIsFile ? "java not found" : "no such file"})` : "unset"}). Run ./gradlew build in GroovyLanguageServer/groovy-language-server, then set ${GROOVY_LANGUAGE_SERVER_JAR_ENV} to build/libs/groovy-language-server-all.jar`,
		);
		return undefined;
	},
};
