import { pathToFileURL } from "node:url";

/**
 * The ESM specifier for a filesystem path. Node reads a raw Windows drive path
 * like `D:\repo\clients\installer\index.js` as URL scheme `d:` and rejects the
 * import with `ERR_UNSUPPORTED_ESM_URL_SCHEME`; a file URL works on every
 * platform.
 */
export function moduleImportSpecifier(filePath: string): string {
	return pathToFileURL(filePath).href;
}
