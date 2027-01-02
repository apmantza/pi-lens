const target: string = "./lone";
export async function run(): Promise<unknown> {
	const m = await import(target);
	return m.lonely(1);
}
