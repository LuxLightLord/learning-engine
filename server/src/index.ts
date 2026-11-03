import { createServer } from "node:http";
import express from "express";
import { config } from "./config.ts";
import { attachWebSocket } from "./ws.ts";
import { listChatAgents } from "./vault/agents.ts";
import { buildNoteIndex } from "./vault/knowledge.ts";
import { getSyncStatus, startVaultSync, stopVaultSync } from "./vault/sync.ts";

const app = express();
app.get("/api/health", (_req, res) => {
	res.json({ ok: true, vault: config.vaultPath, sync: getSyncStatus() });
});
app.get("/api/agents", (_req, res) => {
	res.json({ agents: listChatAgents() });
});

const server = createServer(app);
attachWebSocket(server);

await startVaultSync();
buildNoteIndex();

server.listen(config.port, "127.0.0.1", () => {
	console.log(`[engine] server on http://127.0.0.1:${config.port} (vault: ${config.vaultPath})`);
});

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
	if (shuttingDown) return;
	shuttingDown = true;
	console.log(`[engine] ${signal}: flushing vault changes…`);
	server.close();
	try {
		await stopVaultSync();
	} finally {
		process.exit(0);
	}
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
