/**
 * The heavy part of the Engine (Archive/desktop-app-plan.md step 2): everything that leads to the pi SDK (the chat
 * WebSocket, the routes, the job queue, the optimizer, the phone listener). index.ts loads it with a dynamic import
 * after the server listens, then mounts it.
 */
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import express from "express";
import { config } from "./config.ts";
import { chatDeleted, createUpgradeHandler, stopChat } from "./ws.ts";
import * as chats from "./chats/store.ts";
import { listChatAgents } from "./vault/agents.ts";
import { buildNoteIndex } from "./vault/knowledge.ts";
import { jobRunner } from "./jobs/runner.ts";
import { uploadRoute } from "./uploadRoute.ts";
import { courseGraph } from "./graph/course.ts";
import { getSubject, listSubjects, resolveTopic } from "./graph/store.ts";
import { setTopicDone } from "./teaching/store.ts";
import { onVaultPulled } from "./vault/sync.ts";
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
import * as control from "./sandbox/control.ts";

export interface EngineApp {
	/** The /api routes (mounted by index.ts after its own health/shutdown routes). */
	api: express.Router;
	/** The /ws upgrade handler. */
	upgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => void;
	/** On shutdown: write buffered chat output. */
	flush: () => void;
}

/** Build the routes and start the background parts (note index, job init, phone listener, optimizer). */
export function createApp(): EngineApp {
	const api = express.Router();
	api.get("/api/agents", (_req, res) => {
		res.json({ agents: listChatAgents() });
	});
	api.get("/api/jobs", async (_req, res) => {
		try {
			res.json(await jobRunner.overview());
		} catch (err) {
			res.status(500).json({ error: (err as Error).message });
		}
	});
	api.post("/api/upload", uploadRoute);

	// Saved chats (Chattar panel).
	api.get("/api/chats", (req, res) => {
		try {
			const agent = typeof req.query.agent === "string" && req.query.agent ? req.query.agent : undefined;
			const q = typeof req.query.q === "string" ? req.query.q : undefined;
			res.json({ chats: chats.listChats({ agent, q }) });
		} catch (err) {
			res.status(500).json({ error: (err as Error).message });
		}
	});
	// Stop from Chattar (R13): the same as Stop in the chat; a no-op when the chat is idle.
	api.post("/api/chats/:id/stop", async (req, res) => {
		try {
			if (!(await stopChat(req.params.id))) return void res.status(404).json({ error: "Unknown chat" });
			res.status(204).end();
		} catch (err) {
			res.status(500).json({ error: (err as Error).message });
		}
	});
	api.delete("/api/chats/:id", (req, res) => {
		try {
			chatDeleted(req.params.id);
			if (!chats.deleteChat(req.params.id)) return void res.status(404).json({ error: "Unknown chat" });
			res.status(204).end();
		} catch (err) {
			res.status(500).json({ error: (err as Error).message });
		}
	});

	// Course graph (step 4): subjects for the selector, the graph, "Markera ej klar".
	api.get("/api/subjects", async (_req, res) => {
		try {
			res.json({ subjects: (await listSubjects()).map((s) => ({ code: s.code, name: s.name })) });
		} catch (err) {
			res.status(500).json({ error: (err as Error).message });
		}
	});
	api.get("/api/course-graph", async (req, res) => {
		try {
			const subject = String(req.query.subject ?? "").trim();
			if (!subject) return void res.status(400).json({ error: "subject is required" });
			res.json(await courseGraph(subject));
		} catch (err) {
			res.status(500).json({ error: (err as Error).message });
		}
	});
	api.post("/api/topic-progress", express.json(), async (req, res) => {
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

	// Grader (Archive/grader.md): Provtenta panel, mock creation, mock timer, exam figure pages.
	const errStatus = (err: unknown) => (err instanceof ToolError ? 400 : 500);
	api.get("/api/mock", async (req, res) => {
		try {
			const subject = String(req.query.subject ?? "").trim();
			if (!subject) return void res.status(400).json({ error: "subject is required" });
			res.json(await mockPanel(subject));
		} catch (err) {
			res.status(errStatus(err)).json({ error: (err as Error).message });
		}
	});
	api.post("/api/mock", express.json(), async (req, res) => {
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
	api.get("/api/mock/:id", async (req, res) => {
		try {
			res.json(mockState(await getMockRun(req.params.id)));
		} catch (err) {
			res.status(errStatus(err)).json({ error: (err as Error).message });
		}
	});
	api.post("/api/mock/:id/timer", express.json(), async (req, res) => {
		try {
			const action = (req.body as { action?: unknown } | undefined)?.action;
			if (action !== "start" && action !== "pause" && action !== "end") return void res.status(400).json({ error: "Expected {action: start | pause | end}" });
			res.json(await mockTimer(req.params.id, action));
		} catch (err) {
			res.status(errStatus(err)).json({ error: (err as Error).message });
		}
	});
	api.get("/api/exam-page", async (req, res) => {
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

	// Memorera (Archive/memorera.md §5.1): page state, reviews, SymPy checks, pauses, settings, overview, filters.
	api.get("/api/memorize/state", async (req, res) => {
		try {
			const current = typeof req.query.current === "string" && req.query.current ? req.query.current : undefined;
			res.json(await memorizeState(current));
		} catch (err) {
			res.status(errStatus(err)).json({ error: (err as Error).message });
		}
	});
	api.post("/api/memorize/review", express.json(), async (req, res) => {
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
	api.post("/api/memorize/check", express.json(), async (req, res) => {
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
	api.post("/api/memorize/pause", express.json(), async (req, res) => {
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
	api.put("/api/memorize/settings", express.json(), async (req, res) => {
		try {
			await putSettings((req.body ?? {}) as never);
			res.json(await memorizeState());
		} catch (err) {
			res.status(errStatus(err)).json({ error: (err as Error).message });
		}
	});
	api.get("/api/memorize/overview", async (req, res) => {
		try {
			const h = Number(req.query.horizon ?? 14);
			if (![7, 14, 30].includes(h)) return void res.status(400).json({ error: "horizon must be 7, 14 or 30" });
			res.json(await memorizeOverview(h));
		} catch (err) {
			res.status(errStatus(err)).json({ error: (err as Error).message });
		}
	});
	api.get("/api/memorize/filters", async (_req, res) => {
		try {
			res.json(await memorizeFilters());
		} catch (err) {
			res.status(errStatus(err)).json({ error: (err as Error).message });
		}
	});
	// Card groups (Archive/card-groups.md); the group list comes with GET /api/memorize/filters.
	api.post("/api/memorize/groups", express.json(), async (req, res) => {
		try {
			const b = (req.body ?? {}) as { name?: unknown };
			if (typeof b.name !== "string") return void res.status(400).json({ error: "Expected {name}" });
			res.json(await createGroup(b.name));
		} catch (err) {
			res.status(errStatus(err)).json({ error: (err as Error).message });
		}
	});
	api.patch("/api/memorize/groups/:id", express.json(), async (req, res) => {
		try {
			const b = (req.body ?? {}) as { name?: unknown };
			if (typeof b.name !== "string") return void res.status(400).json({ error: "Expected {name}" });
			res.json(await renameGroup(req.params.id, b.name));
		} catch (err) {
			res.status(errStatus(err)).json({ error: (err as Error).message });
		}
	});
	api.delete("/api/memorize/groups/:id", async (req, res) => {
		try {
			await deleteGroup(req.params.id);
			const current = typeof req.query.current === "string" && req.query.current ? req.query.current : undefined;
			res.json(await memorizeState(current));
		} catch (err) {
			res.status(errStatus(err)).json({ error: (err as Error).message });
		}
	});
	api.put("/api/memorize/card-groups", express.json(), async (req, res) => {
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

	// Sandbox only (Archive/sandbox-plan.md step 3): the puppet's long-poll and reply, from this machine only.
	if (config.sandbox) {
		const localOnly = (req: express.Request, res: express.Response, next: express.NextFunction) => {
			const ip = req.socket.remoteAddress ?? "";
			if (ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1") return next();
			res.status(403).json({ error: "The puppet endpoints are local only." });
		};
		api.get("/api/puppet/wait", localOnly, async (req, res) => {
			const r = await waitForRequest((fn) => res.on("close", fn));
			if (res.headersSent || res.writableEnded || res.destroyed) return;
			if (r) res.json(r);
			else res.status(204).end();
		});
		api.post("/api/puppet/reply", localOnly, express.json({ limit: "5mb" }), (req, res) => {
			try {
				res.json(puppetReply(req.body));
			} catch (err) {
				res.status(err instanceof PuppetReplyError ? 400 : 500).json({ error: (err as Error).message });
			}
		});
		// Remote control of sandbox chats (Archive/sandbox-fixes-plan.md Phase 2): start / push / model / state.
		const controlRoute =
			(fn: (req: express.Request) => unknown) =>
			async (req: express.Request, res: express.Response): Promise<void> => {
				try {
					res.json(await fn(req));
				} catch (err) {
					if (err instanceof control.ControlError) {
						res.status(err.status).json({ error: err.message, ...(err.problems ? { problems: err.problems } : {}) });
					} else res.status(500).json({ error: (err as Error).message });
				}
			};
		const json = express.json({ limit: "5mb" });
		api.post("/api/puppet/start", localOnly, json, controlRoute((req) => control.start(req.body)));
		api.post("/api/puppet/push", localOnly, json, controlRoute((req) => control.push(req.body)));
		api.post("/api/puppet/model", localOnly, json, controlRoute((req) => control.model(req.body)));
		api.get("/api/puppet/state", localOnly, controlRoute((req) => control.state(req.query.chat)));
	}

	buildNoteIndex();
	// A pull that brought changes (start, periodic, chat start) may add or move knowledge notes.
	onVaultPulled(() => buildNoteIndex());
	// Jobs left running by this host go back to queued (the queue stays paused); in the background.
	void jobRunner.init().catch((err) => console.error(`[jobs] init failed: ${(err as Error).message}`));
	startPhoneListener();
	startOptimizer();

	return { api, upgrade: createUpgradeHandler(), flush: () => chats.flushAll() };
}
