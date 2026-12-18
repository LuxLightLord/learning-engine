import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

/** Engine root folder (parent of server/). */
export const ENGINE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Sandbox mode (Archive/sandbox-plan.md): ENGINE_ENV=sandbox reads .env.sandbox instead of .env. */
export const IS_SANDBOX = process.env.ENGINE_ENV === "sandbox";
/** The env file of this mode. */
export const ENV_FILE = path.join(ENGINE_ROOT, IS_SANDBOX ? ".env.sandbox" : ".env");

export interface Config {
	/** Sandbox mode: local Supabase, the vault clone, no vault sync (Archive/sandbox-plan.md). */
	sandbox: boolean;
	supabaseUrl: string;
	supabaseServiceRoleKey: string;
	vaultPath: string;
	port: number;
	/** Local, gitignored folder for persistent pi chat sessions (D5: not synced). */
	sessionsDir: string;
	/** Port of the phone upload listener on the LAN (QR codes; default 5175, Archive/grader.md §2.4). */
	phonePort: number;
	/**
	 * prod: the Engine also serves the built web (web/dist) on webPort, with /api and /ws. dev: Vite serves the web on
	 * webPort and proxies to port (npm run dev). Set by the tray (WEB_MODE); default dev (Archive/desktop-app-plan.md step 3).
	 */
	webMode: "prod" | "dev";
	/** The web address's port (WEB_PORT; default 5173, the sandbox 5183): the same in both modes. */
	webPort: number;
}

/** http(s)://127.0.0.1… or http(s)://localhost… */
export const isLocalUrl = (url: string): boolean => /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(url);

/** Same folder (Windows paths are case-insensitive). */
const samePath = (a: string, b: string): boolean => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

/**
 * The real Engine's .env (for the sandbox guards): in ENGINE_ROOT, else in the main checkout when this is a git
 * worktree (sandbox:worktree). undefined when none is found.
 */
export function realEnvFile(): string | undefined {
	const own = path.join(ENGINE_ROOT, ".env");
	if (existsSync(own)) return own;
	try {
		const out = execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: ENGINE_ROOT, encoding: "utf8", windowsHide: true });
		const main = /^worktree (.+)$/m.exec(out)?.[1]?.trim();
		if (main) {
			const file = path.join(main, ".env");
			if (existsSync(file)) return file;
		}
	} catch {
		// not a git checkout
	}
	return undefined;
}

/** Values of the real .env without loading them into process.env. */
export function readRealEnv(): Record<string, string | undefined> | undefined {
	const file = realEnvFile();
	return file ? parseEnv(readFileSync(file, "utf8")) : undefined;
}

function loadConfig(): Config {
	const envFile = ENV_FILE;
	const envName = path.basename(envFile);
	if (!existsSync(envFile)) {
		throw new Error(`Missing ${envFile}. Copy ${envName}.example to ${envName} and fill it in.`);
	}
	process.loadEnvFile(envFile);

	const missing: string[] = [];
	const get = (key: string): string => {
		const value = process.env[key]?.trim();
		if (!value) missing.push(key);
		return value ?? "";
	};

	const supabaseUrl = get("SUPABASE_URL");
	const supabaseServiceRoleKey = get("SUPABASE_SERVICE_ROLE_KEY");
	const vaultPath = get("VAULT_PATH");
	const portRaw = get("PORT");

	if (missing.length > 0) {
		throw new Error(`Missing values in ${envName}: ${missing.join(", ")}`);
	}
	if (IS_SANDBOX) {
		// Guard: the sandbox never talks to the real (cloud) database.
		if (!isLocalUrl(supabaseUrl)) {
			throw new Error(`SANDBOX: SUPABASE_URL must be the local Supabase (http://127.0.0.1:… or http://localhost:…), got "${supabaseUrl}". Refusing to start.`);
		}
	} else if (!/^https:\/\/.+/.test(supabaseUrl)) {
		throw new Error("SUPABASE_URL must start with https://");
	}
	const port = Number(portRaw);
	if (!Number.isInteger(port) || port <= 0) {
		throw new Error(`PORT must be a positive integer, got "${portRaw}"`);
	}
	const phonePortRaw = process.env.PHONE_PORT?.trim() || "5175";
	const phonePort = Number(phonePortRaw);
	if (!Number.isInteger(phonePort) || phonePort <= 0) {
		throw new Error(`PHONE_PORT must be a positive integer, got "${phonePortRaw}"`);
	}
	if (phonePort === port) throw new Error(`PHONE_PORT (${phonePort}) must differ from PORT.`);
	const webMode = process.env.WEB_MODE?.trim() || "dev";
	if (webMode !== "prod" && webMode !== "dev") throw new Error(`WEB_MODE must be prod or dev, got "${webMode}"`);
	const webPortRaw = process.env.WEB_PORT?.trim() || "5173";
	const webPort = Number(webPortRaw);
	if (!Number.isInteger(webPort) || webPort <= 0) throw new Error(`WEB_PORT must be a positive integer, got "${webPortRaw}"`);
	if (webPort === port || webPort === phonePort) throw new Error(`WEB_PORT (${webPort}) must differ from PORT and PHONE_PORT.`);
	const resolvedVault = path.resolve(vaultPath);
	if (IS_SANDBOX) {
		// Guard: the sandbox never uses the real vault (its tools write notes and uploads into the vault).
		const real = readRealEnv();
		if (!real) throw new Error("SANDBOX: can't find the real .env to check VAULT_PATH against. Refusing to start.");
		const realVault = real.VAULT_PATH?.trim();
		if (!realVault) throw new Error("SANDBOX: the real .env has no VAULT_PATH to check against. Refusing to start.");
		if (samePath(resolvedVault, realVault)) {
			throw new Error(`SANDBOX: VAULT_PATH "${resolvedVault}" is the real vault. Use the sandbox clone (E:\\Learning\\Sandbox\\vault). Refusing to start.`);
		}
	}
	if (!existsSync(path.join(resolvedVault, "Agent"))) {
		throw new Error(`VAULT_PATH "${resolvedVault}" does not contain an Agent/ folder`);
	}

	return {
		sandbox: IS_SANDBOX,
		supabaseUrl,
		supabaseServiceRoleKey,
		vaultPath: resolvedVault,
		port,
		sessionsDir: path.join(ENGINE_ROOT, IS_SANDBOX ? ".sessions-sandbox" : ".sessions"),
		phonePort,
		webMode,
		webPort,
	};
}

export const config = loadConfig();
