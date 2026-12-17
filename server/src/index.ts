import { createServer } from "node:http";
import express from "express";
import { config } from "./config.ts";
import { attachWebSocket, chatDeleted } from "./ws.ts";
import * as chats from "./chats/store.ts";
import { listChatAgents } from "./vault/agents.ts";
import { buildNoteIndex } from "./vault/knowledge.ts";
import { jobRunner } from "./jobs/runner.ts";
import { uploadRoute } from "./uploadRoute.ts";
import { courseGraph } from "./graph/course.ts";
import { getSubject, listSubjects, resolveTopic } from "./graph/store.ts";
import { setTopicDone } from "./teaching/store.ts";
import { disableVaultSync, getSyncStatus, startVaultSync, stopVaultSync } from "./vault/sync.ts";
import { createMock, getExam, getMockRun, mockPanel, mockState, mockTimer } from "./grading/store.ts";
import { getDocument } from "./graph/store.ts";
import { vaultAbs } from "./documents/material.ts";
import { pdfPageCount, renderPdfPage } from "./documents/pdf.ts";
import { startPhoneListener } from "./phone.ts";
import { ToolError } from "./tools/util.ts";
import { applyReview, checkCard, createGroup, deleteGroup, memorizeFilters, memorizeOverview, memorizeState, pauseCard, putSettings, renameGroup, setCardGroups, unpauseAll } from "./memorize/store.ts";
import { startOptimizer } from "./memorize/optimize.ts";
import { emitPauseChanged } from "./pause.ts";
import { PuppetReplyError, reply as puppetReply, waitForRequest } from "./sandbox/puppet.ts";

const startedAt = new Date().toISOString();

/** From this machine only (the server listens on 127.0.0.1; checked anyway). */
const isLocal = (req: express.Request) => {
	const ip = req.socket.remoteAddress ?? "";
	return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
};

const app = express();
app.get("/api/health", (_req, res) => {
	res.json({ ok: true, ready: true, pid: process.pid, startedAt, vault: config.vaultPath, sync: getSyncStatus(), sandbox: config.sandbox });
});
// A proper shutdown from outside (the tray's Stop/Restart/Quit, Plans/desktop-app-plan.md step 1): same as Ctrl+C.
app.post("/api/shutdown", (req, res) => {
	if (!isLocal(req)) return void res.status(403).json({ error: "Shutdown is local only." });
	if (req.get("X-Engine-Shutdown") !== "1") return void res.status(400).json({ error: "Missing header X-Engine-Shutdown: 1" });
	res.json({ ok: true });
	res.on("finish", () => void shutdown("POST /api/shutdown"));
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

// Saved chats (Chattar panel).
app.get("/api/chats", (req, res) => {
	try {
		const agent = typeof req.query.agent === "string" && req.query.agent ? req.query.agent : undefined;
		const q = typeof req.query.q === "string" ? req.query.q : undefined;
		res.json({ chats: chats.listChats({ agent, q }) });
	} catch (err) {
		res.status(500).json({ error: (err as Error).message });
	}
});
app.delete("/api/chats/:id", (req, res) => {
	try {
		chatDeleted(req.params.id);
		if (!chats.deleteChat(req.params.id)) return void res.status(404).json({ error: "Unknown chat" });
		res.status(204).end();
	} catch (err) {
		res.status(500).json({ error: (err as Error).message });
	}
});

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

// Grader (Plans/grader.md): Provtenta panel, mock creation, mock timer, exam figure pages.
const errStatus = (err: unknown) => (err instanceof ToolError ? 400 : 500);
app.get("/api/mock", async (req, res) => {
	try {
		const subject = String(req.query.subject ?? "").trim();
		if (!subject) return void res.status(400).json({ error: "subject is required" });
		res.json(await mockPanel(subject));
	} catch (err) {
		res.status(errStatus(err)).json({ error: (err as Error).message });
	}
});
app.post("/api/mock", express.json(), async (req, res) => {
	try {
		const b = (req.body ?? {}) as { subject?: unknown; exam_id?: unknown; problem_numbers?: unknown; exam_length_s?: unknown };
		const numbers = b.problem_numbers === null ? null : Array.isArray(b.problem_numbers) && b.problem_numbers.every((n) => Number.isInteger(n)) ? (b.problem_numbers as number[]) : undefined;
		if (typeof b.subject !== "string" || typeof b.exam_id !== "string" || numbers === undefined || typeof b.exam_length_s !== "number") {
			return void res.status(400).json({ error: "Expected {subject, exam_id, problem_numbers: number[] | null, exam_length_s}" });
		}
		const run = await createMock({ subject: b.subject, exam_id: b.exam_id, problem_numbers: numbers, exam_length_s: b.exam_length_s });
		res.json({ id: run.id });
	} catch (err) {
		res.status(errStatus(err)).json({ error: (err as Error).message });
	}
});
app.get("/api/mock/:id", async (req, res) => {
	try {
		res.json(mockState(await getMockRun(req.params.id)));
	} catch (err) {
		res.status(errStatus(err)).json({ error: (err as Error).message });
	}
});
app.post("/api/mock/:id/timer", express.json(), async (req, res) => {
	try {
		const action = (req.body as { action?: unknown } | undefined)?.action;
		if (action !== "start" && action !== "pause" && action !== "end") return void res.status(400).json({ error: "Expected {action: start | pause | end}" });
		res.json(await mockTimer(req.params.id, action));
	} catch (err) {
		res.status(errStatus(err)).json({ error: (err as Error).message });
	}
});
app.get("/api/exam-page", async (req, res) => {
	try {
		const exam = await getExam(String(req.query.exam_id ?? ""));
		const page = Number(req.query.page);
		const doc = await getDocument(exam.document_id);
		if (!doc.material_path || !/\.pdf$/i.test(doc.material_path)) return void res.status(404).json({ error: "The exam has no PDF." });
		const abs = vaultAbs(doc.material_path);
		if (!Number.isInteger(page) || page < 1 || page > pdfPageCount(abs)) return void res.status(400).json({ error: "Invalid page." });
		res.type("png").set("Cache-Control", "max-age=3600").send(renderPdfPage(abs, page));
	} catch (err) {
		res.status(errStatus(err)).json({ error: (err as Error).message });
	}
});

// Memorera (Plans/memorera.md §5.1): page state, reviews, SymPy checks, pauses, settings, overview, filters.
app.get("/api/memorize/state", async (req, res) => {
	try {
		const current = typeof req.query.current === "string" && req.query.current ? req.query.current : undefined;
		res.json(await memorizeState(current));
	} catch (err) {
		res.status(errStatus(err)).json({ error: (err as Error).message });
	}
});
app.post("/api/memorize/review", express.json(), async (req, res) => {
	try {
		const b = (req.body ?? {}) as { card_id?: unknown; rating?: unknown; answer?: unknown; auto_result?: unknown; graded_problem_id?: unknown };
		if (typeof b.card_id !== "string" || typeof b.rating !== "number") return void res.status(400).json({ error: "Expected {card_id, rating, answer?, auto_result?, graded_problem_id?}" });
		await applyReview({
			card_id: b.card_id,
			rating: b.rating,
			answer: typeof b.answer === "string" ? b.answer : null,
			auto_result: typeof b.auto_result === "string" ? (b.auto_result as never) : null,
			graded_problem_id: typeof b.graded_problem_id === "string" ? b.graded_problem_id : null,
		});
		emitPauseChanged();
		res.json(await memorizeState());
	} catch (err) {
		res.status(errStatus(err)).json({ error: (err as Error).message });
	}
});
app.post("/api/memorize/check", express.json(), async (req, res) => {
	try {
		const b = (req.body ?? {}) as { card_id?: unknown; answers?: unknown };
		if (typeof b.card_id !== "string" || !Array.isArray(b.answers) || !b.answers.every((a) => a === null || typeof a === "string")) {
			return void res.status(400).json({ error: "Expected {card_id, answers: (string | null)[]}" });
		}
		res.json(await checkCard(b.card_id, b.answers as (string | null)[]));
	} catch (err) {
		res.status(errStatus(err)).json({ error: (err as Error).message });
	}
});
app.post("/api/memorize/pause", express.json(), async (req, res) => {
	try {
		const b = (req.body ?? {}) as { card_id?: unknown; all?: unknown };
		if (typeof b.card_id === "string") await pauseCard(b.card_id);
		else if (b.all === false) await unpauseAll();
		else return void res.status(400).json({ error: "Expected {card_id} (pause till tomorrow) or {all: false} (end all pauses)" });
		res.json(await memorizeState());
	} catch (err) {
		res.status(errStatus(err)).json({ error: (err as Error).message });
	}
});
app.put("/api/memorize/settings", express.json(), async (req, res) => {
	try {
		await putSettings((req.body ?? {}) as never);
		res.json(await memorizeState());
	} catch (err) {
		res.status(errStatus(err)).json({ error: (err as Error).message });
	}
});
app.get("/api/memorize/overview", async (req, res) => {
	try {
		const h = Number(req.query.horizon ?? 14);
		if (![7, 14, 30].includes(h)) return void res.status(400).json({ error: "horizon must be 7, 14 or 30" });
		res.json(await memorizeOverview(h));
	} catch (err) {
		res.status(errStatus(err)).json({ error: (err as Error).message });
	}
});
app.get("/api/memorize/filters", async (_req, res) => {
	try {
		res.json(await memorizeFilters());
	} catch (err) {
		res.status(errStatus(err)).json({ error: (err as Error).message });
	}
});
// Card groups (Plans/card-groups.md); the group list comes with GET /api/memorize/filters.
app.post("/api/memorize/groups", express.json(), async (req, res) => {
	try {
		const b = (req.body ?? {}) as { name?: unknown };
		if (typeof b.name !== "string") return void res.status(400).json({ error: "Expected {name}" });
		res.json(await createGroup(b.name));
	} catch (err) {
		res.status(errStatus(err)).json({ error: (err as Error).message });
	}
});
app.patch("/api/memorize/groups/:id", express.json(), async (req, res) => {
	try {
		const b = (req.body ?? {}) as { name?: unknown };
		if (typeof b.name !== "string") return void res.status(400).json({ error: "Expected {name}" });
		res.json(await renameGroup(req.params.id, b.name));
	} catch (err) {
		res.status(errStatus(err)).json({ error: (err as Error).message });
	}
});
app.delete("/api/memorize/groups/:id", async (req, res) => {
	try {
		await deleteGroup(req.params.id);
		const current = typeof req.query.current === "string" && req.query.current ? req.query.current : undefined;
		res.json(await memorizeState(current));
	} catch (err) {
		res.status(errStatus(err)).json({ error: (err as Error).message });
	}
});
app.put("/api/memorize/card-groups", express.json(), async (req, res) => {
	try {
		const b = (req.body ?? {}) as { card_id?: unknown; group_ids?: unknown };
		if (typeof b.card_id !== "string" || !Array.isArray(b.group_ids) || !b.group_ids.every((g) => typeof g === "string")) {
			return void res.status(400).json({ error: "Expected {card_id, group_ids: string[]}" });
		}
		await setCardGroups(b.card_id, b.group_ids as string[]);
		res.json(await memorizeState(b.card_id));
	} catch (err) {
		res.status(errStatus(err)).json({ error: (err as Error).message });
	}
});

// Sandbox only (Plans/sandbox-plan.md step 3): the puppet's long-poll and reply, from this machine only.
if (config.sandbox) {
	const localOnly = (req: express.Request, res: express.Response, next: express.NextFunction) => {
		const ip = req.socket.remoteAddress ?? "";
		if (ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1") return next();
		res.status(403).json({ error: "The puppet endpoints are local only." });
	};
	app.get("/api/puppet/wait", localOnly, async (req, res) => {
		const r = await waitForRequest((fn) => res.on("close", fn));
		if (res.headersSent || res.writableEnded || res.destroyed) return;
		if (r) res.json(r);
		else res.status(204).end();
	});
	app.post("/api/puppet/reply", localOnly, express.json({ limit: "5mb" }), (req, res) => {
		try {
			res.json(puppetReply(req.body));
		} catch (err) {
			res.status(err instanceof PuppetReplyError ? 400 : 500).json({ error: (err as Error).message });
		}
	});
}

const server = createServer(app);
attachWebSocket(server);

// Sandbox: the vault clone is never synced (the job queue starts paused in both modes).
if (config.sandbox) disableVaultSync();
else await startVaultSync();
buildNoteIndex();
await jobRunner.init();

startPhoneListener();
startOptimizer();

server.listen(config.port, "127.0.0.1", () => {
	console.log(`[engine] ${config.sandbox ? "SANDBOX " : ""}server on http://127.0.0.1:${config.port} (vault: ${config.vaultPath})`);
});

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
	if (shuttingDown) return;
	shuttingDown = true;
	console.log(`[engine] ${signal}: flushing vault changes…`);
	server.close();
	chats.flushAll();
	try {
		await stopVaultSync();
	} finally {
		process.exit(0);
	}
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
// Windows: the console window was closed (X). Windows ends the process a few seconds later regardless.
process.on("SIGHUP", () => void shutdown("SIGHUP"));
