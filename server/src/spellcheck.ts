/**
 * Swedish spellcheck via a local LanguageTool server (official Java standalone). The Engine starts it if it
 * isn't running (detached, keeps running until reboot) and proxies checks to it. Only spelling + grammar
 * matches are returned; words in the personal word list (languagetool-words.txt) are never flagged.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { config, ENGINE_ROOT } from "./config.ts";

export type SpellKind = "spelling" | "grammar";

export interface SpellMatch {
	offset: number;
	length: number;
	message: string;
	replacements: string[];
	kind: SpellKind;
	ruleId: string;
}

const base = () => `http://127.0.0.1:${config.languagetoolPort}`;
const JAR = "languagetool-server.jar";
const CHECK_TIMEOUT_MS = 5000;
const MAX_REPLACEMENTS = 3;

/** L4 (updated 2026-11-10): Swedish reports all its XML rules as "uncategorized". */
const KIND_BY_ISSUE_TYPE: Record<string, SpellKind> = {
	misspelling: "spelling",
	grammar: "grammar",
	duplication: "grammar",
	uncategorized: "grammar",
};

/** Does LanguageTool answer? */
export async function isAvailable(timeoutMs = 1000): Promise<boolean> {
	try {
		const res = await fetch(`${base()}/v2/languages`, { signal: AbortSignal.timeout(timeoutMs) });
		return res.ok;
	} catch {
		return false;
	}
}

/**
 * Launcher hop (runs in its own short-lived node process): starts java detached with its output appended
 * to server.log, then exits. The orphaned java isn't part of the Engine's process tree, so tree-kills
 * (Ctrl+C via concurrently, taskkill /T) don't reach it (S4). argv: dir, port, jar.
 */
const LAUNCHER = `
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const [dir, port, jar] = process.argv.slice(1);
const logFile = path.join(dir, "server.log");
const log = fs.openSync(logFile, "a");
const child = spawn("java", ["-cp", jar, "org.languagetool.server.HTTPServer", "--port", port], {
	cwd: dir, detached: true, windowsHide: true, stdio: ["ignore", log, log],
});
child.on("error", (err) => { fs.appendFileSync(logFile, "[engine launcher] " + err.message + "\\n"); process.exit(1); });
child.on("spawn", () => { child.unref(); process.exit(0); });
`;

/** Called once at startup (not awaited, never throws): starts LanguageTool if it isn't running (S4). */
export async function ensureLanguageTool(): Promise<void> {
	try {
		if (await isAvailable()) return;
		const dir = config.languagetoolDir;
		if (!dir || !existsSync(path.join(dir, JAR))) {
			console.log("[spellcheck] not configured");
			return;
		}
		const child = spawn(process.execPath, ["-e", LAUNCHER, dir, String(config.languagetoolPort), JAR], {
			detached: true,
			windowsHide: true,
			stdio: "ignore",
		});
		child.on("error", (err) => console.log(`[spellcheck] not reachable (${err.message})`));
		child.unref();
		console.log("[spellcheck] started LanguageTool");
	} catch (err) {
		console.log(`[spellcheck] not reachable (${(err as Error).message})`);
	}
}

// ---------- word list (L3) ----------

const WORDS_FILE = path.join(ENGINE_ROOT, "languagetool-words.txt");
let words: Set<string> | undefined;
const norm = (w: string) => w.toLocaleLowerCase("sv");

function loadWords(): Set<string> {
	if (!words) {
		const raw = existsSync(WORDS_FILE) ? readFileSync(WORDS_FILE, "utf8") : "";
		words = new Set(raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
	}
	return words;
}

const inWordList = (w: string): boolean => {
	const n = norm(w);
	for (const x of loadWords()) if (norm(x) === n) return true;
	return false;
};

/** Adds a word (trimmed, no whitespace) to the word list, deduped case-insensitively, saved sorted. */
export function addWord(raw: string): void {
	const w = raw.trim();
	if (!w || /\s/.test(w)) throw new Error("Expected a single word");
	if (inWordList(w)) return;
	const set = loadWords();
	set.add(w);
	const sorted = [...set].sort((a, b) => a.localeCompare(b, "sv"));
	writeFileSync(WORDS_FILE, sorted.join("\n") + "\n", "utf8");
}

// ---------- check ----------

interface LtMatch {
	offset: number;
	length: number;
	message: string;
	replacements: { value: string }[];
	rule: { id: string; issueType?: string };
}

/** Checks Swedish text. Returns undefined if LanguageTool doesn't answer. */
export async function check(text: string): Promise<SpellMatch[] | undefined> {
	let body: { matches: LtMatch[] };
	try {
		const res = await fetch(`${base()}/v2/check`, {
			method: "POST",
			body: new URLSearchParams({ language: "sv", text }),
			signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
		});
		if (!res.ok) return undefined;
		body = (await res.json()) as { matches: LtMatch[] };
	} catch {
		return undefined;
	}
	const out: SpellMatch[] = [];
	for (const m of body.matches ?? []) {
		const kind = KIND_BY_ISSUE_TYPE[m.rule.issueType ?? ""];
		if (!kind) continue;
		if (kind === "spelling" && inWordList(text.slice(m.offset, m.offset + m.length))) continue;
		out.push({
			offset: m.offset,
			length: m.length,
			message: m.message,
			replacements: m.replacements.slice(0, MAX_REPLACEMENTS).map((r) => r.value),
			kind,
			ruleId: m.rule.id,
		});
	}
	return out;
}
