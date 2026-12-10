import type { Server } from "node:http";
import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { WebSocketServer, type WebSocket } from "ws";
import { createSessionForAgent } from "./agentSession.ts";
import type {
	ChatEvent,
	ClientMessage,
	DrillDifficulty,
	ExerciseAnswer,
	ExerciseCard,
	ImageAttachment,
	McqAnswer,
	McqCard,
	PhoneTarget,
	ServerMessage,
	SessionSeed,
	WrittenAnswer,
	WrittenCard,
} from "./protocol.ts";
import { findSubject, getSubjectById, isUuid, loadGraph, resolveTopic } from "./graph/store.ts";
import { DIFFICULTY_SV, DRILL_DIFFICULTIES, findActiveTeachingRun } from "./teaching/store.ts";
import * as chats from "./chats/store.ts";
import { onGraphChanged } from "./events.ts";
import { getPauseState, onPauseChanged, setThreshold, takePause } from "./pause.ts";
import { previewAnswer } from "./sympy/checker.ts";
import { latexToSympy } from "./sympy/latex.ts";
import type { ToolUi } from "./tools/registry.ts";
import { AgentLoadError, type AgentDefinition, loadAgent } from "./vault/agents.ts";
import { getSyncStatus, onSyncStatus } from "./vault/sync.ts";
import { jobRunner } from "./jobs/runner.ts";
import { attachStt } from "./stt.ts";
import { createPhoneToken, downscaleForModel, revokePhoneTokens } from "./phone.ts";
import { examLabel, finishFreeRuns, getExam, getMockRun, mockProblems, mockTimer, updateGradingRun } from "./grading/store.ts";
import { cardLabel, getCard } from "./memorize/store.ts";

/** Role that receives final import reports in its open chats. */
const REPORT_AGENT = "Extractor";
/** Roles of a seeded start (course graph: Starta / Kalibrera om / Undervisa / Fortsätt med Teachern / Drilla / Till tentan / Provtenta). */
const SEED_AGENT: Record<SessionSeed["kind"], string> = {
	calibrate: "Quizzer",
	teach: "Teacher",
	drill: "Driller",
	tenta: "Grader",
	mock: "Grader",
	card: "Grader",
	card_fix: "CardMaker",
};
const GRADER = "Grader";
/** Max photos per problem on a tenta / mock card. */
const MAX_PHOTOS = 12;

/** A preview request's vars: plain identifiers only (they become SymPy symbols), anything else is ignored. */
const validVars = (x: unknown): string[] | undefined =>
	Array.isArray(x) ? x.filter((v): v is string => typeof v === "string" && /^[\p{L}_][\p{L}\p{N}_]*$/u.test(v)).slice(0, 20) : undefined;
const validDifficulty = (d: unknown): d is DrillDifficulty => typeof d === "string" && (DRILL_DIFFICULTIES as string[]).includes(d);

/**
 * The first prompt of a seeded start, and the saved chat's title. Drill: "Drilla <name> [id], … (<subject>) · nivå: <level>"
 * (the ids let the Driller pass them to start_drill; the title leaves them out), plus " · efter undervisning [<run id>]"
 * for a drill started from the Teacher's item-done box. label: the divider label when switching to the seed in a chat.
 */
async function seedPrompt(s: SessionSeed): Promise<{ prompt: string; title: string; label: string }> {
	if (s.kind === "tenta") {
		if (typeof s.teaching_run_id !== "string" || !isUuid(s.teaching_run_id)) throw new Error(`Tenta: invalid teaching run id "${String(s.teaching_run_id)}".`);
		const title = `Tenta: ${s.topic} (${s.subject})`;
		return { prompt: `${title} [${s.teaching_run_id}]`, title, label: "Tenta" };
	}
	if (s.kind === "mock") {
		if (typeof s.grading_run_id !== "string" || !isUuid(s.grading_run_id)) throw new Error(`Provtenta: invalid run id "${String(s.grading_run_id)}".`);
		const run = await getMockRun(s.grading_run_id);
		const exam = run.exam_id ? await getExam(run.exam_id) : undefined;
		const subject = (await getSubjectById(run.subject_id)).code;
		return { prompt: `Provtenta [${run.id}]`, title: `Provtenta ${exam ? examLabel(exam) : ""} (${subject})`, label: "Provtenta" };
	}
	if (s.kind === "card" || s.kind === "card_fix") {
		if (typeof s.card_id !== "string" || !isUuid(s.card_id)) throw new Error(`Kort: invalid card id "${String(s.card_id)}".`);
		const card = await getCard(s.card_id);
		const { item } = await cardLabel(card);
		if (s.kind === "card_fix") return { prompt: `Fel i kortet [${card.id}]`, title: `Fel i kortet: ${item}`, label: "Fel i kortet" };
		const prompt = cardSubmitText(item, card.prompt, card.id);
		return { prompt, title: `Kort: ${item}`, label: "Rättning" };
	}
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

/**
 * First prompt of a Memorera hand-in: "Kort: <item> – <prompt excerpt> [<card id>]". The web app builds the
 * same text for the user bubble (MemorizePane cardSubmitText); keep both in step.
 */
function cardSubmitText(item: string, prompt: string, id: string): string {
	const t = prompt.replace(/\s+/g, " ").trim();
	return `Kort: ${item} – ${t.length > 80 ? `${t.slice(0, 79)}…` : t} [${id}]`;
}

/** Validate a list of photos from the client (base64 images). */
function validImages(x: unknown): x is ImageAttachment[] {
	return (
		Array.isArray(x) &&
		x.every(
			(i) =>
				!!i && typeof i === "object" && typeof (i as ImageAttachment).data === "string" && typeof (i as ImageAttachment).mimeType === "string" && (i as ImageAttachment).mimeType.startsWith("image/"),
		)
	);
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
	"written",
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

/**
 * The chat's current role (Plans/resume-switched-role.md): the last non-resumed `started` event (role
 * switches log one), else the start role. Resumed ones are skipped: older resumes logged the start role.
 */
function currentRole(events: ChatEvent[], startRole: string): string {
	for (let i = events.length - 1; i >= 0; i--) {
		const ev = events[i];
		if (ev.kind === "server" && ev.msg.type === "started" && !ev.msg.resumed) return ev.msg.agent;
	}
	return startRole;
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

type CardKind = "mcq" | "exercise" | "written";

class Connection {
	private session: AgentSession | undefined;
	private unsubscribe: (() => void) | undefined;
	private agentName: string | undefined;
	/** Saved chat of this connection (undefined until the first prompt). */
	private chatId: string | undefined;
	/** Open cards (MCQ / exercise / tenta card) waiting for an answer, by card id. */
	private readonly pending = new Map<string, { kind: CardKind; resolve: (a: unknown) => void; reject: (e: Error) => void }>();
	/** Free grading runs opened in this chat (closed when a new chat starts). */
	private freeRuns: string[] = [];

	/** Send a card and wait for its answer; rejects on Stop (signal), socket close or chat replaced. */
	private ask<A>(kind: CardKind, id: string, msg: ServerMessage, signal?: AbortSignal): Promise<A> {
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
	private answer(kind: CardKind, id: string, value: unknown): void {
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
		askWritten: (card: WrittenCard, signal?: AbortSignal) => this.ask<WrittenAnswer>("written", card.id, { type: "written", ...card }, signal),
		trackFreeRun: (id) => this.freeRuns.push(id),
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
			revokePhoneTokens(this);
			this.closeFreeRuns();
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

	/** A new chat started (or the socket closed): close this chat's free grading runs. */
	private closeFreeRuns(): void {
		const ids = this.freeRuns;
		this.freeRuns = [];
		if (ids.length) void finishFreeRuns(ids).catch((err) => console.warn(`[engine] closing free grading runs: ${(err as Error).message}`));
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
					if (msg.seed?.kind === "card") throw new Error("A card hand-in starts with Lämna in för rättning (card_submit).");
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
					const r = await previewAnswer(msg.answer_type, latexToSympy(msg.answer_type, msg.text), undefined, validVars(msg.vars));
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
				case "written_answer":
					await this.writtenAnswer(msg.id, msg.problems);
					break;
				case "mock_submit":
					await this.mockSubmit(msg.run_id, msg.problems);
					break;
				case "card_submit":
					await this.cardSubmit(msg.card_id, msg.images);
					break;
				case "phone_token_request":
					await this.phoneToken(msg.target);
					break;
			}
		} catch (err) {
			if (err instanceof AgentLoadError) {
				this.send({ type: "error", message: "Could not load agent", problems: err.problems });
			} else {
				this.send({ type: "error", message: (err as Error).message ?? String(err) });
			}
			// Let the UI leave the "running" state if the prompt never started a run.
			if ((msg.type === "prompt" || msg.type === "drill_next" || msg.type === "mock_submit" || msg.type === "card_submit") && !this.session?.isStreaming) this.send({ type: "done", aborted: false });
		}
	}

	/**
	 * Start a new chat: re-reads the agent note from the vault each time. With autoPrompt (seeded start,
	 * switch) the server sends that first prompt itself. keepChat: a switch (Drilla / Nästa item /
	 * Tillbaka till Teachern) continues the same saved chat in a new pi session.
	 */
	private async start(agentName: string, autoPrompt?: string, opts: { keepChat?: boolean; title?: string } = {}): Promise<void> {
		if (!opts.keepChat) {
			this.detachChat();
			this.closeFreeRuns();
		}
		this.disposeSession();
		revokePhoneTokens(this);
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
		this.closeFreeRuns();
		revokePhoneTokens(this);
		const chat = chats.readChat(chatId);
		if (!chat) {
			this.send({ type: "toast", text: "Chatten finns inte längre.", level: "warning" });
			await this.start(fallbackAgent);
			return;
		}
		// The role of the latest session (a Drilla / Till tentan switch changes it), not the start role.
		const role = currentRole(chat.events, chat.meta.agent);
		let def: AgentDefinition;
		try {
			def = loadAgent(role);
			if (!def.chat) throw new AgentLoadError([`Agent/${def.name}.md has chat: false (job role, not a chat role)`]);
		} catch (err) {
			// The chat's role can't be loaded any more: show why, then start a new chat (plan: overview item 1).
			if (!(err instanceof AgentLoadError)) throw err;
			this.send({ type: "error", message: `Could not reopen the chat (agent ${role})`, problems: err.problems });
			await this.start(fallbackAgent === role ? "Extractor" : fallbackAgent);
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
		revokePhoneTokens(this, (t) => t.kind === "composer");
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
		if (seed?.kind !== "drill" && seed?.kind !== "teach" && seed?.kind !== "tenta") throw new Error("Switch: only to the Teacher, the Driller or the Grader's tenta check.");
		if (this.session?.isStreaming) throw new Error("The agent is still answering. Stop it or wait.");
		const { prompt, title, label } = await seedPrompt(seed);
		this.send({ type: "context_reset", label });
		await this.start(SEED_AGENT[seed.kind], prompt, { keepChat: true, title });
	}

	/** The tenta card was handed in: per problem the photos (downscaled) or null = Vet inte. */
	private async writtenAnswer(id: string, problems: unknown): Promise<void> {
		if (this.pending.get(id)?.kind !== "written") throw new Error("This card is no longer open.");
		if (!Array.isArray(problems) || problems.length === 0) throw new Error("Invalid tenta answer.");
		const out: WrittenAnswer["problems"] = [];
		for (const p of problems as { images?: unknown }[]) {
			const imgs = p?.images;
			if (imgs === null) out.push({ images: null });
			else if (validImages(imgs) && imgs.length > 0 && imgs.length <= MAX_PHOTOS) out.push({ images: await Promise.all(imgs.map(downscaleForModel)) });
			else throw new Error(`Each problem needs 1–${MAX_PHOTOS} photos or Vet inte.`);
		}
		const a: WrittenAnswer = { problems: out };
		this.log({ kind: "written_answer", id, answer: a });
		revokePhoneTokens(this, (t) => t.kind === "card" && t.id === id);
		this.answer("written", id, a);
	}

	/** Provtenta "Lämna in": status submitted, then the Grader gets "Provtenta inlämnad" with the photos labelled per problem. */
	private async mockSubmit(runId: string, problems: unknown): Promise<void> {
		if (!this.session || this.agentName !== GRADER) throw new Error("Lämna in only works in the Grader's mock chat.");
		if (this.session.isStreaming) throw new Error("The agent is still answering. Stop it or wait.");
		const run = await getMockRun(runId);
		if (run.status === "finished") throw new Error("Provtentan är redan rättad.");
		const { problems: chosen } = await mockProblems(run);
		if (!Array.isArray(problems)) throw new Error("Invalid submission.");
		const photos = new Map<number, ImageAttachment[]>();
		for (const p of problems as { number?: unknown; images?: unknown }[]) {
			const n = Number(p?.number);
			if (!chosen.some((c) => c.number === n)) throw new Error(`Uppgift ${String(p?.number)} ingår inte i provtentan.`);
			if (!validImages(p.images) || p.images.length > MAX_PHOTOS) throw new Error(`Uppgift ${n}: 0–${MAX_PHOTOS} bilder.`);
			photos.set(n, await Promise.all(p.images.map(downscaleForModel)));
		}
		if (run.status === "writing") {
			await mockTimer(run.id, "end");
			await updateGradingRun(run.id, { status: "submitted" });
		}
		revokePhoneTokens(this, (t) => t.kind === "mock" && t.run_id === run.id);
		const images: ImageAttachment[] = [];
		const lines = ["Provtenta inlämnad", ""];
		for (const c of chosen) {
			const imgs = photos.get(c.number) ?? [];
			if (imgs.length === 0) lines.push(`Uppgift ${c.number}: inget inlämnat`);
			else {
				lines.push(`Uppgift ${c.number}: bild ${images.length + 1}${imgs.length > 1 ? `–${images.length + imgs.length}` : ""}`);
				images.push(...imgs);
			}
		}
		const text = lines.join("\n");
		this.ensureChat("Provtenta");
		this.log({ kind: "user", text, images, files: [] });
		// Not awaited: card answers must keep flowing while the turn runs.
		void this.run(text, images).catch((err) => {
			this.send({ type: "error", message: (err as Error).message ?? String(err) });
			this.send({ type: "done", aborted: false });
		});
	}

	/**
	 * Memorera "Lämna in för rättning" (Plans/memorera.md §2.3): a fresh Grader chat in this tab whose first prompt is
	 * "Kort: <item> – <prompt> [<card id>]" with the photos (downscaled like the mock's).
	 */
	private async cardSubmit(cardId: unknown, images: unknown): Promise<void> {
		if (typeof cardId !== "string" || !isUuid(cardId)) throw new Error("Invalid card id.");
		if (!validImages(images) || images.length === 0 || images.length > MAX_PHOTOS) throw new Error(`Lägg till 1–${MAX_PHOTOS} bilder.`);
		const card = await getCard(cardId);
		if (!card.write) throw new Error("Bara kort som skrivs på papper kan lämnas in.");
		const { prompt, title } = await seedPrompt({ kind: "card", card_id: card.id });
		const photos = await Promise.all(images.map(downscaleForModel));
		await this.start(SEED_AGENT.card);
		this.ensureChat(title);
		this.log({ kind: "user", text: prompt, images: photos, files: [] });
		// Not awaited: card answers must keep flowing while the turn runs.
		void this.run(prompt, photos).catch((err) => {
			this.send({ type: "error", message: (err as Error).message ?? String(err) });
			this.send({ type: "done", aborted: false });
		});
	}

	/** A QR for the phone upload page; photos come back as phone_upload for the same target. */
	private async phoneToken(target: PhoneTarget): Promise<void> {
		let problems: number[] | null = null;
		if (target?.kind === "memorize_card") {
			if (typeof target.card_id !== "string" || !(await getCard(target.card_id)).write) throw new Error("Bara kort som skrivs på papper tar emot bilder.");
		} else if (target?.kind === "card") {
			if (this.pending.get(target.id)?.kind !== "written") throw new Error("This card is no longer open.");
		} else if (target?.kind === "mock") {
			const run = await getMockRun(target.run_id);
			problems = (await mockProblems(run)).problems.map((p) => p.number);
		} else if (target?.kind !== "composer") throw new Error("Unknown upload target.");
		const r = await createPhoneToken(
			this,
			target,
			(images, problem) => this.send({ type: "phone_upload", target, ...(problem !== undefined ? { problem } : {}), images }),
			problems,
		);
		this.send("error" in r ? { type: "phone_token", target, url: null, qr_svg: null, error: r.error } : { type: "phone_token", target, url: r.url, qr_svg: r.qr_svg });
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
