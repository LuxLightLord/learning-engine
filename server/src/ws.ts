import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { WebSocketServer, type WebSocket } from "ws";
import { createSessionForAgent, modelForChoice } from "./agentSession.ts";
import { config } from "./config.ts";
import { PUPPET_PROVIDER, registerPuppetSession, takePrototypes, unregisterPuppetSession } from "./sandbox/puppet.ts";
import type {
	ChatEvent,
	ClientMessage,
	DrillDifficulty,
	ExerciseAnswer,
	ExerciseCard,
	ImageAttachment,
	McqAnswer,
	McqCard,
	ModelChoice,
	PhoneTarget,
	ServerMessage,
	SessionSeed,
	WrittenAnswer,
	WrittenCard,
} from "./protocol.ts";
import { findSubject, getSubjectById, isUuid, loadGraph, resolveTopic } from "./graph/store.ts";
import { DIFFICULTY_SV, DRILL_DIFFICULTIES, findActiveTeachingRun } from "./teaching/store.ts";
import * as chats from "./chats/store.ts";
import * as cards from "./chats/cards.ts";
import type { CardKind } from "./chats/cards.ts";
import { finishMcq, mcqNotAnswered, type McqState } from "./mastery/tools.ts";
import { exerciseNotAnswered, type ExerciseState, finishExercise } from "./teaching/tools.ts";
import { finishWritten, writtenNotAnswered, type WrittenState } from "./grading/tools.ts";
import { FEEDBACK_TOOL, finishFollowUp, FOLLOW_UP_STOPPED, type FollowUpAnswer, type FollowUpState } from "./teaching/feedback.ts";
import { getAnyActiveRun } from "./teaching/store.ts";
import { onGraphChanged } from "./events.ts";
import { getPauseState, onPauseChanged, setThreshold, takePause } from "./pause.ts";
import { previewAnswer } from "./sympy/checker.ts";
import { latexToSympy } from "./sympy/latex.ts";
import type { CardRestore, ToolUi } from "./tools/registry.ts";
import { AgentLoadError, type AgentDefinition, loadAgent } from "./vault/agents.ts";
import { getSyncStatus, onSyncStatus } from "./vault/sync.ts";
import { jobRunner } from "./jobs/runner.ts";
import { createPhoneToken, downscaleForModel, revokePhoneTokens } from "./phone.ts";
import { examLabel, finishFreeRuns, getExam, getGradingRun, getMockRun, mockProblems, mockTimer, updateGradingRun } from "./grading/store.ts";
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
	"feedback",
	"feedback_update",
	"written",
	"context_reset",
	"auto_prompt",
	"prototype",
	"model_set",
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

/** Sandbox only (Plans/sandbox-plan.md): a start/resume/set_model model choice; undefined = claude. */
function validModel(x: unknown): ModelChoice {
	if (x === undefined || x === "claude") return "claude";
	if (x !== "puppet") throw new Error(`Unknown model "${String(x)}" (claude | puppet).`);
	if (!config.sandbox) throw new Error("The model choice exists only in the sandbox.");
	return "puppet";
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

type AgentMsg = AgentSession["messages"][number];
type ToolResultMsg = Extract<AgentMsg, { role: "toolResult" }>;

/** Why a card was not answered when the user pressed Stop (the tools' error text carries it). */
const STOPPED = "Stopped by the user before the card was answered.";
const stoppedText = (kind: CardKind) => (kind === "follow_up" ? FOLLOW_UP_STOPPED : STOPPED);

/** Run kinds whose cards must get give_feedback; the guard reminds the model once per card (D7). */
const GUARDED_RUN_KINDS = new Set(["drill", "teaching"]);
/** The Teacher's buttons (D3): Testa mig starts förståelse, Fortsätt gives the next card. Shown as the grey system line. */
const TEACH_PROMPT = { test: "Testa mig", continue: "Fortsätt" } as const;
/** The guard's hidden message (D7): agent-facing, never shown in the chat. */
const guardText = (attemptId: string) =>
	`[Engine] No give_feedback for attempt [${attemptId}]. The user has seen no feedback on that card: call give_feedback now.`;

/** An open card: live (a tool waits for resolve/reject) or restored after a restart (Plans/card-restore.md §C). */
type PendingCard =
	| { kind: CardKind; resolve: (a: unknown) => void; reject: (e: Error) => void; restored?: undefined }
	| { kind: CardKind; restored: CardRestore };

/** A tool result in pi's shape (text and image content; same as pi builds for a tool's return or throw). */
function toolResultMessage(id: string, name: string, result: { content: unknown; details?: unknown }, isError: boolean): ToolResultMsg {
	return { role: "toolResult", toolCallId: id, toolName: name, content: result.content, details: result.details, isError, timestamp: Date.now() } as ToolResultMsg;
}

/** The tool's own "not answered" text for a restored card that the user stopped. */
function notAnsweredText(restore: CardRestore, reason: string): string {
	if (restore.tool === "ask_mcq") return mcqNotAnswered(reason);
	if (restore.tool === FEEDBACK_TOOL) return reason;
	if (restore.tool === "ask_exercise") return exerciseNotAnswered(reason, (restore.state as ExerciseState).exercise_id);
	return writtenNotAnswered(reason);
}

/** A saved card can still be finished: its run is still active (tenta check: not finished). */
async function cardStillValid(c: cards.SavedCard): Promise<boolean> {
	try {
		const runId = (c.state as { run_id?: unknown } | null)?.run_id;
		if (typeof runId !== "string") return false;
		if (c.tool === "ask_written") return (await getGradingRun(runId)).status !== "finished";
		await getAnyActiveRun(runId);
		return true;
	} catch {
		return false;
	}
}

class Connection {
	private session: AgentSession | undefined;
	private unsubscribe: (() => void) | undefined;
	private agentName: string | undefined;
	/** Sandbox: the chat's model (claude / puppet); kept across role switches in the chat. */
	private modelChoice: ModelChoice = "claude";
	/** The open session's agent definition (set_model needs its Claude model). */
	private def: AgentDefinition | undefined;
	/** Saved chat of this connection (undefined until the first prompt). */
	private chatId: string | undefined;
	/** Open cards (MCQ / exercise / tenta card) waiting for an answer, by card id. */
	private readonly pending = new Map<string, PendingCard>();
	/** Free grading runs opened in this chat (closed when a new chat starts). */
	private freeRuns: string[] = [];
	/** Restored cards are open: the turn waits for their answers (no pi run is active). */
	private restoring = false;
	/** The restored turn continues (session.agent.prompt with the tool results; no pi run, so isStreaming stays false). */
	private continuing = false;
	/** The user pressed Stop in this turn: a card rejected by the abort drops its saved state. */
	private userStop = false;
	/** The restored turn's open calls in tool-call order, with their results once answered (terminate: the result ends the turn). */
	private restoredCalls: { id: string; name: string; restore: CardRestore; result?: ToolResultMsg; terminate?: boolean }[] = [];
	/** The guard's hidden reminder turn is starting or running (D7). */
	private guarding = false;
	/** This turn's cards of guarded runs (attempt ids) and the attempts that got give_feedback (D7). */
	private turnAsked: string[] = [];
	private readonly turnFed = new Set<string>();
	/** Attempts the guard already reminded the model about (once per card). */
	private readonly reminded = new Set<string>();
	/** Waiting for the running turn to end (its done). */
	private settledWaiters: (() => void)[] = [];

	/** A turn is running: a pi run, open restored cards or their continuation, or the guard's reminder. */
	private isBusy(): boolean {
		return !!this.session?.isStreaming || this.restoring || this.continuing || this.guarding;
	}

	/** Resolves when the running turn has sent its done (at once when idle). */
	private waitSettled(): Promise<void> {
		if (!this.isBusy()) return Promise.resolve();
		return new Promise((resolve) => this.settledWaiters.push(resolve));
	}

	/**
	 * Send a card and wait for its answer; rejects on Stop (signal), socket close or chat replaced. Saves the card for
	 * restore. msg undefined: already shown (a feedback box's follow-up).
	 */
	private ask<A>(kind: CardKind, id: string, msg: ServerMessage | undefined, signal: AbortSignal | undefined, restore: CardRestore): Promise<A> {
		const stopped = stoppedText(kind);
		return new Promise<A>((resolve, reject) => {
			if (signal?.aborted) return reject(new Error(stopped));
			if (this.ws.readyState !== this.ws.OPEN) return reject(new Error("The chat is closed."));
			const onAbort = () => {
				this.pending.delete(id);
				// Only Stop cancels a card for good; a dispose (new chat, switch, socket close) keeps it for restore.
				if (this.userStop && this.chatId) cards.deleteCard(this.chatId, id);
				reject(new Error(stopped));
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
			this.saveCard(kind, id, restore);
			if (msg) this.send(msg);
		});
	}

	/** Save a card's state for restore (no chat or no session file: the card simply isn't restorable). */
	private saveCard(kind: CardKind, id: string, restore: CardRestore): void {
		const file = this.session?.sessionManager.getSessionFile();
		if (!this.chatId || !file) return;
		try {
			cards.saveCard(this.chatId, { id, tool: restore.tool, kind, session_file: file, state: restore.state, asked_at: restore.askedAt.toISOString() });
		} catch (err) {
			console.warn(`[engine] saving card ${id}: ${(err as Error).message}`);
		}
	}

	/** Resolve an open card with the user's answer (a restored card is finished here). Its saved state is deleted first. */
	private answer(kind: CardKind, id: string, value: unknown): void {
		const p = this.pending.get(id);
		if (!p || p.kind !== kind) throw new Error("This card is no longer open.");
		this.pending.delete(id);
		if (this.chatId) cards.deleteCard(this.chatId, id);
		if (p.restored) void this.finishRestored(id, p.restored, value);
		else p.resolve(value);
	}

	/**
	 * A restored card was answered: run the tool's second half, send its tool_end, and once every restored card has its
	 * result, continue the turn with them (Plans/card-restore.md §C4).
	 */
	private async finishRestored(id: string, restore: CardRestore, value: unknown): Promise<void> {
		const session = this.session;
		const call = this.restoredCalls.find((c) => c.id === id);
		if (!session || !call) return;
		const opts = { askedAt: restore.askedAt, answeredAt: new Date(), restored: true };
		let result: { content: unknown; details?: unknown };
		let isError = false;
		try {
			if (restore.tool === "ask_mcq") result = await finishMcq(id, restore.state as McqState, value as McqAnswer, this.ui, opts);
			else if (restore.tool === "ask_exercise") result = await finishExercise(id, restore.state as ExerciseState, value as ExerciseAnswer, this.ui, opts);
			else if (restore.tool === FEEDBACK_TOOL) result = await finishFollowUp(id, restore.state as FollowUpState, value as FollowUpAnswer, this.ui);
			else result = await finishWritten(restore.state as WrittenState, value as WrittenAnswer);
		} catch (err) {
			// Same as pi's result for a thrown tool error.
			result = { content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }], details: {} };
			isError = true;
		}
		// The chat was closed, or Stop ended the restored turn, while the tool finished.
		if (this.session !== session || !this.restoring || this.continuing || call.result) return;
		call.result = toolResultMessage(id, call.name, result, isError);
		call.terminate = !isError && (result as { terminate?: boolean }).terminate === true;
		this.sendToolEnd(call.result);
		if (!this.restoredCalls.every((c) => c.result)) return;
		// Every result ends the turn (pi's rule; e.g. a skipped follow-up): no model call.
		if (this.restoredCalls.every((c) => c.terminate)) this.endRestored(session);
		else await this.continueRestored(session);
	}

	/** All restored results end the turn: write them to the session like a live turn, without a model request. */
	private endRestored(session: AgentSession): void {
		const results = this.restoredCalls.map((c) => c.result!);
		this.restoredCalls = [];
		for (const r of results) session.sessionManager.appendMessage(r);
		session.agent.state.messages = [...session.agent.state.messages, ...results];
		this.restoring = false;
		this.settle(session, false);
	}

	/**
	 * A turn ended (agent_settled, or a restored turn's end): send done, unless the guard (D7) finds a card of a guarded
	 * run without give_feedback that wasn't reminded yet. Then the done is held back and the model gets the hidden
	 * reminder in a new turn (whose own settle sends the done).
	 */
	private settle(session: AgentSession, aborted: boolean): void {
		if (this.session !== session) return;
		this.guarding = false;
		const attempt = aborted ? undefined : this.unansweredAttempt(session);
		if (!attempt) {
			this.send({ type: "done", aborted });
			return;
		}
		this.reminded.add(attempt);
		this.guarding = true;
		// After pi has finished emitting agent_settled.
		setTimeout(() => {
			if (this.session !== session || !this.guarding) return;
			if (this.userStop) {
				this.guarding = false;
				this.send({ type: "done", aborted: true });
				return;
			}
			session.prompt(guardText(attempt), { expandPromptTemplates: false }).catch((err: unknown) => {
				if (this.session !== session) return;
				this.guarding = false;
				this.send({ type: "error", message: (err as Error).message ?? String(err) });
				this.send({ type: "done", aborted: false });
			});
		}, 0);
	}

	/** The guard: the first card of this turn (guarded run) without give_feedback and not reminded yet, after a turn that ended normally. */
	private unansweredAttempt(session: AgentSession): string | undefined {
		const last = [...session.messages].reverse().find((m) => m.role === "assistant");
		if (last?.role === "assistant" && (last.stopReason === "error" || last.stopReason === "aborted")) return undefined;
		return this.turnAsked.find((a) => !this.turnFed.has(a) && !this.reminded.has(a));
	}

	/** The guard's bookkeeping from a tool_end (live or restored). */
	private track(msg: Extract<ServerMessage, { type: "tool_end" }>): void {
		if (msg.isError) return;
		const d = (msg.details ?? {}) as { attempt_id?: unknown; run_kind?: unknown };
		if (typeof d.attempt_id !== "string" || d.attempt_id === "?") return;
		if ((msg.name === "ask_mcq" || msg.name === "ask_exercise") && typeof d.run_kind === "string" && GUARDED_RUN_KINDS.has(d.run_kind)) {
			if (!this.turnAsked.includes(d.attempt_id)) this.turnAsked.push(d.attempt_id);
		} else if (msg.name === FEEDBACK_TOOL) this.turnFed.add(d.attempt_id);
	}

	/** A new turn: the guard starts counting again. */
	private resetTurn(): void {
		this.turnAsked = [];
		this.turnFed.clear();
	}

	/** tool_end for a result added outside a pi run (as translate() builds it from tool_execution_end). */
	private sendToolEnd(r: ToolResultMsg): void {
		const details = r.details;
		this.send({
			type: "tool_end",
			id: r.toolCallId,
			name: r.toolName,
			isError: r.isError,
			result: toolResultText(r),
			...(details && typeof details === "object" ? { details } : {}),
		});
	}

	/** All restored cards are answered: continue the turn with their results in tool-call order. */
	private async continueRestored(session: AgentSession): Promise<void> {
		const results = this.restoredCalls.map((c) => c.result!);
		this.restoredCalls = [];
		this.continuing = true;
		this.userStop = false;
		try {
			await session.agent.prompt(results);
		} catch (err) {
			if (this.session === session) this.send({ type: "error", message: (err as Error).message ?? String(err) });
		}
		if (this.session !== session) return;
		const last = [...session.messages].reverse().find((m) => m.role === "assistant");
		this.restoring = false;
		this.continuing = false;
		this.settle(session, last?.role === "assistant" && last.stopReason === "aborted");
	}

	/**
	 * Stop on restored cards before they were all answered (§C5): the unanswered ones get the tool's "Stopped by the
	 * user" error (answered ones keep their real result), written to the session like a live Stop; no model request.
	 */
	private stopRestored(): void {
		const session = this.session;
		if (!session) return;
		const calls = this.restoredCalls;
		this.restoredCalls = [];
		for (const c of calls) {
			if (this.chatId) cards.deleteCard(this.chatId, c.id);
			this.pending.delete(c.id);
			if (c.result) continue;
			const feedback = c.restore.tool === FEEDBACK_TOOL;
			if (feedback) this.send({ type: "feedback_update", id: c.id, follow_up: { question: (c.restore.state as FollowUpState).question, state: "aborted" } });
			const stopped = feedback ? FOLLOW_UP_STOPPED : STOPPED;
			c.result = toolResultMessage(c.id, c.name, { content: [{ type: "text", text: notAnsweredText(c.restore, stopped) }], details: {} }, true);
			this.sendToolEnd(c.result);
		}
		const results = calls.map((c) => c.result!);
		for (const r of results) session.sessionManager.appendMessage(r);
		session.agent.state.messages = [...session.agent.state.messages, ...results];
		this.restoring = false;
		this.send({ type: "done", aborted: true });
	}

	/** Interactive UI for this connection's chat sessions (ask_mcq, ask_exercise, ask_written, give_feedback). */
	private readonly ui: ToolUi = {
		askMcq: (card: McqCard, signal, restore) => this.ask<McqAnswer>("mcq", card.id, { type: "mcq", ...card }, signal, restore),
		showResult: (id, result, attemptId) => this.send({ type: "mcq_result", id, ...(attemptId ? { attempt_id: attemptId } : {}), ...result }),
		askExercise: (card: ExerciseCard, signal, restore) => this.ask<ExerciseAnswer>("exercise", card.id, { type: "exercise", ...card }, signal, restore),
		showExerciseResult: (id, result, attemptId) => this.send({ type: "exercise_result", id, ...(attemptId ? { attempt_id: attemptId } : {}), ...result }),
		showFeedback: (box) => this.send({ type: "feedback", ...box }),
		updateFeedback: (id, followUp) => this.send({ type: "feedback_update", id, follow_up: followUp }),
		askFollowUp: (id, signal, restore) =>
			this.ask<FollowUpAnswer>("follow_up", id, undefined, signal, restore).catch((err: unknown) => {
				// Stop closes the box as Avbruten (D6); a closed chat keeps it restorable.
				if (this.userStop) this.send({ type: "feedback_update", id, follow_up: { question: (restore.state as FollowUpState).question, state: "aborted" } });
				throw err;
			}),
		cardIdForAttempt: (attemptId) => {
			const chat = this.chatId ? chats.readChat(this.chatId) : undefined;
			for (const ev of [...(chat?.events ?? [])].reverse()) {
				if (ev.kind === "server" && (ev.msg.type === "exercise_result" || ev.msg.type === "mcq_result") && ev.msg.attempt_id === attemptId) return ev.msg.id;
			}
			return undefined;
		},
		askWritten: (card: WrittenCard, signal, restore) => this.ask<WrittenAnswer>("written", card.id, { type: "written", ...card }, signal, restore),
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
		if (msg.type === "tool_end") this.track(msg);
		if (this.chatId && (LOGGED.has(msg.type) || (msg.type === "started" && msg.auto_prompt))) {
			chats.appendEvent(this.chatId, { kind: "server", msg });
		}
		if (this.ws.readyState === this.ws.OPEN) this.ws.send(JSON.stringify(msg));
		if (msg.type === "done") {
			const waiters = this.settledWaiters;
			this.settledWaiters = [];
			for (const w of waiters) w();
		}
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
		for (const p of this.pending.values()) if (!p.restored) p.reject(new Error(reason));
		this.pending.clear();
	}

	/**
	 * Close the pi session. It is disposed first (saving stops), then the open cards are rejected, so no error
	 * result is saved and the cards stay restorable (Plans/card-restore.md §C2).
	 */
	private disposeSession(): void {
		this.unsubscribe?.();
		this.unsubscribe = undefined;
		if (this.session) unregisterPuppetSession(this.session.sessionId);
		this.session?.dispose();
		this.session = undefined;
		this.rejectPending("The chat was closed before the card was answered.");
		this.restoring = false;
		this.continuing = false;
		this.guarding = false;
		this.restoredCalls = [];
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
					this.modelChoice = validModel(msg.model);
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
					await this.drillNext(msg.difficulty);
					break;
				case "teach_next":
					this.teachNext(msg.action);
					break;
				case "resume":
					this.modelChoice = validModel(msg.model);
					await this.resume(msg.chat, msg.agent);
					break;
				case "set_model":
					await this.setModel(validModel(msg.model));
					break;
				case "prompt":
					await this.prompt(msg.text, msg.images ?? [], msg.files ?? [], msg.display_files ?? []);
					break;
				case "abort":
					this.userStop = true;
					if (this.restoring && !this.continuing) this.stopRestored();
					else await this.session?.abort();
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
				case "follow_up_answer": {
					if (msg.text !== null && (typeof msg.text !== "string" || !msg.text.trim())) throw new Error("Skriv ett svar eller tryck Hoppa över.");
					const text = msg.text === null ? null : msg.text.trim();
					if (this.pending.get(msg.id)?.kind === "follow_up") this.log({ kind: "follow_up_answer", id: msg.id, text });
					this.answer("follow_up", msg.id, (text === null ? { skipped: "hoppa" } : { text }) satisfies FollowUpAnswer);
					break;
				}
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
			if ((msg.type === "prompt" || msg.type === "drill_next" || msg.type === "teach_next" || msg.type === "mock_submit" || msg.type === "card_submit") && !this.isBusy()) this.send({ type: "done", aborted: false });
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
			model: this.modelChoice,
		});
		this.session = session;
		this.agentName = def.name;
		this.def = def;
		if (config.sandbox) {
			registerPuppetSession(session.sessionId, {
				agent: def.name,
				chatId: () => (this.session === session ? (this.chatId ?? null) : null),
				warn: (text) => {
					if (this.session === session) this.send({ type: "toast", text, level: "warning" });
				},
			});
		}
		this.unsubscribe = session.subscribe((event) => {
			// The turn's done goes through the guard (D7).
			if (event.type === "agent_settled") return this.settle(session, event.aborted);
			const out = translate(event);
			if (out) this.send(out);
			// Sandbox: a puppet reply's prototype blocks follow its text (Plans/sandbox-plan.md step 4).
			if (event.type === "message_end" && event.message.role === "assistant" && event.message.provider === PUPPET_PROVIDER) {
				for (const p of takePrototypes(event.message.responseId)) this.send({ type: "prototype", id: randomUUID(), ...p });
			}
		});
		return session;
	}

	/** Sandbox: switch the open chat's model (Claude: the agent's model and thinking level). Only when idle. */
	private async setModel(choice: ModelChoice): Promise<void> {
		const session = this.session;
		if (!session || !this.def) throw new Error("No active chat. Start one first.");
		if (this.isBusy()) throw new Error("The agent is still answering. Stop it or wait.");
		const model = await modelForChoice(this.def, choice);
		await session.setModel(model);
		if (choice === "claude") session.setThinkingLevel(this.def.thinking);
		this.modelChoice = choice;
		this.send({ type: "model_set", model: `${session.model?.provider}/${session.model?.id}`, thinking: session.thinkingLevel });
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
		const restored = await this.restorableCards(session, chat.meta.id);
		if (this.session !== session) return; // replaced while checking
		if (!restored) {
			this.send({ type: "history", events: chat.events, interrupted: isInterrupted(chat.events) });
			return;
		}
		this.send({ type: "history", events: chat.events, interrupted: true, restored: restored.map((c) => c.id) });
		this.resetTurn();
		this.restoredCalls = restored.map((c) => ({ id: c.id, name: c.tool, restore: { tool: c.tool, state: c.state, askedAt: new Date(c.asked_at) } }));
		for (const c of this.restoredCalls) this.pending.set(c.id, { kind: restored.find((x) => x.id === c.id)!.kind, restored: c.restore });
		this.restoring = true;
	}

	/**
	 * The saved cards that reopen the last turn (§C3), in tool-call order: the session ends with an assistant tool-use
	 * message whose every call is a card saved for this session file and still valid. Otherwise undefined (today's behaviour).
	 */
	private async restorableCards(session: AgentSession, chatId: string): Promise<cards.SavedCard[] | undefined> {
		try {
			const last = session.messages.at(-1);
			if (!last || last.role !== "assistant" || last.stopReason !== "toolUse") return undefined;
			const calls = last.content.filter((c) => c.type === "toolCall");
			if (calls.length === 0) return undefined;
			const file = session.sessionManager.getSessionFile();
			const out: cards.SavedCard[] = [];
			for (const call of calls) {
				const c = cards.getCard(chatId, call.id);
				if (!c || !file || c.session_file !== file || c.tool !== call.name) return undefined;
				out.push(c);
			}
			for (const c of out) if (!(await cardStillValid(c))) return undefined;
			return out;
		} catch {
			return undefined;
		}
	}

	private async prompt(text: string, images: { data: string; mimeType: string }[], files: string[], displayFiles: string[]): Promise<void> {
		if (!this.session) throw new Error("No active chat. Start one first.");
		if (this.isBusy()) throw new Error("The agent is still answering. Stop it or wait.");
		this.ensureChat(text || displayFiles[0] || "(bild)");
		revokePhoneTokens(this, (t) => t.kind === "composer");
		this.log({ kind: "user", text, images, files: displayFiles });
		if (files.length) text = `${text}\n\nBifogade filer: ${files.join(", ")}`.trim();
		await this.run(text, images);
	}

	/**
	 * Driller chats: "Nästa uppgift". The server composes the prompt. A waiting follow-up question is skipped first
	 * (answered with skipped: next); the prompt is sent once that turn has settled.
	 */
	private async drillNext(difficulty: DrillDifficulty): Promise<void> {
		if (!this.session || this.agentName !== SEED_AGENT.drill) throw new Error("Nästa uppgift only works in a Driller chat.");
		if (!validDifficulty(difficulty)) throw new Error(`Unknown difficulty "${String(difficulty)}".`);
		const followUp = [...this.pending.entries()].find(([, p]) => p.kind === "follow_up");
		if (followUp) {
			const settled = this.waitSettled();
			this.answer("follow_up", followUp[0], { skipped: "next" } satisfies FollowUpAnswer);
			await settled;
		}
		if (this.isBusy()) throw new Error("The agent is still answering. Stop it or wait.");
		const text = `Nästa uppgift · nivå: ${DIFFICULTY_SV[difficulty]}`;
		this.ensureChat(text);
		this.send({ type: "auto_prompt", text });
		// Not awaited: card answers must keep flowing while the turn runs.
		void this.run(text, []).catch((err) => {
			this.send({ type: "error", message: (err as Error).message ?? String(err) });
			this.send({ type: "done", aborted: false });
		});
	}

	/** Teacher chats: Testa mig / Fortsätt (Plans/conversation-flow-plan.md 2.1). Only when idle; the server sends the fixed prompt. */
	private teachNext(action: keyof typeof TEACH_PROMPT): void {
		if (!this.session || this.agentName !== SEED_AGENT.teach) throw new Error("Testa mig / Fortsätt only work in a Teacher chat.");
		if (this.isBusy()) throw new Error("The agent is still answering. Stop it or wait.");
		const text = Object.hasOwn(TEACH_PROMPT, action) ? TEACH_PROMPT[action] : undefined;
		if (!text) throw new Error(`Unknown action "${String(action)}".`);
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
		if (this.isBusy()) throw new Error("The agent is still answering. Stop it or wait.");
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
		if (this.isBusy()) throw new Error("The agent is still answering. Stop it or wait.");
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
		this.userStop = false;
		this.resetTurn();
		await session.prompt(text, {
			images: images.map((i) => ({ type: "image" as const, data: i.data, mimeType: i.mimeType })),
			expandPromptTemplates: false,
		});
	}
}

/** The chat WebSocket's upgrade handler (/ws; other upgrade paths are rejected). index.ts routes upgrades here. */
export function createUpgradeHandler(): (req: IncomingMessage, socket: Duplex, head: Buffer) => void {
	const chat = new WebSocketServer({ noServer: true });
	chat.on("connection", (ws) => new Connection(ws));
	return (req, socket, head) => {
		const { pathname } = new URL(req.url ?? "/", "http://localhost");
		if (pathname !== "/ws") return void socket.destroy();
		chat.handleUpgrade(req, socket, head, (ws) => chat.emit("connection", ws, req));
	};
}
