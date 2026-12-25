/**
 * Re-export from shared path-utils.
 * Kept as a local module for LSP imports that use relative paths.
 */
export {
	deletedMapKey,
	isUnderDir,
	kernelPathIdentityAsync,
	normalizeEphemeralMapKey,
	normalizeMapKey,
	pathsEqual,
	realpathOrResolveAsync,
	relativeInside,
	uriToDiskPath,
	uriToPath,
} from "../path-utils.js";
