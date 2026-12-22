// Type declarations for installed-commands.mjs.
export function runInstalledCommands(
	packageDir: string,
	scratch: string,
	options: { env: NodeJS.ProcessEnv; expectedTools?: unknown[] },
): Promise<string[]>;
export function checkoutTools(
	env: NodeJS.ProcessEnv,
	cwd: string,
	server?: string,
): Promise<unknown[]>;
