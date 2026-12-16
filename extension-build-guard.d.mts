/** The message of the guard's load error (#6210). */
export const MISSING_BUILD_MESSAGE: string;
/** pi extension factory: throws `MISSING_BUILD_MESSAGE` when `dist/index.js` is missing. */
declare function requireBuild(): Promise<void>;
export default requireBuild;
