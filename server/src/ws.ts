import type { Server } from "node:http";
import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { WebSocketServer, type WebSocket } from "ws";
import { createSessionForAgent } from "./agentSession.ts";
import type { ClientMessage, ExerciseAnswer, ExerciseCard, McqAnswer, McqCard, ServerMessage, SessionSeed } from "./protocol.ts";
import { onGraphChanged } from "./events.ts";
import { getPauseState, onPauseChanged, setThreshold, takePause } from "./pause.ts";
import { previewAnswer } from "./sympy/checker.ts";
import type { ToolUi } from "./tools/registry.ts";
import { AgentLoadError, loadAgent } from "./vault/agents.ts";
import { getSyncStatus, onSyncStatus } from "./vault/sync.ts";
import { jobRunner } from "./jobs/runner.ts";
import { attachStt } from "./stt.ts";

/** Role that receives final import reports in its open chats. */
const REPORT_AGENT = "Extractor";
/** Roles of a seeded start (course graph: Starta / Kalibrera om / Undervisa / Fortsätt med Teachern). */
const SEED_AGENT: Record<SessionSeed["kind"], string> = { calibrate: "Quizzer", teach: "Teacher" };
const seedPrompt = (s: SessionSeed) => `${s.kind === "calibrate" ? "Kalibrera" : "Undervisa"} ${s.topic} (${s.subject})`;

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
	/** Set by complete_item: when the current turn ends, continue in a fresh Teacher session. */
	private freshSession: { subject: string; topic: string; label: string } | undefined;
	/** Whether the last turn was aborted (Stop). */
	private lastAborted = false;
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
			this.disposeSession();
		});
	}

	private send(msg: ServerMessage): void {
		if (this.ws.readyState === this.ws.OPEN) this.ws.send(JSON.stringify(msg));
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
		this.freshSession = undefined;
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
					await this.start(msg.seed ? SEED_AGENT[msg.seed.kind] : msg.agent, msg.seed ? seedPrompt(msg.seed) : undefined);
					break;
				case "prompt":
					await this.prompt(msg.text, msg.images ?? [], msg.files ?? []);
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
				case "mcq_answer":
					this.answer("mcq", msg.id, { answer_index: msg.answer_index, confidence: msg.confidence, thoughts: msg.thoughts ?? null } satisfies McqAnswer);
					break;
				case "preview_request": {
					const r = await previewAnswer(msg.answer_type, msg.text);
					this.send("error" in r ? { type: "preview", id: msg.id, latex: null, error: r.error } : { type: "preview", id: msg.id, latex: r.latex });
					break;
				}
				case "exercise_answer":
					if (msg.answers !== null && !(Array.isArray(msg.answers) && msg.answers.every((x) => x === null || typeof x === "string"))) {
						throw new Error("Invalid exercise answer (answers must be null or a list of texts).");
					}
					this.answer("exercise", msg.id, { answers: msg.answers, thoughts: msg.thoughts ?? null } satisfies ExerciseAnswer);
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
			if (msg.type === "prompt" && !this.session?.isStreaming) this.send({ type: "done", aborted: false });
		}
	}

	/**
	 * Start a new chat: re-reads the agent note from the vault each time. With autoPrompt (seeded start,
	 * fresh session) the server sends that first prompt itself.
	 */
	private async start(agentName: string, autoPrompt?: string): Promise<void> {
		this.disposeSession();
		const def = loadAgent(agentName);
		if (!def.chat) throw new AgentLoadError([`Agent/${agentName}.md has chat: false (job role, not a chat role)`]);
		const session = await createSessionForAgent(def, {
			toolContext: { ui: this.ui, requestFreshSession: (req) => (this.freshSession = req) },
		});
		this.session = session;
		this.agentName = def.name;
		this.unsubscribe = session.subscribe((event) => {
			if (event.type === "agent_settled") this.lastAborted = event.aborted;
			const out = translate(event);
			if (out) this.send(out);
		});
		this.send({
			type: "started",
			agent: def.name,
			model: `${session.model?.provider}/${session.model?.id}`,
			thinking: session.thinkingLevel,
			tools: session.getActiveToolNames(),
			uploads: def.uploads,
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

	private async prompt(text: string, images: { data: string; mimeType: string }[], files: string[]): Promise<void> {
		if (!this.session) throw new Error("No active chat. Start one first.");
		if (this.session.isStreaming) throw new Error("The agent is still answering. Stop it or wait.");
		if (files.length) text = `${text}\n\nBifogade filer: ${files.join(", ")}`.trim();
		await this.run(text, images);
	}

	/**
	 * One turn. If complete_item asked for a fresh session during it (and the user didn't press Stop),
	 * the chat continues in a new Teacher session seeded with the run (plan D3).
	 */
	private async run(text: string, images: { data: string; mimeType: string }[]): Promise<void> {
		const session = this.session;
		if (!session) throw new Error("No active chat. Start one first.");
		this.freshSession = undefined;
		await session.prompt(text, {
			images: images.map((i) => ({ type: "image" as const, data: i.data, mimeType: i.mimeType })),
			expandPromptTemplates: false,
		});
		// Set by complete_item during the turn (TS can't see that through the callback).
		const fresh = this.freshSession as Connection["freshSession"];
		this.freshSession = undefined;
		if (!fresh || this.session !== session || this.lastAborted) return;
		this.send({ type: "context_reset", label: fresh.label });
		await this.start(SEED_AGENT.teach, seedPrompt({ kind: "teach", subject: fresh.subject, topic: fresh.topic }));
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
