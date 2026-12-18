/**
 * The Engine's light bootstrap (Archive/desktop-app-plan.md step 2): health, shutdown and (step 3) the built web listen
 * right away; the heavy app (app.ts: the pi SDK, routes, jobs, …) is loaded after listen and then mounted. Until then
 * /api/* answers 503 {starting: true} and WebSocket upgrades are held.
 */
import { existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import path from "node:path";
import type { Duplex } from "node:stream";
import express from "express";
import { config, ENGINE_ROOT } from "./config.ts";
import { disableVaultSync, getSyncStatus, startVaultSync, stopVaultSync } from "./vault/sync.ts";
import type { EngineApp } from "./app.ts";
import { fingerprint } from "../../scripts/code-fingerprint.mjs";

const startedAt = new Date().toISOString();
/**
 * The code this Engine runs (the tray's "Kod ändrad", Archive/desktop-app-plan.md step 6): fingerprints of the server
 * code at start, and of the web: in prod the build it serves (web/dist/.build-stamp), in dev the files at start.
 */
const buildStamp = path.join(ENGINE_ROOT, "web", "dist", ".build-stamp");
const codeVersion = {
	server: fingerprint("server"),
	web: config.webMode === "prod" ? (existsSync(buildStamp) ? readFileSync(buildStamp, "utf8").trim() : "") : fingerprint("web"),
};
/** The heavy app once it is mounted. */
let engine: EngineApp | undefined;

/** From this machine only (the server listens on 127.0.0.1; checked anyway). */
const isLocal = (req: express.Request) => {
	const ip = req.socket.remoteAddress ?? "";
	return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
};

const app = express();
app.get("/api/health", (_req, res) => {
	res.json({
		ok: true,
		ready: !!engine,
		pid: process.pid,
		startedAt,
		webMode: config.webMode,
		codeVersion,
		vault: config.vaultPath,
		sync: getSyncStatus(),
		sandbox: config.sandbox,
	});
});
// A proper shutdown from outside (the tray's Stop/Restart/Quit, Archive/desktop-app-plan.md step 1): same as Ctrl+C.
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
function onUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
	if (engine) return engine.upgrade(req, socket, head);
	heldUpgrades.push([req, socket, head]);
	socket.on("close", () => {
		const i = heldUpgrades.findIndex(([, s]) => s === socket);
		if (i >= 0) heldUpgrades.splice(i, 1);
	});
}
const server = createServer(app);
server.on("upgrade", onUpgrade);

/**
 * Production mode (WEB_MODE=prod, Archive/desktop-app-plan.md step 3): the Engine also serves the built web on WEB_PORT,
 * with /api and /ws on the same port. Client routes (/memorera, /playground) get index.html.
 */
let webServer: Server | undefined;
if (config.webMode === "prod") {
	const dist = path.join(ENGINE_ROOT, "web", "dist");
	const indexHtml = path.join(dist, "index.html");
	if (!existsSync(indexHtml)) console.error(`[engine] WEB_MODE=prod but ${indexHtml} is missing: run npm run web:build-if-changed.`);
	const web = express();
	web.use(app);
	// The sandbox's PWA is the orange "Learning Engine SANDBOX" (step 5; vite.config.ts does the same in dev mode).
	if (config.sandbox) {
		web.use((req, _res, next) => {
			if (req.url === "/manifest.webmanifest") req.url = "/manifest-sandbox.webmanifest";
			else if (req.url === "/icon-192.png") req.url = "/icon-sandbox-192.png";
			next();
		});
	}
	// Hashed assets are cached; index.html is always revalidated (a rebuild shows on the next load).
	web.use(express.static(dist, { index: false, setHeaders: (res, file) => res.setHeader("Cache-Control", file.includes(`${path.sep}assets${path.sep}`) ? "public, max-age=31536000, immutable" : "no-cache") }));
	// Client routes only: no /api/, no file extension (a missing asset stays a 404).
	web.get(/^(?!\/api\/)[^.]*$/, (_req, res) => {
		if (!existsSync(indexHtml)) return void res.status(503).type("text/plain").send("web/dist saknas: kör npm run web:build-if-changed i Engine/.");
		res.setHeader("Cache-Control", "no-cache");
		res.sendFile(indexHtml);
	});
	webServer = createServer(web);
	webServer.on("upgrade", onUpgrade);
}

let shuttingDown = false;
async function shutdown(signal: string, code = 0): Promise<void> {
	if (shuttingDown) return;
	shuttingDown = true;
	console.log(`[engine] ${signal}: flushing vault changes…`);
	server.close();
	webServer?.close();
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

const listen = (srv: Server, port: number) =>
	new Promise<void>((resolve, reject) => {
		srv.once("error", reject);
		srv.listen(port, "127.0.0.1", () => resolve());
	});
await listen(server, config.port);
if (webServer) await listen(webServer, config.webPort);
console.log(
	`[engine] ${config.sandbox ? "SANDBOX " : ""}server on http://127.0.0.1:${config.port}${webServer ? `, web on http://127.0.0.1:${config.webPort}` : ""} (vault: ${config.vaultPath}) after ${Math.round(performance.now())} ms`,
);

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
