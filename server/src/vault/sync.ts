import { execFile, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { watch, type FSWatcher } from "chokidar";
import { config } from "../config.ts";

export type SyncState = "synced" | "pending" | "syncing" | "warning";
export interface SyncStatus {
	state: SyncState;
	message?: string;
}

const DEBOUNCE_MS = 60_000;
/** Always-on Engine (Plans/desktop-app-plan.md step 4): a pull every 5 min, plus one when a chat starts. */
const PULL_INTERVAL_MS = 5 * 60_000;
/** How long a chat start waits for its pull at most (it continues with the local copy after that). */
const PULL_WAIT_MS = 2_000;

let status: SyncStatus = { state: "syncing", message: "Pulling vault…" };
const listeners = new Set<(s: SyncStatus) => void>();
let debounceTimer: NodeJS.Timeout | undefined;
let watcher: FSWatcher | undefined;
/** Serializes all git operations. */
let queue: Promise<unknown> = Promise.resolve();

export function getSyncStatus(): SyncStatus {
	return status;
}

export function onSyncStatus(listener: (s: SyncStatus) => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

function setStatus(next: SyncStatus): void {
	status = next;
	const extra = next.message ? `: ${next.message}` : "";
	console.log(`[vault-sync] ${next.state}${extra}`);
	for (const l of listeners) l(next);
}

function git(...args: string[]): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile("git", args, { cwd: config.vaultPath, windowsHide: true }, (err, stdout, stderr) => {
			if (err) reject(new Error((stderr || stdout || err.message).trim()));
			else resolve(stdout);
		});
	});
}

function enqueue<T>(fn: () => Promise<T>): Promise<T> {
	const run = queue.then(fn, fn);
	queue = run.catch(() => undefined);
	return run;
}

async function isRebaseInProgress(): Promise<boolean> {
	const gitDir = (await git("rev-parse", "--git-dir")).trim();
	const abs = path.resolve(config.vaultPath, gitDir);
	return existsSync(path.join(abs, "rebase-merge")) || existsSync(path.join(abs, "rebase-apply"));
}

/** git pull --rebase; on failure aborts a half-done rebase so the vault stays usable. */
async function pullRebase(): Promise<void> {
	try {
		await git("pull", "--rebase", "--autostash");
	} catch (err) {
		if (await isRebaseInProgress().catch(() => false)) await git("rebase", "--abort").catch(() => undefined);
		throw err;
	}
}

async function hasLocalChanges(): Promise<boolean> {
	return (await git("status", "--porcelain")).trim().length > 0;
}

async function commitAndPush(): Promise<void> {
	setStatus({ state: "syncing", message: "Committing and pushing vault…" });
	try {
		await git("add", "-A");
		if (await hasLocalChanges()) {
			await git("commit", "-m", `auto-sync from ${os.hostname()} ${new Date().toISOString()}`);
		}
		try {
			await git("push");
		} catch {
			// Rejected (e.g. the other machine pushed first): pull --rebase and retry once.
			await pullRebase();
			await git("push");
		}
		pullWarning = false;
		setStatus({ state: debounceTimer ? "pending" : "synced" });
	} catch (err) {
		pullWarning = false;
		setStatus({ state: "warning", message: `Vault push failed: ${(err as Error).message}` });
	}
}

function scheduleCommit(): void {
	// A visible warning stays until the next sync attempt resolves it.
	if (status.state !== "warning" && status.state !== "pending") setStatus({ state: "pending" });
	clearTimeout(debounceTimer);
	debounceTimer = setTimeout(() => {
		debounceTimer = undefined;
		void enqueue(commitAndPush);
	}, DEBOUNCE_MS);
}

/** A pull brought new commits (the note index is rebuilt then). */
const pulledListeners = new Set<() => void>();
export function onVaultPulled(listener: () => void): () => void {
	pulledListeners.add(listener);
	return () => pulledListeners.delete(listener);
}

/** The current status is a warning from a failed pull (a successful pull clears it; a push warning stays). */
let pullWarning = false;

/** The vault is synced (not the sandbox) and the periodic pull runs. */
let pullTimer: NodeJS.Timeout | undefined;
/** The pull that is queued or running (a second request joins it). */
let pulling: Promise<void> | undefined;

/** pull --rebase through the queue; warns and continues with the local copy on failure. */
function pull(): Promise<void> {
	pulling ??= enqueue(async () => {
		try {
			// Sync (~30 ms): the pull's git process then starts before the caller blocks (index.ts loads app.ts meanwhile).
			const before = execFileSync("git", ["rev-parse", "HEAD"], { cwd: config.vaultPath, windowsHide: true, encoding: "utf8" }).trim();
			await pullRebase();
			const after = (await git("rev-parse", "HEAD")).trim();
			if (status.state === "syncing" || (status.state === "warning" && pullWarning)) {
				pullWarning = false;
				setStatus({ state: debounceTimer ? "pending" : "synced" });
			}
			if (after !== before) for (const l of pulledListeners) l();
		} catch (err) {
			// A push warning stays visible; it is resolved by the next push.
			if (status.state !== "warning" || pullWarning) {
				pullWarning = true;
				setStatus({ state: "warning", message: `Vault pull failed (continuing with local copy): ${(err as Error).message}` });
			}
		}
	}).finally(() => {
		pulling = undefined;
	});
	return pulling;
}

/**
 * A chat starts (ws.ts start/resume): pull now, but wait at most ~2 s (the pull continues in the background).
 * No-op in the sandbox (sync off).
 */
export async function pullNow(): Promise<void> {
	if (!pullTimer) return;
	let timer: NodeJS.Timeout | undefined;
	await Promise.race([pull(), new Promise<void>((resolve) => (timer = setTimeout(resolve, PULL_WAIT_MS)))]);
	clearTimeout(timer);
}

/** A watcher event: schedule a commit only when git sees real changes (a pull's own file writes don't count). */
let checkQueued = false;
function onVaultEvent(): void {
	if (checkQueued) return;
	checkQueued = true;
	void enqueue(async () => {
		checkQueued = false;
		if (await hasLocalChanges().catch(() => true)) scheduleCommit();
	});
}

/**
 * On start: watch the vault, then pull (warn and continue on failure) and sync edits made while the Engine was off.
 * Runs after the server listens (Plans/desktop-app-plan.md step 2); the status is "syncing" until the pull is done.
 */
export async function startVaultSync(): Promise<void> {
	const vault = config.vaultPath;
	const ignored = (p: string) => {
		const rel = path.relative(vault, p).replace(/\\/g, "/");
		return (
			rel === ".git" ||
			rel.startsWith(".git/") ||
			rel.startsWith(".trash") ||
			rel.startsWith(".obsidian/cache") ||
			/^\.obsidian\/workspace.*\.json$/.test(rel)
		);
	};
	watcher = watch(vault, { ignored, ignoreInitial: true, awaitWriteFinish: { stabilityThreshold: 500 } });
	watcher.on("all", onVaultEvent);

	pullTimer = setInterval(() => void pull(), PULL_INTERVAL_MS);
	pullTimer.unref();
	await pull();
	// Edits made while the Engine was off get synced too.
	onVaultEvent();
}

/** Sandbox mode (Plans/sandbox-plan.md): no pull, no watcher, no commit or push; the status says so. */
export function disableVaultSync(): void {
	setStatus({ state: "synced", message: "Sandbox: sync av" });
}

/** On shutdown: flush pending changes immediately. */
export async function stopVaultSync(): Promise<void> {
	clearInterval(pullTimer);
	await watcher?.close();
	if (debounceTimer) {
		clearTimeout(debounceTimer);
		debounceTimer = undefined;
		await enqueue(commitAndPush);
	} else {
		await queue;
	}
}
