import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Engine root folder (parent of server/). */
export const ENGINE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export interface Config {
	supabaseUrl: string;
	supabaseServiceRoleKey: string;
	vaultPath: string;
	port: number;
	/** Local, gitignored folder for persistent pi chat sessions (D5: not synced). */
	sessionsDir: string;
	/** Deepgram key for voice dictation / Thoughtbox (optional: without it the mic shows an error). */
	deepgramApiKey: string | undefined;
	/** Folder with languagetool-server.jar (optional: without it the browser spellcheck is used). */
	languagetoolDir: string | undefined;
	/** Port of the local LanguageTool server (default 8081). */
	languagetoolPort: number;
	/** Port of the phone upload listener on the LAN (QR codes; default 5175, Plans/grader.md §2.4). */
	phonePort: number;
}

function loadConfig(): Config {
	const envFile = path.join(ENGINE_ROOT, ".env");
	if (!existsSync(envFile)) {
		throw new Error(`Missing ${envFile}. Copy .env.example to .env and fill it in.`);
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
		throw new Error(`Missing values in .env: ${missing.join(", ")}`);
	}
	if (!/^https:\/\/.+/.test(supabaseUrl)) {
		throw new Error("SUPABASE_URL must start with https://");
	}
	const port = Number(portRaw);
	if (!Number.isInteger(port) || port <= 0) {
		throw new Error(`PORT must be a positive integer, got "${portRaw}"`);
	}
	const ltPortRaw = process.env.LANGUAGETOOL_PORT?.trim() || "8081";
	const languagetoolPort = Number(ltPortRaw);
	if (!Number.isInteger(languagetoolPort) || languagetoolPort <= 0) {
		throw new Error(`LANGUAGETOOL_PORT must be a positive integer, got "${ltPortRaw}"`);
	}
	const phonePortRaw = process.env.PHONE_PORT?.trim() || "5175";
	const phonePort = Number(phonePortRaw);
	if (!Number.isInteger(phonePort) || phonePort <= 0) {
		throw new Error(`PHONE_PORT must be a positive integer, got "${phonePortRaw}"`);
	}
	if (phonePort === port) throw new Error(`PHONE_PORT (${phonePort}) must differ from PORT.`);
	const resolvedVault = path.resolve(vaultPath);
	if (!existsSync(path.join(resolvedVault, "Agent"))) {
		throw new Error(`VAULT_PATH "${resolvedVault}" does not contain an Agent/ folder`);
	}

	return {
		supabaseUrl,
		supabaseServiceRoleKey,
		vaultPath: resolvedVault,
		port,
		sessionsDir: path.join(ENGINE_ROOT, ".sessions"),
		deepgramApiKey: process.env.DEEPGRAM_API_KEY?.trim() || undefined,
		languagetoolDir: process.env.LANGUAGETOOL_DIR?.trim() || undefined,
		languagetoolPort,
		phonePort,
	};
}

export const config = loadConfig();
