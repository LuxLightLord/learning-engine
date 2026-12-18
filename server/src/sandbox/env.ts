/**
 * Shared helpers of the sandbox commands (Archive/sandbox-plan.md). Never imports config.ts: the commands read
 * .env / .env.sandbox without loading them into process.env.
 */
import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
export const SANDBOX_ENV = path.join(ROOT, ".env.sandbox");
export const SANDBOX_DIR = "E:\\Learning\\Sandbox";
export const SANDBOX_VAULT = path.join(SANDBOX_DIR, "vault");
export const SNAPSHOT_DIR = path.join(SANDBOX_DIR, "snapshot");
export const SNAPSHOT_FILE = path.join(SNAPSHOT_DIR, "db.sql");
export const PUPPET_DIR = path.join(SANDBOX_DIR, "puppet");

export class CliError extends Error {}

export function fail(msg: string): never {
	throw new CliError(msg);
}

export function readEnvFile(file: string): Record<string, string | undefined> {
	return parseEnv(readFileSync(file, "utf8"));
}

/** .env.sandbox (must exist). */
export function sandboxEnv(): Record<string, string | undefined> {
	if (!existsSync(SANDBOX_ENV)) fail(`Missing ${SANDBOX_ENV}. Copy .env.sandbox.example to .env.sandbox and fill it in (README → Sandbox).`);
	return readEnvFile(SANDBOX_ENV);
}

/** Run a command; resolves with stdout, rejects with stderr. */
export function run(cmd: string, args: string[], opts: { cwd?: string; input?: string } = {}): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = execFile(cmd, args, { cwd: opts.cwd ?? ROOT, windowsHide: true, maxBuffer: 64 * 1024 * 1024, shell: process.platform === "win32" && cmd === "npx" }, (err, stdout, stderr) => {
			if (err) reject(new Error((stderr || stdout || err.message).toString().trim()));
			else resolve(stdout.toString());
		});
		if (opts.input !== undefined) child.stdin?.end(opts.input);
	});
}

/** Run a command with inherited stdio (long, chatty commands like the Supabase CLI). */
export function runLive(cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): Promise<void> {
	return new Promise((resolve, reject) => {
		// One command string (shell: npm/npx are .cmd files on Windows); arguments with spaces are quoted.
		const line = [cmd, ...args.map((a) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a))].join(" ");
		const child = spawn(line, { cwd: opts.cwd ?? ROOT, stdio: "inherit", env: opts.env ?? process.env, shell: true });
		child.on("error", reject);
		child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} ${args.join(" ")} exited with code ${code}`))));
	});
}

export const git = (cwd: string, ...args: string[]) => run("git", args, { cwd });

/** The main Engine checkout (E:\Learning\Engine), also when this runs in a sandbox:worktree folder. */
export async function mainCheckout(): Promise<string> {
	const out = await git(ROOT, "worktree", "list", "--porcelain");
	const main = /^worktree (.+)$/m.exec(out)?.[1]?.trim();
	return main ? path.resolve(main) : ROOT;
}

/** Docker Desktop and the local Supabase are running (else a clear error with what to start). */
export async function checkLocalSupabase(): Promise<void> {
	try {
		await run("docker", ["info", "--format", "{{.ServerVersion}}"]);
	} catch {
		fail("Docker isn't running. Start Docker Desktop, then `npx supabase start` in Engine/.");
	}
	const env = sandboxEnv();
	const url = env.SUPABASE_URL?.trim();
	if (!url) fail("SUPABASE_URL is missing in .env.sandbox.");
	try {
		await fetch(`${url.replace(/\/+$/, "")}/rest/v1/`, { signal: AbortSignal.timeout(5000) });
	} catch {
		fail(`The local Supabase (${url}) isn't running. Start it with \`npx supabase start\` in Engine/.`);
	}
}

/** Something listens on 127.0.0.1:<port>. */
export async function portInUse(port: number): Promise<boolean> {
	const net = await import("node:net");
	return new Promise((resolve) => {
		const s = net.connect({ host: "127.0.0.1", port }, () => {
			s.destroy();
			resolve(true);
		});
		s.on("error", () => resolve(false));
		s.setTimeout(1000, () => {
			s.destroy();
			resolve(false);
		});
	});
}
