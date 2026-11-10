import { createServer } from "node:http";
import express from "express";
import { config } from "./config.ts";
import { attachWebSocket } from "./ws.ts";
import { listChatAgents } from "./vault/agents.ts";
import { buildNoteIndex } from "./vault/knowledge.ts";
import { jobRunner } from "./jobs/runner.ts";
import { uploadRoute } from "./uploadRoute.ts";
import { courseGraph } from "./graph/course.ts";
import { getSubject, listSubjects, resolveTopic } from "./graph/store.ts";
import { setTopicDone } from "./teaching/store.ts";
import { getSyncStatus, startVaultSync, stopVaultSync } from "./vault/sync.ts";
import * as spellcheck from "./spellcheck.ts";

const SPELLCHECK_MAX_CHARS = 20_000;

const app = express();
app.get("/api/health", (_req, res) => {
	res.json({ ok: true, vault: config.vaultPath, sync: getSyncStatus() });
});
app.get("/api/agents", (_req, res) => {
	res.json({ agents: listChatAgents() });
});
app.get("/api/jobs", async (_req, res) => {
	try {
		res.json(await jobRunner.overview());
	} catch (err) {
		res.status(500).json({ error: (err as Error).message });
	}
});
app.post("/api/upload", uploadRoute);

// Course graph (step 4): subjects for the selector, the graph, "Markera ej klar".
app.get("/api/subjects", async (_req, res) => {
	try {
		res.json({ subjects: (await listSubjects()).map((s) => ({ code: s.code, name: s.name })) });
	} catch (err) {
		res.status(500).json({ error: (err as Error).message });
	}
});
app.get("/api/course-graph", async (req, res) => {
	try {
		const subject = String(req.query.subject ?? "").trim();
		if (!subject) return void res.status(400).json({ error: "subject is required" });
		res.json(await courseGraph(subject));
	} catch (err) {
		res.status(500).json({ error: (err as Error).message });
	}
});
app.post("/api/topic-progress", express.json(), async (req, res) => {
	try {
		const { subject, topic, done } = (req.body ?? {}) as { subject?: string; topic?: string; done?: boolean };
		if (!subject || !topic || done !== false) return void res.status(400).json({ error: "Expected {subject, topic, done: false}" });
		const s = await getSubject(subject);
		const t = await resolveTopic(topic);
		await setTopicDone(s.id, t.id, false, null);
		res.json({ ok: true });
	} catch (err) {
		res.status(500).json({ error: (err as Error).message });
	}
});

// Swedish spellcheck via local LanguageTool (Thoughtbox + chat box).
app.get("/api/spellcheck/status", async (_req, res) => {
	res.json({ available: await spellcheck.isAvailable() });
});
app.post("/api/spellcheck", express.json(), async (req, res) => {
	const { text } = (req.body ?? {}) as { text?: unknown };
	if (typeof text !== "string") return void res.status(400).json({ error: "Expected {text}" });
	if (text.length > SPELLCHECK_MAX_CHARS) return void res.status(400).json({ error: `Text over ${SPELLCHECK_MAX_CHARS} chars` });
	const matches = await spellcheck.check(text);
	res.json(matches ? { available: true, matches } : { available: false });
});
app.post("/api/spellcheck/words", express.json(), (req, res) => {
	try {
		const { word } = (req.body ?? {}) as { word?: unknown };
		if (typeof word !== "string") return void res.status(400).json({ error: "Expected {word}" });
		spellcheck.addWord(word);
		res.json({ ok: true });
	} catch (err) {
		res.status(400).json({ error: (err as Error).message });
	}
});

const server = createServer(app);
attachWebSocket(server);

void spellcheck.ensureLanguageTool();
await startVaultSync();
buildNoteIndex();
await jobRunner.init();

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
