/**
 * Sandbox commands (Plans/sandbox-plan.md), run from the Engine root:
 *
 *   npm run dev:sandbox                      checks Docker + local Supabase, then `npm run dev` with ENGINE_ENV=sandbox
 */
import { ROOT, CliError, checkLocalSupabase, runLive } from "./env.ts";

async function dev(): Promise<void> {
	await checkLocalSupabase();
	console.log("SANDBOX: Docker and the local Supabase are running. Starting the sandbox Engine…");
	await runLive("npm", ["run", "dev"], { cwd: ROOT, env: { ...process.env, ENGINE_ENV: "sandbox" } });
}

const [cmd, ...rest] = process.argv.slice(2);
try {
	if (cmd === "dev") await dev();
	else throw new CliError(`Unknown command "${cmd ?? ""}". Use dev.`);
} catch (err) {
	console.error(`✗ ${(err as Error).message}`);
	process.exit(1);
}
void rest;
