import type { Server } from "node:http";
import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { WebSocketServer, type WebSocket } from "ws";
import { createSessionForAgent } from "./agentSession.ts";
import type { ChatEvent, ClientMessage, DrillDifficulty, ExerciseAnswer, ExerciseCard, McqAnswer, McqCard, ServerMessage, SessionSeed } from "./protocol.ts";
import { findSubject, isUuid, loadGraph, resolveTopic } from "./graph/store.ts";
import { DIFFICULTY_SV, DRILL_DIFFICULTIES, findActiveTeachingRun } from "./teaching/store.ts";
import * as chats from "./chats/store.ts";
import { onGraphChanged } from "./events.ts";
import { getPauseState, onPauseChanged, setThreshold, takePause } from "./pause.ts";
import { previewAnswer } from "./sympy/checker.ts";
import type { ToolUi } from "./tools/registry.ts";
import { AgentLoadError, type AgentDefinition, loadAgent } from "./vault/agents.ts";
import { getSyncStatus, onSyncStatus } from "./vault/sync.ts";
import { jobRunner } from "./jobs/runner.ts";
import { attachStt } from "./stt.ts";

/** Role that receives final import reports in its open chats. */
const REPORT_AGENT = "Extractor";
/** Roles of a seeded start (course graph: Starta / Kalibrera om / Undervisa / Fortsätt med Teachern / Drilla). */
const SEED_AGENT: Record<SessionSeed["kind"], string> = { calibrate: "Quizzer", teach: "Teacher", drill: "Driller" };

const validDifficulty = (d: unknown): d is DrillDifficulty => typeof d === "string" && (DRILL_DIFFICULTIES as string[]).includes(d);

/**
 * The first prompt of a seeded start, and the saved chat's title. Drill: "Drilla <name> [id], … (<subject>) · nivå: <level>"
 * (the ids let the Driller pass them to start_drill; the title leaves them out), plus " · efter undervisning [<run id>]"
 * for a drill started from the Teacher's item-done box. label: the divider label when switching to the seed in a chat.
 */
async function seedPrompt(s: SessionSeed): Promise<{ prompt: string; title: string; label: string }> {
	if (s.kind !== "drill") {
		const prompt = `${s.kind === "calibrate" ? "Kalibrera" : "Undervisa"} ${s.topic} (${s.subject})`;
		return { prompt, title: prompt, label: s.kind === "teach" ? await teachLabel(s.subject, s.topic) : prompt };
	}
	if (s.teaching_run_id !== undefined && (typeof s.teaching_run_id !== "string" || !isUuid(s.teaching_run_id))) {
		throw new Error(`Drill: invalid teaching run id "${String(s.teaching_run_id)}".`);
	}
	if (!Array.isArray(s.items) || s.items.length === 0 || !s.items.every((x) => typeof x === "string")) throw new Error("Drill: pick at least one item.");
	if (!validDifficulty(s.difficulty)) throw new Error(`Drill: unknown difficulty "${String(s.difficulty)}".`);
	const { items } = await loadGraph();
	const names = s.items.map((id) => {
		const it = items.find((x) => x.id === id);
		if (!it) throw new Error(`Drill: unknown item ${id}.`);
		return it.name;
	});
	const level = `(${s.subject}) · nivå: ${DIFFICULTY_SV[s.difficulty]}`;
	const after = s.teaching_run_id ? ` · efter undervisning [${s.teaching_run_id}]` : "";
	return {
		prompt: `Drilla ${names.map((n, i) => `${n} [${s.items[i]}]`).join(", ")} ${level}${after}`,
		title: `Drilla ${names.join(", ")} ${level}`,
		label: `Drill: ${names.join(", ")} · ${DIFFICULTY_SV[s.difficulty]}`,
	};
}

/** Divider label for switching to the Teacher: the active item of the topic's teaching run, "Tenta" when all are done. */
async function teachLabel(subject: string, topic: string): Promise<string> {
	const [sub, top] = await Promise.all([findSubject(subject), resolveTopic(topic).catch(() => undefined)]);
	if (!sub || !top) return topic;
	const run = await findActiveTeachingRun(sub.id, top.id);
	if (!run || run.plan.length === 0) return top.name;
	const active = run.plan.find((e) => e.status === "active");
	if (!active) return "Tenta";
	return (await loadGraph()).items.find((i) => i.id === active.item_id)?.name ?? top.name;
}

/** Server messages that belong to the chat and are saved in its transcript. */
const LOGGED: ReadonlySet<ServerMessage["type"]> = new Set<ServerMessage["type"]>([
	"text_delta",
	"thinking_delta",
	"tool_start",
	"tool_end",
	"error",
	"done",
	"report",
	"mcq",
	"mcq_result",
	"exercise",
	"exercise_result",
	"context_reset",
	"auto_prompt",
]);

/** The connection that has each saved chat open (a newer tab takes over). */
const openChats = new Map<string, Connection>();

/** The last turn never finished: a prompt (user or auto_prompt) after the last done. */
function isInterrupted(events: ChatEvent[]): boolean {
	let lastPrompt = -1;
	let lastDone = -1;
	events.forEach((ev, i) => {
		if (ev.kind === "user" || (ev.kind === "server" && ((ev.msg.type === "started" && ev.msg.auto_prompt) || ev.msg.type === "auto_prompt"))) lastPrompt = i;
		else if (ev.kind === "server" && ev.msg.type === "done") lastDone = i;
	});
	return lastPrompt > lastDone;
}

/** A chat was deleted (DELETE /api/chats/:id): a connection that has it open drops it. */
export function chatDeleted(id: string): void {
	openChats.get(id)?.closeChat({ type: "chat_deleted" });
}

function toolResultText(result: unknown): string {
	const content = (result as { content?: Array<{ type: string; text?: string }> } | undefined)?.content;
	if (!Array.isArray(content)) return "";
	return content
		.map((c) => (c.type === "text" ? (c.text ?? "") : `[${c.type}]`))
		.join("\n");
}

/** Translate pi session events to protocol messages. */
function translate(event: AgentSessionEvent): ServerMessage | undefined {
	switch (event.type) {
		case "message_update": {
			const e = event.assistantMessageEvent;
			if (e.type === "text_delta") return { type: "text_delta", delta: e.delta };
			if (e.type === "thinking_delta") return { type: "thinking_delta", delta: e.delta };
			return undefined;
		}
		case "message_end": {
			const m = event.message;
			if (m.role === "assistant" && m.stopReason === "error") {
				return { type: "error", message: m.errorMessage ?? "Model request failed" };
			}
			return undefined;
		}
		case "tool_execution_start":
			return { type: "tool_start", id: event.toolCallId, name: event.toolName, args: event.args };
		case "tool_execution_end": {
			const details = (event.result as { details?: unknown } | undefined)?.details;
			return {
				type: "tool_end",
				id: event.toolCallId,
				name: event.toolName,
				isError: event.isError,
				result: toolResultText(event.result),
				...(details && typeof details === "object" ? { details } : {}),
			};
		}
		case "agent_settled":
			return { type: "done", aborted: event.aborted };
		default:
			return undefined;
	}
}

class Connection {
	private session: AgentSession | undefined;
	private unsubscribe: (() => void) | undefined;
	private agentName: string | undefined;
	/** Saved chat of this connection (undefined until the first prompt). */
	private chatId: string | undefined;
	/** Open cards (MCQ / exercise) waiting for an answer, by card id. */
	private readonly pending = new Map<string, { kind: "mcq" | "exercise"; resolve: (a: unknown) => void; reject: (e: Error) => void }>();

	/** Send a card and wait for its answer; rejects on Stop (signal), socket close or chat replaced. */
	private ask<A>(kind: "mcq" | "exercise", id: string, msg: ServerMessage, signal?: AbortSignal): Promise<A> {
		return new Promise<A>((resolve, reject) => {
			if (signal?.aborted) return reject(new Error("Stopped by the user before the card was answered."));
			if (this.ws.readyState !== this.ws.OPEN) return reject(new Error("The chat is closed."));
			const onAbort = () => {
				this.pending.delete(id);
				reject(new Error("Stopped by the user before the card was answered."));
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			this.pending.set(id, {
				kind,
				resolve: (a) => {
					signal?.removeEventListener("abort", onAbort);
					resolve(a as A);
				},
				reject: (e) => {
					signal?.removeEventListener("abort", onAbort);
					reject(e);
				},
			});
			this.send(msg);
		});
	}

	/** Resolve an open card with the user's answer. */
	private answer(kind: "mcq" | "exercise", id: string, value: unknown): void {
		const p = this.pending.get(id);
		if (!p || p.kind !== kind) throw new Error("This card is no longer open.");
		this.pending.delete(id);
		p.resolve(value);
	}

	/** Interactive UI for this connection's chat sessions (ask_mcq, ask_exercise). */
	private readonly ui: ToolUi = {
		askMcq: (card: McqCard, signal?: AbortSignal) => this.ask<McqAnswer>("mcq", card.id, { type: "mcq", ...card }, signal),
		showResult: (id, result) => this.send({ type: "mcq_result", id, ...result }),
		askExercise: (card: ExerciseCard, signal?: AbortSignal) => this.ask<ExerciseAnswer>("exercise", card.id, { type: "exercise", ...card }, signal),
		showExerciseResult: (id, result) => this.send({ type: "exercise_result", id, ...result }),
	};

	constructor(private readonly ws: WebSocket) {
		const offSync = onSyncStatus((s) => this.send({ type: "sync", ...s }));
		const offGraph = onGraphChanged((subject) => this.send({ type: "graph_changed", ...(subject ? { subject } : {}) }));
		const offPause = onPauseChanged(() => void this.sendPause());
		void this.sendPause();
		this.send({ type: "sync", ...getSyncStatus() });
		const offJobs = jobRunner.subscribe({
			state: (s) => this.send({ type: "jobs", ...s }),
			toast: (text, level) => this.send({ type: "toast", text, level }),
			report: (subject, text) => {
				if (this.agentName === REPORT_AGENT) this.send({ type: "report", subject, text });
			},
		});
		void jobRunner.state().then((s) => this.send({ type: "jobs", ...s })).catch(() => undefined);
		ws.on("message", (raw) => void this.onMessage(raw.toString()));
		ws.on("close", () => {
			offSync();
			offJobs();
			offGraph();
			offPause();
			this.detachChat();
			this.disposeSession();
		});
	}

	private send(msg: ServerMessage): void {
		if (this.chatId && (LOGGED.has(msg.type) || (msg.type === "started" && msg.auto_prompt))) {
			chats.appendEvent(this.chatId, { kind: "server", msg });
		}
		if (this.ws.readyState === this.ws.OPEN) this.ws.send(JSON.stringify(msg));
	}

	/** Log a client-side event (user prompt, card answer) to the saved chat. */
	private log(ev: ChatEvent): void {
		if (this.chatId) chats.appendEvent(this.chatId, ev);
	}

	/** Stop saving to the current chat (new chat, closed socket, taken over, deleted). */
	private detachChat(): void {
		if (!this.chatId) return;
		chats.flushChat(this.chatId);
		if (openChats.get(this.chatId) === this) openChats.delete(this.chatId);
		this.chatId = undefined;
	}

	private attachChat(id: string): void {
		const other = openChats.get(id);
		if (other && other !== this) other.closeChat({ type: "chat_taken_over" });
		openChats.set(id, this);
		this.chatId = id;
	}

	/** Create the saved chat (first prompt / auto_prompt) and tell the client its id. */
	private ensureChat(title: string): void {
		if (this.chatId || !this.agentName) return;
		const meta = chats.createChat(this.agentName, title);
		this.attachChat(meta.id);
		const file = this.session?.sessionManager.getSessionFile();
		if (file) chats.addSession(meta.id, file);
		this.send({ type: "chat_saved", chat_id: meta.id });
	}

	/** Drop this connection's chat (another tab took it over, or it was deleted) and tell the client. */
	closeChat(msg: ServerMessage): void {
		this.detachChat();
		this.disposeSession();
		this.send(msg);
	}

	/** Fresh pause-reminder state; a Supabase error becomes an error toast. */
	private async sendPause(): Promise<void> {
		try {
			this.send({ type: "pause", ...(await getPauseState()) });
		} catch (err) {
			this.send({ type: "toast", text: `Pauspåminnelse: ${(err as Error).message}`, level: "error" });
		}
	}

	/** Pause-reminder change from the client; a Supabase error becomes an error toast. */
	private async pauseAction(fn: () => Promise<void>): Promise<void> {
		try {
			await fn();
		} catch (err) {
			this.send({ type: "toast", text: `Pauspåminnelse: ${(err as Error).message}`, level: "error" });
		}
	}

	private rejectPending(reason: string): void {
		for (const p of this.pending.values()) p.reject(new Error(reason));
		this.pending.clear();
	}

	private disposeSession(): void {
		this.rejectPending("The chat was closed before the card was answered.");
		this.unsubscribe?.();
		this.unsubscribe = undefined;
		this.session?.dispose();
		this.session = undefined;
	}

	private async onMessage(raw: string): Promise<void> {
		let msg: ClientMessage;
		try {
			msg = JSON.parse(raw) as ClientMessage;
		} catch {
			this.send({ type: "error", message: "Invalid message" });
			return;
		}
		try {
			switch (msg.type) {
				case "start":
					if (msg.seed) {
						const { prompt, title } = await seedPrompt(msg.seed);
						await this.start(SEED_AGENT[msg.seed.kind], prompt, { title });
					} else await this.start(msg.agent);
					break;
				case "switch":
					await this.switchTo(msg.seed);
					break;
				case "drill_next":
					this.drillNext(msg.difficulty);
					break;
				case "resume":
					await this.resume(msg.chat, msg.agent);
					break;
				case "prompt":
					await this.prompt(msg.text, msg.images ?? [], msg.files ?? [], msg.display_files ?? []);
					break;
				case "abort":
					await this.session?.abort();
					break;
				case "jobs_start":
					jobRunner.start();
					break;
				case "jobs_pause":
					jobRunner.pause();
					break;
				case "job_retry":
					await jobRunner.retry(msg.id);
					break;
				case "mcq_answer": {
					const a = { answer_index: msg.answer_index, confidence: msg.confidence, thoughts: msg.thoughts ?? null } satisfies McqAnswer;
					if (this.pending.get(msg.id)?.kind === "mcq") this.log({ kind: "mcq_answer", id: msg.id, answer: a });
					this.answer("mcq", msg.id, a);
					break;
				}
				case "preview_request": {
					const r = await previewAnswer(msg.answer_type, msg.text);
					this.send("error" in r ? { type: "preview", id: msg.id, latex: null, error: r.error } : { type: "preview", id: msg.id, latex: r.latex });
					break;
				}
				case "exercise_answer":
					if (msg.answers !== null && !(Array.isArray(msg.answers) && msg.answers.every((x) => x === null || typeof x === "string"))) {
						throw new Error("Invalid exercise answer (answers must be null or a list of texts).");
					}
					{
						const a = { answers: msg.answers, thoughts: msg.thoughts ?? null } satisfies ExerciseAnswer;
						if (this.pending.get(msg.id)?.kind === "exercise") this.log({ kind: "exercise_answer", id: msg.id, answer: a });
						this.answer("exercise", msg.id, a);
					}
					break;
				case "pause_set_threshold": {
					const n = msg.threshold;
					if (!Number.isInteger(n) || n < 1) {
						this.send({ type: "toast", text: "Pauspåminnelse: gränsen måste vara ett heltal ≥ 1.", level: "error" });
						break;
					}
					await this.pauseAction(() => setThreshold(n));
					break;
				}
				case "pause_taken":
					await this.pauseAction(takePause);
					break;
			}
		} catch (err) {
			if (err instanceof AgentLoadError) {
				this.send({ type: "error", message: "Could not load agent", problems: err.problems });
			} else {
				this.send({ type: "error", message: (err as Error).message ?? String(err) });
			}
			// Let the UI leave the "running" state if the prompt never started a run.
			if ((msg.type === "prompt" || msg.type === "drill_next") && !this.session?.isStreaming) this.send({ type: "done", aborted: false });
		}
	}

	/**
	 * Start a new chat: re-reads the agent note from the vault each time. With autoPrompt (seeded start,
	 * switch) the server sends that first prompt itself. keepChat: a switch (Drilla / Nästa item /
	 * Tillbaka till Teachern) continues the same saved chat in a new pi session.
	 */
	private async start(agentName: string, autoPrompt?: string, opts: { keepChat?: boolean; title?: string } = {}): Promise<void> {
		if (!opts.keepChat) this.detachChat();
		this.disposeSession();
		const def = loadAgent(agentName);
		if (!def.chat) throw new AgentLoadError([`Agent/${agentName}.md has chat: false (job role, not a chat role)`]);
		const session = await this.openSession(def);
		if (this.chatId) {
			const file = session.sessionManager.getSessionFile();
			if (file) chats.addSession(this.chatId, file);
		}
		if (autoPrompt) this.ensureChat(opts.title ?? autoPrompt);
		this.send({
			type: "started",
			agent: def.name,
			model: `${session.model?.provider}/${session.model?.id}`,
			thinking: session.thinkingLevel,
			tools: session.getActiveToolNames(),
			uploads: def.uploads,
			chat_id: this.chatId ?? null,
			...(autoPrompt ? { auto_prompt: autoPrompt } : {}),
		});
		if (autoPrompt) {
			// Not awaited: card answers must keep flowing while the turn runs.
			void this.run(autoPrompt, []).catch((err) => {
				this.send({ type: "error", message: (err as Error).message ?? String(err) });
				this.send({ type: "done", aborted: false });
			});
		}
	}

	/** Create the pi session for an agent (or reopen sessionFile) and forward its events. */
	private async openSession(def: AgentDefinition, sessionFile?: string): Promise<AgentSession> {
		const session = await createSessionForAgent(def, {
			toolContext: { ui: this.ui },
			sessionFile,
		});
		this.session = session;
		this.agentName = def.name;
		this.unsubscribe = session.subscribe((event) => {
			const out = translate(event);
			if (out) this.send(out);
		});
		return session;
	}

	/** Reopen a saved chat: its latest pi session (model context) + the transcript replay for the UI. */
	private async resume(chatId: string, fallbackAgent: string): Promise<void> {
		this.detachChat();
		this.disposeSession();
		const chat = chats.readChat(chatId);
		if (!chat) {
			this.send({ type: "toast", text: "Chatten finns inte längre.", level: "warning" });
			await this.start(fallbackAgent);
			return;
		}
		let def: AgentDefinition;
		try {
			def = loadAgent(chat.meta.agent);
			if (!def.chat) throw new AgentLoadError([`Agent/${def.name}.md has chat: false (job role, not a chat role)`]);
		} catch (err) {
			// The chat's role can't be loaded any more: show why, then start a new chat (plan: overview item 1).
			if (!(err instanceof AgentLoadError)) throw err;
			this.send({ type: "error", message: `Could not reopen the chat (agent ${chat.meta.agent})`, problems: err.problems });
			await this.start(fallbackAgent === chat.meta.agent ? "Extractor" : fallbackAgent);
			return;
		}
		const session = await this.openSession(def, chat.meta.sessions.at(-1));
		this.attachChat(chat.meta.id);
		const file = session.sessionManager.getSessionFile();
		if (file) chats.addSession(chat.meta.id, file);
		this.send({
			type: "started",
			agent: def.name,
			model: `${session.model?.provider}/${session.model?.id}`,
			thinking: session.thinkingLevel,
			tools: session.getActiveToolNames(),
			uploads: def.uploads,
			chat_id: chat.meta.id,
			resumed: true,
		});
		this.send({ type: "history", events: chat.events, interrupted: isInterrupted(chat.events) });
	}

	private async prompt(text: string, images: { data: string; mimeType: string }[], files: string[], displayFiles: string[]): Promise<void> {
		if (!this.session) throw new Error("No active chat. Start one first.");
		if (this.session.isStreaming) throw new Error("The agent is still answering. Stop it or wait.");
		this.ensureChat(text || displayFiles[0] || "(bild)");
		this.log({ kind: "user", text, images, files: displayFiles });
		if (files.length) text = `${text}\n\nBifogade filer: ${files.join(", ")}`.trim();
		await this.run(text, images);
	}

	/** Driller chats: "Nästa uppgift" (also skips an open follow-up question). The server composes the prompt. */
	private drillNext(difficulty: DrillDifficulty): void {
		if (!this.session || this.agentName !== SEED_AGENT.drill) throw new Error("Nästa uppgift only works in a Driller chat.");
		if (this.session.isStreaming) throw new Error("The agent is still answering. Stop it or wait.");
		if (!validDifficulty(difficulty)) throw new Error(`Unknown difficulty "${String(difficulty)}".`);
		const text = `Nästa uppgift · nivå: ${DIFFICULTY_SV[difficulty]}`;
		this.ensureChat(text);
		this.send({ type: "auto_prompt", text });
		// Not awaited: card answers must keep flowing while the turn runs.
		void this.run(text, []).catch((err) => {
			this.send({ type: "error", message: (err as Error).message ?? String(err) });
			this.send({ type: "done", aborted: false });
		});
	}

	/**
	 * Switch role within the current chat (Plans/teaching-flow.md): Drilla (drill seed), Nästa item and
	 * Tillbaka till Teachern (teach seed). A divider, then a fresh session of the seed's role.
	 */
	private async switchTo(seed: SessionSeed): Promise<void> {
		if (seed?.kind !== "drill" && seed?.kind !== "teach") throw new Error("Switch: only to the Teacher or the Driller.");
		if (this.session?.isStreaming) throw new Error("The agent is still answering. Stop it or wait.");
		const { prompt, title, label } = await seedPrompt(seed);
		this.send({ type: "context_reset", label });
		await this.start(SEED_AGENT[seed.kind], prompt, { keepChat: true, title });
	}

	/** One turn. */
	private async run(text: string, images: { data: string; mimeType: string }[]): Promise<void> {
		const session = this.session;
		if (!session) throw new Error("No active chat. Start one first.");
		await session.prompt(text, {
			images: images.map((i) => ({ type: "image" as const, data: i.data, mimeType: i.mimeType })),
			expandPromptTemplates: false,
		});
	}
}

/**
 * WebSockets on the HTTP server, routed by path: /ws = chat, /ws/stt = speech-to-text (one socket per
 * recording). Two WebSocketServers with `path` on one server don't coexist in `ws` (the first rejects
 * the other's upgrades), so both run with noServer.
 */
export function attachWebSocket(server: Server): void {
	const chat = new WebSocketServer({ noServer: true });
	const stt = new WebSocketServer({ noServer: true });
	chat.on("connection", (ws) => new Connection(ws));
	stt.on("connection", (ws) => attachStt(ws));
	server.on("upgrade", (req, socket, head) => {
		const { pathname } = new URL(req.url ?? "/", "http://localhost");
		const wss = pathname === "/ws" ? chat : pathname === "/ws/stt" ? stt : undefined;
		if (!wss) return void socket.destroy();
		wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
	});
}
