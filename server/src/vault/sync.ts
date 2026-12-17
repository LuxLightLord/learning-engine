import { execFile } from "node:child_process";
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
		setStatus({ state: debounceTimer ? "pending" : "synced" });
	} catch (err) {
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

/** On start: pull (warn and continue on failure), then watch the vault for changes. */
export async function startVaultSync(): Promise<void> {
	await enqueue(async () => {
		try {
			await pullRebase();
			setStatus({ state: "synced" });
		} catch (err) {
			setStatus({ state: "warning", message: `Vault pull failed (continuing with local copy): ${(err as Error).message}` });
		}
	});

	// Edits made while the Engine was off get synced too.
	if (await hasLocalChanges().catch(() => false)) scheduleCommit();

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
	watcher.on("all", () => scheduleCommit());
}

/** Sandbox mode (Plans/sandbox-plan.md): no pull, no watcher, no commit or push; the status says so. */
export function disableVaultSync(): void {
	setStatus({ state: "synced", message: "Sandbox: sync av" });
}

/** On shutdown: flush pending changes immediately. */
export async function stopVaultSync(): Promise<void> {
	await watcher?.close();
	if (debounceTimer) {
		clearTimeout(debounceTimer);
		debounceTimer = undefined;
		await enqueue(commitAndPush);
	} else {
		await queue;
	}
}
