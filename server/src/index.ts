/**
 * The Engine's light bootstrap (Plans/desktop-app-plan.md step 2): health, shutdown and (step 3) the built web listen
 * right away; the heavy app (app.ts: the pi SDK, routes, jobs, …) is loaded after listen and then mounted. Until then
 * /api/* answers 503 {starting: true} and WebSocket upgrades are held.
 */
import { createServer, type IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import express from "express";
import { config } from "./config.ts";
import { disableVaultSync, getSyncStatus, startVaultSync, stopVaultSync } from "./vault/sync.ts";
import type { EngineApp } from "./app.ts";

const startedAt = new Date().toISOString();
/** The heavy app once it is mounted. */
let engine: EngineApp | undefined;

/** From this machine only (the server listens on 127.0.0.1; checked anyway). */
const isLocal = (req: express.Request) => {
	const ip = req.socket.remoteAddress ?? "";
	return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
};

const app = express();
app.get("/api/health", (_req, res) => {
	res.json({ ok: true, ready: !!engine, pid: process.pid, startedAt, vault: config.vaultPath, sync: getSyncStatus(), sandbox: config.sandbox });
});
// A proper shutdown from outside (the tray's Stop/Restart/Quit, Plans/desktop-app-plan.md step 1): same as Ctrl+C.
app.post("/api/shutdown", (req, res) => {
	if (!isLocal(req)) return void res.status(403).json({ error: "Shutdown is local only." });
	if (req.get("X-Engine-Shutdown") !== "1") return void res.status(400).json({ error: "Missing header X-Engine-Shutdown: 1" });
	res.json({ ok: true });
	res.on("finish", () => void shutdown("POST /api/shutdown"));
});
// Not mounted at "/api" (that would strip the prefix the app's routes include).
app.use((req, res, next) => {
	if (engine) return engine.api(req, res, next);
	if (req.path.startsWith("/api/")) return void res.status(503).json({ starting: true });
	next();
});

/** WebSocket upgrades that arrived before the app was ready. */
const heldUpgrades: [IncomingMessage, Duplex, Buffer][] = [];
const server = createServer(app);
server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
	if (engine) return engine.upgrade(req, socket, head);
	heldUpgrades.push([req, socket, head]);
	socket.on("close", () => {
		const i = heldUpgrades.findIndex(([, s]) => s === socket);
		if (i >= 0) heldUpgrades.splice(i, 1);
	});
});

let shuttingDown = false;
async function shutdown(signal: string, code = 0): Promise<void> {
	if (shuttingDown) return;
	shuttingDown = true;
	console.log(`[engine] ${signal}: flushing vault changes…`);
	server.close();
	engine?.flush();
	try {
		await stopVaultSync();
	} finally {
		process.exit(code);
	}
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
// Windows: the console window was closed (X). Windows ends the process a few seconds later regardless.
process.on("SIGHUP", () => void shutdown("SIGHUP"));

await new Promise<void>((resolve, reject) => {
	server.once("error", reject);
	server.listen(config.port, "127.0.0.1", () => resolve());
});
console.log(`[engine] ${config.sandbox ? "SANDBOX " : ""}server on http://127.0.0.1:${config.port} (vault: ${config.vaultPath}) after ${Math.round(performance.now())} ms`);

// Sandbox: the vault clone is never synced (the job queue starts paused in both modes). Otherwise the pull runs in
// the background while the app loads (the status says "syncing" until it is done).
if (config.sandbox) disableVaultSync();
else void startVaultSync().catch((err) => console.error(`[vault-sync] start failed: ${(err as Error).message}`));
// One turn of the event loop so the pull's git process is running before the import blocks the thread (~4 s).
await new Promise((resolve) => setImmediate(resolve));

try {
	const { createApp } = await import("./app.ts");
	engine = createApp();
} catch (err) {
	console.error("[engine] loading the app failed:", err);
	await shutdown("load error", 1);
}
for (const [req, socket, head] of heldUpgrades.splice(0)) if (!socket.destroyed) engine!.upgrade(req, socket, head);
console.log(`[engine] ready in ${Math.round(performance.now())} ms`);
