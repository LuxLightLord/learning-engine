/**
 * One open chat on the server (Archive/chat-runtime-plan.md): the pi session, its open cards, card-restore, the
 * give_feedback guard (D7), Stop, the puppet registration and the free grading runs. Several viewers (sockets, ws.ts)
 * may show the same runtime; everyone may act, the first action counts (R2). A turn keeps running without viewers;
 * only Stop (and delete) ends it. The registry (registry.ts) owns the open runtimes.
 */
import { randomUUID } from "node:crypto";
import type { AgentSession, AgentSessionEvent, FileEntry } from "@earendil-works/pi-coding-agent";
import { createSessionForAgent, modelForChoice } from "../agentSession.ts";
import { config } from "../config.ts";
import { clearPreset, parseReply, presetReply, PUPPET_PROVIDER, registerPuppetSession, takePrototypes, unregisterPuppetSession } from "../sandbox/puppet.ts";
import type {
	ChatEvent,
	DrillDifficulty,
	ExampleStepState,
	ExerciseAnswer,
	ExerciseCard,
	ImageAttachment,
	McqAnswer,
	McqCard,
	ModelChoice,
	ServerMessage,
	SessionSeed,
	WrittenAnswer,
	WrittenCard,
} from "../protocol.ts";
import { findSubject, getSubjectById, isUuid, loadGraph, resolveTopic } from "../graph/store.ts";
import { DIFFICULTY_SV, DRILL_DIFFICULTIES, findActiveTeachingRun, getAnyActiveRun } from "../teaching/store.ts";
import * as chats from "./store.ts";
import * as cards from "./cards.ts";
import type { CardKind } from "./cards.ts";
import { finishMcq, mcqNotAnswered, type McqState } from "../mastery/tools.ts";
import { exerciseNotAnswered, type ExerciseState, finishExercise } from "../teaching/tools.ts";
import { finishWritten, writtenNotAnswered, type WrittenState } from "../grading/tools.ts";
import { ANSWER_STEP_TOOL, EXAMPLE_FEEDBACK_TOOL, getExample, setStepState, SHOW_EXAMPLE_TOOL, type WorkedExample } from "../teaching/examples.ts";
import {
	bundle,
	choiceLine,
	completeMessages,
	explainGuardText,
	explainPrompt,
	pauseRefusal,
	questionPrompt,
	questionReminder,
	queueFromEvents,
	skipLine,
	traceLine,
} from "../teaching/exampleLines.ts";
import { FEEDBACK_TOOL, finishFollowUp, FOLLOW_UP_STOPPED, type FollowUpAnswer, type FollowUpState } from "../teaching/feedback.ts";
import type { CardRestore, ToolUi } from "../tools/registry.ts";
import { AgentLoadError, type AgentDefinition, loadAgent } from "../vault/agents.ts";
import { jobRunner } from "../jobs/runner.ts";
import { downscaleForModel, revokePhoneTokens, revokePhoneTokensWhere } from "../phone.ts";
import { examLabel, finishFreeRuns, getExam, getGradingRun, getMockRun, mockProblems, mockTimer, updateGradingRun } from "../grading/store.ts";
import { cardLabel, getCard } from "../memorize/store.ts";
import { ToolError } from "../tools/util.ts";

/** Role that receives final import reports in its open chats. */
const REPORT_AGENT = "Extractor";
/** Roles of a seeded start (course graph: Starta / Kalibrera om / Undervisa / Fortsätt med Teachern / Drilla / Till tentan / Provtenta). */
export const SEED_AGENT: Record<SessionSeed["kind"], string> = {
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
export const MAX_PHOTOS = 12;

/** Refusal texts (R16): an action failed because of the chat's state (someone else was first). */
const REFUSED_CARD = "Kortet besvarades redan i en annan flik.";
const REFUSED_BUSY = "Agenten svarar redan (i en annan flik).";
/** Sandbox push refusals (Archive/sandbox-fixes-plan.md Phase 2). */
const REFUSED_PUSH_CLAUDE = "Chatten använder Claude: kör `model puppet` först.";
const REFUSED_PUSH_BUSY = "Chatten är upptagen (arbetar / väntar på ett kort). Använd `wait`/`reply`, eller vänta.";

/** An action failed because of the chat's state: a `refused` toast to the acting viewer only, never logged (R16). */
export class Refused extends Error {}

/** A socket showing the runtime (ws.ts Viewer). */
export interface ChatViewer {
	send(msg: ServerMessage): void;
}

/** The registry's hooks (registry.ts). */
export interface RuntimeHooks {
	/** The chat got its id (first prompt / auto prompt): the runtime is now shared. */
	saved(rt: ChatRuntime): void;
	/** A turn ended (its done was sent): the R4 check. */
	settled(rt: ChatRuntime): void;
	/** Something that may change the chat's status happened (chats_status is debounced). */
	changed(): void;
}

export const validDifficulty = (d: unknown): d is DrillDifficulty => typeof d === "string" && (DRILL_DIFFICULTIES as string[]).includes(d);

/**
 * The first prompt of a seeded start, and the saved chat's title. Drill: "Drilla <name> [id], … (<subject>) · nivå: <level>"
 * (the ids let the Driller pass them to start_drill; the title leaves them out), plus " · efter undervisning [<run id>]"
 * for a drill started from the Teacher's item-done box. label: the divider label when switching to the seed in a chat.
 */
export async function seedPrompt(s: SessionSeed): Promise<{ prompt: string; title: string; label: string }> {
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
export function validImages(x: unknown): x is ImageAttachment[] {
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
	"example",
	"example_update",
	"example_turn",
	"written",
	"context_reset",
	"auto_prompt",
	"prototype",
	"model_set",
]);

/** The last turn never finished: a prompt (user or auto_prompt) after the last done. */
export function isInterrupted(events: ChatEvent[]): boolean {
	let lastPrompt = -1;
	let lastDone = -1;
	events.forEach((ev, i) => {
		if (
			ev.kind === "user" ||
			(ev.kind === "server" && ((ev.msg.type === "started" && ev.msg.auto_prompt) || ev.msg.type === "auto_prompt" || ev.msg.type === "example_turn"))
		)
			lastPrompt = i;
		else if (ev.kind === "server" && ev.msg.type === "done") lastDone = i;
	});
	return lastPrompt > lastDone;
}

/**
 * The chat's current role (Archive/resume-switched-role.md): the last non-resumed `started` event (role
 * switches log one), else the start role. Resumed ones are skipped: older resumes logged the start role.
 */
export function currentRole(events: ChatEvent[], startRole: string): string {
	for (let i = events.length - 1; i >= 0; i--) {
		const ev = events[i];
		if (ev.kind === "server" && ev.msg.type === "started" && !ev.msg.resumed) return ev.msg.agent;
	}
	return startRole;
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
			// show_example's args take long to write: the player's placeholder shows from the call's first token (not saved).
			if (e.type === "toolcall_start") {
				const call = e.partial.content[e.contentIndex];
				if (call?.type === "toolCall" && call.name === SHOW_EXAMPLE_TOOL && call.id) return { type: "tool_streaming", id: call.id, name: call.name };
			}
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

/** Worked examples (Archive/worked-examples-plan.md): refusal texts. */
const REFUSED_OLD_EXAMPLE = "Exemplet hör till ett tidigare sammanhang i chatten.";
const REFUSED_EXPLAIN_WAITING = "En förklaring väntar redan på Teachern.";

/**
 * The side session's start: the main session's current branch (system prompt and tools included) under a new session id,
 * without a turn in progress; the same request prefix as the main session, so the prompt cache hits.
 */
function sideEntries(main: AgentSession): FileEntry[] {
	const sm = main.sessionManager;
	const header = sm.getHeader();
	const branch = completeMessages(sm.getBranch(), (e) => (e.type === "message" ? (e.message as { role: string }) : undefined));
	return [...(header ? [{ ...header, id: randomUUID() }] : []), ...branch];
}

/** The side session's token use (the prompt cache should hit: cacheRead ≈ the copied context). */
function logSideUsage(side: AgentSession, from: number): void {
	const u = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	for (const m of side.messages.slice(from)) {
		if (m.role !== "assistant") continue;
		u.input += m.usage?.input ?? 0;
		u.output += m.usage?.output ?? 0;
		u.cacheRead += m.usage?.cacheRead ?? 0;
		u.cacheWrite += m.usage?.cacheWrite ?? 0;
	}
	console.log(`[engine] step question side session: input ${u.input}, cacheRead ${u.cacheRead}, cacheWrite ${u.cacheWrite}, output ${u.output}`);
}

/** The last assistant message ended normally (not an error or Stop): the guards may remind. */
function endedNormally(session: AgentSession): boolean {
	const last = [...session.messages].reverse().find((m) => m.role === "assistant");
	return !(last?.role === "assistant" && (last.stopReason === "error" || last.stopReason === "aborted"));
}

/** An open card: live (a tool waits for resolve/reject) or restored after a restart (Archive/card-restore.md §C). */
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

/**
 * A saved card can still be finished: its run is still active (tenta check: not finished). gone: it definitely can't
 * (no run id, or the DB says the run is finished / unknown: a ToolError); unknown: the check failed (e.g. Supabase
 * unreachable), so the card is kept.
 */
async function cardValidity(c: cards.SavedCard): Promise<"valid" | "gone" | "unknown"> {
	const runId = (c.state as { run_id?: unknown } | null)?.run_id;
	if (typeof runId !== "string") return "gone";
	try {
		if (c.tool === "ask_written") return (await getGradingRun(runId)).status !== "finished" ? "valid" : "gone";
		await getAnyActiveRun(runId);
		return "valid";
	} catch (err) {
		return err instanceof ToolError ? "gone" : "unknown";
	}
}

export class ChatRuntime {
	/** The sockets showing this chat. */
	readonly viewers = new Set<ChatViewer>();
	/** Disposed (removed from memory, deleted, or a private chat its tab left): ignores everything. */
	disposed = false;
	/** Set while the runtime is being reopened from disk (registry.join); joiners wait for it. */
	creating: Promise<void> | undefined;
	/** Sandbox remote control: commands using the runtime without a tab (registry.ensure/release); it stays in memory meanwhile. */
	holds = 0;
	/** A turn's session.prompt was called but pi's run isn't active yet (its preflight): counts as busy. */
	private starting = 0;
	private session: AgentSession | undefined;
	private unsubscribe: (() => void) | undefined;
	private agentName: string | undefined;
	/** Sandbox: the chat's model (claude / puppet); kept across role switches in the chat. */
	private modelChoice: ModelChoice;
	/** The open session's agent definition (set_model needs its Claude model). */
	private def: AgentDefinition | undefined;
	/** Saved chat (undefined until the first prompt: a private chat of one tab, R8). */
	private chatId: string | undefined;
	private chatTitle = "";
	/** The saved chat's start role (as in Chattar). */
	private chatAgent = "";
	/** Open cards (MCQ / exercise / tenta card) waiting for an answer, by card id. */
	private readonly pending = new Map<string, PendingCard>();
	/** Free grading runs opened in this chat (closed when the runtime is removed or deleted). */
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
	/** Worked examples: hidden lines for the next prompt (quick choices, skips, step-question traces); also in the transcript. */
	private exampleLines: string[] = [];
	/** A Förklara answer waiting for the running turn to end (Stop clears it). */
	private queuedExplain: { id: string; step: number; prompt: string } | undefined;
	/** The running hidden Förklara turn; the guard reminds once if it ends without give_example_feedback. */
	private explainTurn: { id: string; step: number; fed: boolean; reminded: boolean } | undefined;
	/** Fråga om steget: the examples with a question being answered, and the side sessions (disposed with the runtime). */
	private readonly asking = new Set<string>();
	private readonly sideSessions = new Set<AgentSession>();
	private readonly offJobs: () => void;

	constructor(
		modelChoice: ModelChoice,
		private readonly hooks: RuntimeHooks,
	) {
		this.modelChoice = modelChoice;
		// Extractor chats receive final import reports.
		this.offJobs = jobRunner.subscribe({
			state: () => undefined,
			toast: () => undefined,
			report: (subject, text) => {
				if (this.agentName === REPORT_AGENT) this.send({ type: "report", subject, text });
			},
		});
	}

	/** The saved chat's id (undefined: private, unsaved). */
	get id(): string | undefined {
		return this.chatId;
	}

	get title(): string {
		return this.chatTitle;
	}

	get agent(): string {
		return this.chatAgent;
	}

	/** The open session's role (a switch changes it; agent is the start role). */
	get role(): string | undefined {
		return this.agentName;
	}

	/** The open cards (live or restored): id + kind. */
	openCards(): { id: string; kind: CardKind }[] {
		return [...this.pending.entries()].map(([id, p]) => ({ id, kind: p.kind }));
	}

	/** waiting: an open card (live or restored); working: busy without an open card; undefined: idle. */
	status(): "working" | "waiting" | undefined {
		if (this.pending.size > 0) return "waiting";
		if (this.isBusy()) return "working";
		return undefined;
	}

	/** Sandbox: the chat's model choice. */
	get model(): ModelChoice {
		return this.modelChoice;
	}

	/** A turn is running: a pi run, open restored cards or their continuation, or the guard's reminder. */
	isBusy(): boolean {
		return !!this.session?.isStreaming || this.starting > 0 || this.restoring || this.continuing || this.guarding;
	}

	/** The card is open (live or restored) with this kind. */
	isOpenCard(id: string, kind: CardKind): boolean {
		return this.pending.get(id)?.kind === kind;
	}

	/** Resolves when the running turn has sent its done (at once when idle). */
	private waitSettled(): Promise<void> {
		if (!this.isBusy()) return Promise.resolve();
		return new Promise((resolve) => this.settledWaiters.push(resolve));
	}

	/**
	 * Send a card and wait for its answer; rejects on Stop (signal) or when the runtime is disposed. Saves the card for
	 * restore. msg undefined: already shown (a feedback box's follow-up).
	 */
	private ask<A>(kind: CardKind, id: string, msg: ServerMessage | undefined, signal: AbortSignal | undefined, restore: CardRestore): Promise<A> {
		const stopped = stoppedText(kind);
		return new Promise<A>((resolve, reject) => {
			if (signal?.aborted) return reject(new Error(stopped));
			if (this.disposed) return reject(new Error("The chat is closed."));
			const onAbort = () => {
				this.pending.delete(id);
				// Only Stop cancels a card for good; a dispose (delete, Engine shutdown) keeps it for restore.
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
			else this.hooks.changed();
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
		if (!p || p.kind !== kind) throw new Refused(REFUSED_CARD);
		this.pending.delete(id);
		if (this.chatId) cards.deleteCard(this.chatId, id);
		this.hooks.changed();
		if (p.restored) void this.finishRestored(id, p.restored, value);
		else p.resolve(value);
	}

	/**
	 * A restored card was answered: run the tool's second half, send its tool_end, and once every restored card has its
	 * result, continue the turn with them (Archive/card-restore.md §C4).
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
		const reminder = aborted ? undefined : this.reminder(session);
		if (!reminder) {
			this.send({ type: "done", aborted });
			return;
		}
		this.guarding = true;
		// After pi has finished emitting agent_settled.
		setTimeout(() => {
			if (this.session !== session || !this.guarding) return;
			if (this.userStop) {
				this.guarding = false;
				this.send({ type: "done", aborted: true });
				return;
			}
			session.prompt(reminder, { expandPromptTemplates: false }).catch((err: unknown) => {
				if (this.session !== session) return;
				this.guarding = false;
				this.send({ type: "error", message: (err as Error).message ?? String(err) });
				this.send({ type: "done", aborted: false });
			});
		}, 0);
	}

	/**
	 * The guards' hidden reminder after a turn that ended normally, once each: a card of a guarded run without
	 * give_feedback (D7), else a Förklara turn without give_example_feedback.
	 */
	private reminder(session: AgentSession): string | undefined {
		const attempt = this.unansweredAttempt(session);
		if (attempt) {
			this.reminded.add(attempt);
			return guardText(attempt);
		}
		const t = this.explainTurn;
		if (t && !t.fed && !t.reminded && endedNormally(session)) {
			t.reminded = true;
			return explainGuardText(t.id, t.step);
		}
		return undefined;
	}

	/** The guard: the first card of this turn (guarded run) without give_feedback and not reminded yet, after a turn that ended normally. */
	private unansweredAttempt(session: AgentSession): string | undefined {
		if (!endedNormally(session)) return undefined;
		return this.turnAsked.find((a) => !this.turnFed.has(a) && !this.reminded.has(a));
	}

	/** The guard's bookkeeping from a tool_end (live or restored). */
	private track(msg: Extract<ServerMessage, { type: "tool_end" }>): void {
		if (msg.isError) return;
		if (msg.name === EXAMPLE_FEEDBACK_TOOL) {
			const d = (msg.details ?? {}) as { example_id?: unknown; step?: unknown };
			const t = this.explainTurn;
			if (t && d.example_id === t.id && d.step === t.step) t.fed = true;
			return;
		}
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

	/** Interactive UI for this chat's sessions (ask_mcq, ask_exercise, ask_written, give_feedback). */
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
		showExample: (view) => this.send({ type: "example", ...view }),
		updateExample: (id, step, state) => this.send({ type: "example_update", id, step, state }),
	};

	/** Log once (chat messages) and send to every viewer. */
	send(msg: ServerMessage): void {
		if (this.disposed) return;
		if (msg.type === "tool_end") this.track(msg);
		if (this.chatId && (LOGGED.has(msg.type) || (msg.type === "started" && msg.auto_prompt))) {
			chats.appendEvent(this.chatId, { kind: "server", msg });
		}
		for (const v of this.viewers) v.send(msg);
		this.hooks.changed();
		if (msg.type === "done") {
			this.endExplainTurn();
			// A Förklara answer that waited for this turn starts its own turn (Stop cleared it).
			if (this.queuedExplain) setTimeout(() => this.startQueuedExplain(), 0);
			const waiters = this.settledWaiters;
			this.settledWaiters = [];
			for (const w of waiters) w();
			this.hooks.settled(this);
		}
	}

	/**
	 * Log a client-side event (user prompt, card answer) to the saved chat and echo it (chat_event): a user message to
	 * the other viewers (the sender shows its bubble already), a card answer to all (the server's answer is authoritative).
	 */
	private log(ev: ChatEvent, actor: ChatViewer | undefined): void {
		if (this.chatId) chats.appendEvent(this.chatId, ev);
		const msg: ServerMessage = { type: "chat_event", event: ev };
		for (const v of this.viewers) if (ev.kind !== "user" || v !== actor) v.send(msg);
		this.hooks.changed();
	}

	/** Create the saved chat (first prompt / auto_prompt) and tell the client its id. */
	private ensureChat(title: string): void {
		if (this.chatId || !this.agentName || this.disposed) return;
		const meta = chats.createChat(this.agentName, title);
		if (config.sandbox) chats.setModel(meta.id, this.modelChoice);
		this.chatId = meta.id;
		this.chatTitle = meta.title;
		this.chatAgent = meta.agent;
		const file = this.session?.sessionManager.getSessionFile();
		if (file) chats.addSession(meta.id, file);
		this.hooks.saved(this);
		this.send({ type: "chat_saved", chat_id: meta.id });
	}

	/** Remove the runtime: the session is closed (open cards stay restorable), free grading runs are closed. */
	dispose(): void {
		if (this.disposed) return;
		this.disposeSession();
		this.disposed = true;
		for (const s of this.sideSessions) s.dispose();
		this.sideSessions.clear();
		this.offJobs();
		this.closeFreeRuns();
		if (this.chatId) chats.flushChat(this.chatId);
		this.viewers.clear();
		const waiters = this.settledWaiters;
		this.settledWaiters = [];
		for (const w of waiters) w();
		this.hooks.changed();
	}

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
	 * result is saved and the cards stay restorable (Archive/card-restore.md §C2).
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
		this.queuedExplain = undefined;
		this.explainTurn = undefined;
	}

	/** The started message for the current session. */
	private startedMsg(def: AgentDefinition, session: AgentSession, extra: { auto_prompt?: string; resumed?: true } = {}): ServerMessage {
		return {
			type: "started",
			agent: def.name,
			model: `${session.model?.provider}/${session.model?.id}`,
			thinking: session.thinkingLevel,
			tools: session.getActiveToolNames(),
			uploads: def.uploads,
			chat_id: this.chatId ?? null,
			...extra,
		};
	}

	/**
	 * Start a session: re-reads the agent note from the vault each time. With autoPrompt (seeded start, switch) the
	 * server sends that first prompt itself. A switch (Drilla / Nästa item / Tillbaka till Teachern) continues the same
	 * saved chat in a new pi session.
	 */
	async start(agentName: string, autoPrompt?: string, opts: { title?: string } = {}): Promise<void> {
		this.disposeSession();
		for (const v of this.viewers) revokePhoneTokens(v);
		const def = loadAgent(agentName);
		if (!def.chat) throw new AgentLoadError([`Agent/${agentName}.md has chat: false (job role, not a chat role)`]);
		const session = await this.openSession(def);
		if (!session) return;
		if (this.chatId) {
			const file = session.sessionManager.getSessionFile();
			if (file) chats.addSession(this.chatId, file);
		}
		if (autoPrompt) this.ensureChat(opts.title ?? autoPrompt);
		this.send(this.startedMsg(def, session, autoPrompt ? { auto_prompt: autoPrompt } : {}));
		if (autoPrompt) this.runDetached(autoPrompt, []);
	}

	/** Create the pi session for an agent (or reopen sessionFile) and forward its events. undefined: disposed meanwhile. */
	private async openSession(def: AgentDefinition, sessionFile?: string): Promise<AgentSession | undefined> {
		const session = await createSessionForAgent(def, {
			toolContext: { ui: this.ui },
			sessionFile,
			model: this.modelChoice,
		});
		if (this.disposed) {
			session.dispose();
			return undefined;
		}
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
			// Sandbox: a puppet reply's prototype blocks follow its text (Archive/sandbox-plan.md step 4).
			if (event.type === "message_end" && event.message.role === "assistant" && event.message.provider === PUPPET_PROVIDER) {
				for (const p of takePrototypes(event.message.responseId)) this.send({ type: "prototype", id: randomUUID(), ...p });
			}
		});
		return session;
	}

	/** Sandbox: switch the chat's model (Claude: the agent's model and thinking level). Only when idle; every viewer gets model_set. */
	async setModel(choice: ModelChoice): Promise<void> {
		const session = this.session;
		if (!session || !this.def) throw new Error("No active chat. Start one first.");
		if (this.isBusy()) throw new Refused(REFUSED_BUSY);
		const model = await modelForChoice(this.def, choice);
		await session.setModel(model);
		if (choice === "claude") session.setThinkingLevel(this.def.thinking);
		this.modelChoice = choice;
		if (this.chatId) chats.setModel(this.chatId, choice);
		this.send({ type: "model_set", model: `${session.model?.provider}/${session.model?.id}`, thinking: session.thinkingLevel });
	}

	/**
	 * Reopen a saved chat from disk (registry.join): its latest pi session (model context), then `started` + the
	 * transcript replay for the first viewer, and the restored cards (card-restore).
	 */
	async resumeFrom(chat: { meta: chats.ChatMeta; events: ChatEvent[] }, def: AgentDefinition, viewer: ChatViewer | undefined): Promise<void> {
		this.chatId = chat.meta.id;
		this.chatTitle = chat.meta.title;
		this.chatAgent = chat.meta.agent;
		this.exampleLines = queueFromEvents(chat.events);
		const session = await this.openSession(def, chat.meta.sessions.at(-1));
		if (!session) return;
		const file = session.sessionManager.getSessionFile();
		if (file) chats.addSession(chat.meta.id, file);
		const toViewer = (msg: ServerMessage) => {
			if (viewer && this.viewers.has(viewer)) viewer.send(msg);
		};
		toViewer(this.startedMsg(def, session, { resumed: true }));
		const check = await this.restorableCards(session, chat.meta.id);
		if (this.session !== session || this.disposed) return; // replaced while checking
		// Saved cards that definitely can't be restored any more are deleted (R11: they'd count as "väntar").
		if (check.cleanup) cards.deleteCardsFile(chat.meta.id);
		const restored = check.cards;
		if (!restored) {
			this.hooks.changed();
			toViewer({ type: "history", events: chat.events, interrupted: isInterrupted(chat.events) });
			return;
		}
		toViewer({ type: "history", events: chat.events, interrupted: true, restored: restored.map((c) => c.id) });
		this.resetTurn();
		this.restoredCalls = restored.map((c) => ({ id: c.id, name: c.tool, restore: { tool: c.tool, state: c.state, askedAt: new Date(c.asked_at) } }));
		for (const c of this.restoredCalls) this.pending.set(c.id, { kind: restored.find((x) => x.id === c.id)!.kind, restored: c.restore });
		this.restoring = true;
		this.hooks.changed();
	}

	/**
	 * A viewer joins this (already open) chat: `started` (resumed) + `history` with the transcript so far, then the live
	 * stream. readChat() flushes the text buffer and the viewer is added in the same tick (no await), so nothing is lost
	 * or doubled. running: a turn is live; restored then lists every open card (they stay open).
	 */
	attach(viewer: ChatViewer): void {
		const chat = this.chatId ? chats.readChat(this.chatId) : undefined;
		const session = this.session;
		if (!chat || !session || !this.def || this.disposed) {
			viewer.send({ type: "chat_deleted" });
			return;
		}
		this.viewers.add(viewer);
		viewer.send(this.startedMsg(this.def, session, { resumed: true }));
		const running = this.isBusy();
		viewer.send({
			type: "history",
			events: chat.events,
			interrupted: isInterrupted(chat.events),
			...(running ? { running: true, restored: [...this.pending.keys()] } : {}),
		});
	}

	/** A joiner waits for the reopening from disk, then attaches. */
	async join(viewer: ChatViewer): Promise<void> {
		if (this.creating) await this.creating.catch(() => undefined);
		this.attach(viewer);
	}

	/**
	 * The saved cards that reopen the last turn (§C3), in tool-call order: the session ends with an assistant tool-use
	 * message whose every call is a card saved for this session file and still valid. Otherwise no cards (today's
	 * behaviour); cleanup: the chat's saved cards definitely can't be restored (no open tool call, another session
	 * file, another tool, or a finished run), so they are deleted. A failed check (e.g. Supabase unreachable) keeps them.
	 */
	private async restorableCards(session: AgentSession, chatId: string): Promise<{ cards?: cards.SavedCard[]; cleanup: boolean }> {
		const gone = { cleanup: cards.listCards(chatId).length > 0 };
		try {
			const last = session.messages.at(-1);
			if (!last || last.role !== "assistant" || last.stopReason !== "toolUse") return gone;
			const calls = last.content.filter((c) => c.type === "toolCall");
			if (calls.length === 0) return gone;
			const file = session.sessionManager.getSessionFile();
			const out: cards.SavedCard[] = [];
			for (const call of calls) {
				const c = cards.getCard(chatId, call.id);
				if (!c || !file || c.session_file !== file || c.tool !== call.name) return gone;
				out.push(c);
			}
			for (const c of out) {
				const v = await cardValidity(c);
				if (v === "gone") return gone;
				if (v === "unknown") return { cleanup: false };
			}
			return { cards: out, cleanup: false };
		} catch {
			return { cleanup: false };
		}
	}

	/** Stop: ends the turn for every viewer. */
	async abort(): Promise<void> {
		this.userStop = true;
		const queued = this.queuedExplain;
		this.queuedExplain = undefined;
		if (queued) void this.setExplainPending(queued.id, queued.step, undefined);
		if (this.restoring && !this.continuing) this.stopRestored();
		else await this.session?.abort();
	}

	/** A user message. A failure after it was logged ends the turn for everyone (error + done). */
	async prompt(actor: ChatViewer | undefined, text: string, images: ImageAttachment[], files: string[], displayFiles: string[]): Promise<void> {
		if (!this.session) throw new Error("No active chat. Start one first.");
		if (this.isBusy()) throw new Refused(REFUSED_BUSY);
		this.ensureChat(text || displayFiles[0] || "(bild)");
		// No actor: the sandbox remote control (no tab, no phone tokens).
		if (actor) revokePhoneTokens(actor, (t) => t.kind === "composer");
		this.log({ kind: "user", text, images, files: displayFiles }, actor);
		if (files.length) text = `${text}\n\nBifogade filer: ${files.join(", ")}`.trim();
		try {
			await this.run(text, images);
		} catch (err) {
			this.send({ type: "error", message: (err as Error).message ?? String(err) });
			if (!this.isBusy()) this.send({ type: "done", aborted: false });
		}
	}

	answerMcq(actor: ChatViewer, id: string, a: McqAnswer): void {
		if (!this.isOpenCard(id, "mcq")) throw new Refused(REFUSED_CARD);
		this.log({ kind: "mcq_answer", id, answer: a }, actor);
		this.answer("mcq", id, a);
	}

	answerExercise(actor: ChatViewer, id: string, a: ExerciseAnswer): void {
		if (!this.isOpenCard(id, "exercise")) throw new Refused(REFUSED_CARD);
		this.log({ kind: "exercise_answer", id, answer: a }, actor);
		this.answer("exercise", id, a);
	}

	answerFollowUp(actor: ChatViewer, id: string, text: string | null): void {
		if (!this.isOpenCard(id, "follow_up")) throw new Refused(REFUSED_CARD);
		this.log({ kind: "follow_up_answer", id, text }, actor);
		this.answer("follow_up", id, (text === null ? { skipped: "hoppa" } : { text }) satisfies FollowUpAnswer);
	}

	/**
	 * Driller chats: "Nästa uppgift". The server composes the prompt. A waiting follow-up question is skipped first
	 * (answered with skipped: next); the prompt is sent once that turn has settled.
	 */
	async drillNext(difficulty: DrillDifficulty): Promise<void> {
		if (!this.session || this.agentName !== SEED_AGENT.drill) throw new Error("Nästa uppgift only works in a Driller chat.");
		if (!validDifficulty(difficulty)) throw new Error(`Unknown difficulty "${String(difficulty)}".`);
		const followUp = [...this.pending.entries()].find(([, p]) => p.kind === "follow_up");
		if (followUp) {
			const settled = this.waitSettled();
			this.answer("follow_up", followUp[0], { skipped: "next" } satisfies FollowUpAnswer);
			await settled;
		}
		if (this.disposed) return;
		if (this.isBusy()) throw new Refused(REFUSED_BUSY);
		const text = `Nästa uppgift · nivå: ${DIFFICULTY_SV[difficulty]}`;
		this.ensureChat(text);
		this.send({ type: "auto_prompt", text });
		this.runDetached(text, []);
	}

	/** Teacher chats: Testa mig / Fortsätt (Archive/conversation-flow-plan.md 2.1). Only when idle; the server sends the fixed prompt. */
	teachNext(action: keyof typeof TEACH_PROMPT): void {
		if (!this.session || this.agentName !== SEED_AGENT.teach) throw new Error("Testa mig / Fortsätt only work in a Teacher chat.");
		if (this.isBusy()) throw new Refused(REFUSED_BUSY);
		const text = Object.hasOwn(TEACH_PROMPT, action) ? TEACH_PROMPT[action] : undefined;
		if (!text) throw new Error(`Unknown action "${String(action)}".`);
		this.ensureChat(text);
		this.send({ type: "auto_prompt", text });
		this.runDetached(text, []);
	}

	/**
	 * Switch role within the current chat (Archive/teaching-flow.md): Drilla (drill seed), Nästa item and
	 * Tillbaka till Teachern (teach seed). A divider, then a fresh session of the seed's role.
	 */
	async switchTo(seed: SessionSeed): Promise<void> {
		if (seed?.kind !== "drill" && seed?.kind !== "teach" && seed?.kind !== "tenta") throw new Error("Switch: only to the Teacher, the Driller or the Grader's tenta check.");
		if (this.isBusy()) throw new Refused(REFUSED_BUSY);
		const { prompt, title, label } = await seedPrompt(seed);
		if (this.isBusy()) throw new Refused(REFUSED_BUSY);
		this.send({ type: "context_reset", label });
		await this.start(SEED_AGENT[seed.kind], prompt, { title });
	}

	/** The tenta card was handed in: per problem the photos (downscaled) or null = Vet inte. */
	async writtenAnswer(actor: ChatViewer, id: string, problems: unknown): Promise<void> {
		if (!this.isOpenCard(id, "written")) throw new Refused(REFUSED_CARD);
		if (!Array.isArray(problems) || problems.length === 0) throw new Error("Invalid tenta answer.");
		const out: WrittenAnswer["problems"] = [];
		for (const p of problems as { images?: unknown }[]) {
			const imgs = p?.images;
			if (imgs === null) out.push({ images: null });
			else if (validImages(imgs) && imgs.length > 0 && imgs.length <= MAX_PHOTOS) out.push({ images: await Promise.all(imgs.map(downscaleForModel)) });
			else throw new Error(`Each problem needs 1–${MAX_PHOTOS} photos or Vet inte.`);
		}
		// Another tab may have handed it in while the photos were downscaled.
		if (!this.isOpenCard(id, "written")) throw new Refused(REFUSED_CARD);
		const a: WrittenAnswer = { problems: out };
		this.log({ kind: "written_answer", id, answer: a }, actor);
		revokePhoneTokensWhere((t) => t.kind === "card" && t.id === id);
		this.answer("written", id, a);
	}

	/** Provtenta "Lämna in": status submitted, then the Grader gets "Provtenta inlämnad" with the photos labelled per problem. */
	async mockSubmit(actor: ChatViewer, runId: string, problems: unknown): Promise<void> {
		if (!this.session || this.agentName !== GRADER) throw new Error("Lämna in only works in the Grader's mock chat.");
		if (this.isBusy()) throw new Refused(REFUSED_BUSY);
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
		// Another tab may have handed it in meanwhile.
		if (this.isBusy()) throw new Refused(REFUSED_BUSY);
		if (run.status === "writing") {
			await mockTimer(run.id, "end");
			await updateGradingRun(run.id, { status: "submitted" });
		}
		revokePhoneTokensWhere((t) => t.kind === "mock" && t.run_id === run.id);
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
		this.log({ kind: "user", text, images, files: [] }, actor);
		this.runDetached(text, images);
	}

	/**
	 * Memorera "Lämna in för rättning" (Archive/memorera.md §2.3): this fresh Grader runtime's first prompt is
	 * "Kort: <item> – <prompt> [<card id>]" with the (already downscaled) photos.
	 */
	async cardSubmit(actor: ChatViewer, prompt: string, title: string, photos: ImageAttachment[]): Promise<void> {
		await this.start(SEED_AGENT.card);
		if (this.disposed) return;
		this.ensureChat(title);
		this.log({ kind: "user", text: prompt, images: photos, files: [] }, actor);
		this.runDetached(prompt, photos);
	}

	// ---------- worked examples (Archive/worked-examples-plan.md, Phase 2) ----------

	/** The ids of the examples shown in the current pi session (its show_example results). */
	private sessionExamples(): Set<string> {
		const out = new Set<string>();
		for (const m of this.session?.messages ?? []) {
			if (m.role !== "toolResult" || m.toolName !== SHOW_EXAMPLE_TOOL || m.isError) continue;
			const id = (m.details as { example_id?: unknown } | undefined)?.example_id;
			if (typeof id === "string") out.add(id);
		}
		return out;
	}

	/** An example of the current session (an older one's pauses are closed). */
	private async exampleFor(id: unknown, step: unknown): Promise<WorkedExample> {
		if (typeof id !== "string") throw new Error("Invalid example id.");
		if (typeof step !== "number" || !Number.isInteger(step) || step < 1) throw new Error("Invalid step.");
		if (!this.session || !this.sessionExamples().has(id)) throw new Refused(REFUSED_OLD_EXAMPLE);
		return getExample(id);
	}

	/** Queue a hidden line for the next prompt (memory + transcript, so a restart keeps it). */
	private queueExampleLine(text: string): void {
		this.exampleLines.push(text);
		if (this.chatId) chats.appendEvent(this.chatId, { kind: "example_line", text });
	}

	private takeExampleLines(): string[] {
		const lines = this.exampleLines;
		if (!lines.length) return lines;
		this.exampleLines = [];
		if (this.chatId) chats.appendEvent(this.chatId, { kind: "example_lines_sent" });
		return lines;
	}

	/** Set or clear a Förklara step's pending state (DB + every tab). */
	private async setExplainPending(id: string, step: number, pending: "queued" | "reading" | undefined): Promise<void> {
		try {
			const ex = await getExample(id);
			const { pending: _p, ...cur } = ex.state[step - 1] ?? { questions: [] };
			if (cur.verdict !== undefined && pending !== undefined) return;
			const next = await setStepState(ex, step, pending ? { ...cur, pending } : cur);
			this.send({ type: "example_update", id, step, state: next });
		} catch (err) {
			console.warn(`[engine] example ${id} step ${step}: ${(err as Error).message}`);
		}
	}

	/**
	 * The Förklara pause's answer: saved, then judged by the Teacher in a hidden turn (no chat bubble). While a turn runs it
	 * is queued (pending: queued) and starts when that turn ends.
	 */
	async exampleExplain(id: unknown, step: unknown, text: unknown): Promise<void> {
		const ex = await this.exampleFor(id, step);
		const n = step as number;
		const t = typeof text === "string" ? text.trim() : "";
		if (!t) throw new Error("Skriv en förklaring eller tryck Hoppa över.");
		const refusal = pauseRefusal(ex.content, ex.state, n, "explain");
		if (refusal) throw new Refused(refusal);
		if (this.queuedExplain || this.explainTurn) throw new Refused(REFUSED_EXPLAIN_WAITING);
		const busy = this.isBusy() || this.pending.size > 0;
		this.queuedExplain = { id: ex.id, step: n, prompt: explainPrompt(ex.id, n, ex.content.steps[n - 1]!.label, t) };
		const { pending: _p, ...cur } = ex.state[n - 1] ?? { questions: [] };
		const next = await setStepState(ex, n, { ...cur, pause_answer: t, pending: busy ? "queued" : "reading" });
		this.send({ type: "example_update", id: ex.id, step: n, state: next });
		if (!busy) this.startQueuedExplain(true);
	}

	/** Start the queued Förklara turn if the chat is idle (reading: the state already says so). */
	private startQueuedExplain(reading = false): void {
		const q = this.queuedExplain;
		if (!q || this.disposed || !this.session || this.isBusy() || this.pending.size > 0) return;
		this.queuedExplain = undefined;
		this.explainTurn = { id: q.id, step: q.step, fed: false, reminded: false };
		if (!reading) void this.setExplainPending(q.id, q.step, "reading");
		this.send({ type: "example_turn", id: q.id, step: q.step });
		this.runDetached(q.prompt, []);
	}

	/** The Förklara turn ended (its done): without give_example_feedback the pause is open again. */
	private endExplainTurn(): void {
		const t = this.explainTurn;
		this.explainTurn = undefined;
		if (t && !t.fed) void this.setExplainPending(t.id, t.step, undefined);
	}

	/** A quick choice (option index) or Hoppa över: saved and queued as a hidden line; no turn (also while one runs). */
	async exampleEvent(id: unknown, step: unknown, choice: unknown, skipped: unknown): Promise<void> {
		const ex = await this.exampleFor(id, step);
		const n = step as number;
		const skip = skipped === true;
		if (!skip && (typeof choice !== "number" || !Number.isInteger(choice))) throw new Error("Invalid example event (choice or skipped).");
		const refusal = pauseRefusal(ex.content, ex.state, n, skip ? "skip" : "choice");
		if (refusal) throw new Refused(refusal);
		if (this.queuedExplain?.id === ex.id && this.queuedExplain.step === n) throw new Refused("Förklaringen är redan skickad.");
		const pause = ex.content.steps[n - 1]!.pause!;
		const cur = ex.state[n - 1] ?? { questions: [] };
		let line: string;
		let next: ExampleStepState;
		if (skip) {
			next = { ...cur, skipped: true };
			line = skipLine(ex.id, n);
		} else {
			const c = choice as number;
			if (pause.kind !== "choice" || c < 0 || c >= pause.options.length) throw new Error("Invalid option.");
			next = { ...cur, choice: c };
			line = choiceLine(ex.id, n, c, pause.options.findIndex((o) => o.correct));
		}
		const saved = await setStepState(ex, n, next);
		this.send({ type: "example_update", id: ex.id, step: n, state: saved });
		this.queueExampleLine(line);
	}

	/**
	 * Fråga om steget (Archive/worked-examples-plan.md, Phase 3): answered by a side session in memory with the main
	 * session's model, system prompt, tools and a copy of its messages (so the prompt cache hits); only
	 * answer_step_question works there. The answer is shown under the step and saved; the main conversation gets one
	 * trace line (queued for the next prompt). One question at a time per example; also while a turn runs.
	 */
	async exampleQuestion(id: unknown, step: unknown, text: unknown): Promise<void> {
		const ex = await this.exampleFor(id, step);
		const n = step as number;
		const s = ex.content.steps[n - 1];
		if (!s) throw new Error("Invalid step.");
		const q = typeof text === "string" ? text.trim() : "";
		if (!q) throw new Error("Skriv en fråga.");
		if (this.asking.has(ex.id)) throw new Refused("Vänta på svaret på din förra fråga.");
		const main = this.session;
		const def = this.def;
		if (!main || !def) throw new Error("No active chat. Start one first.");
		this.asking.add(ex.id);
		try {
			// A question left pending by a restart is dropped (only one runs per example, and none is running now).
			const prev = ex.state[n - 1] ?? { questions: [] };
			const cur = { ...prev, questions: prev.questions.filter((x) => !x.pending) };
			const index = cur.questions.length;
			const saved = await setStepState(ex, n, { ...cur, questions: [...cur.questions, { q, a: "", pending: true }] });
			this.send({ type: "example_update", id: ex.id, step: n, state: saved });
			void this.answerQuestion(main, def, ex.id, n, s.label, q, index).finally(() => this.asking.delete(ex.id));
		} catch (err) {
			this.asking.delete(ex.id);
			throw err;
		}
	}

	/** Run the side session for one question and put its answer (or the failure) under the step. */
	private async answerQuestion(main: AgentSession, def: AgentDefinition, id: string, step: number, label: string, q: string, index: number): Promise<void> {
		let got: { answer: string; trace: string } | undefined;
		let side: AgentSession | undefined;
		try {
			side = await createSessionForAgent(def, {
				toolContext: { side: { answer: (answer, trace) => (got = { answer, trace }) } },
				model: this.modelChoice,
				inMemory: sideEntries(main),
				onlyTool: ANSWER_STEP_TOOL,
			});
			this.sideSessions.add(side);
			if (config.sandbox) {
				registerPuppetSession(side.sessionId, {
					agent: def.name,
					side: true,
					chatId: () => this.chatId ?? null,
					warn: (text) => this.send({ type: "toast", text, level: "warning" }),
				});
			}
			const copied = side.messages.length;
			await side.prompt(questionPrompt(id, step, label, q), { expandPromptTemplates: false });
			if (!got && !this.disposed) await side.prompt(questionReminder, { expandPromptTemplates: false });
			logSideUsage(side, copied);
		} catch (err) {
			console.warn(`[engine] step question (example ${id} step ${step}): ${(err as Error).message}`);
		} finally {
			if (side) {
				unregisterPuppetSession(side.sessionId);
				this.sideSessions.delete(side);
				side.dispose();
			}
		}
		try {
			const ex = await getExample(id);
			const cur = ex.state[step - 1] ?? { questions: [] };
			const answer = got;
			const questions = answer
				? cur.questions.map((x, i) => (i === index ? { q: x.q, a: answer.answer } : x))
				: cur.questions.filter((_, i) => i !== index);
			const saved = await setStepState(ex, step, { ...cur, questions });
			this.send({ type: "example_update", id, step, state: saved });
			if (answer) this.queueExampleLine(traceLine(id, step, label, q, answer.trace));
			else this.send({ type: "toast", text: "Kunde inte svara på frågan, försök igen.", level: "warning" });
		} catch (err) {
			console.warn(`[engine] step question (example ${id} step ${step}): ${(err as Error).message}`);
		}
	}

	/**
	 * Sandbox remote control (`puppet push`): the puppet starts and answers a turn itself. The reply is validated against the
	 * session's tools and kept as the session's preset (its next model request takes it at once); the grey line "Puppet" /
	 * "Puppet: <note>" is the auto_prompt, the model gets the hidden prompt "[puppet push] <note>". Resolves once the turn
	 * has started. Refused: the chat uses Claude, or is busy. PuppetReplyError: a bad reply.
	 */
	async push(reply: unknown, note?: string): Promise<void> {
		const session = this.session;
		if (!session || this.disposed) throw new Error("No active chat. Start one first.");
		if (this.modelChoice !== "puppet") throw new Refused(REFUSED_PUSH_CLAUDE);
		if (this.isBusy() || this.pending.size > 0) throw new Refused(REFUSED_PUSH_BUSY);
		const parsed = parseReply(reply, session.getActiveToolNames());
		const n = note?.trim() || undefined;
		presetReply(session.sessionId, parsed);
		this.ensureChat(n ?? `${this.agentName} · puppet`);
		this.send({ type: "auto_prompt", text: n ? `Puppet: ${n}` : "Puppet" });
		this.runDetached(n ? `[puppet push] ${n}` : "[puppet push]", []);
		// The preset belongs to this turn only (e.g. Stop before its request).
		void this.waitSettled().then(() => clearPreset(session.sessionId));
	}

	/** A turn that isn't awaited (card answers must keep flowing while it runs); a failure ends it for everyone. */
	private runDetached(text: string, images: ImageAttachment[]): void {
		void this.run(text, images).catch((err) => {
			this.send({ type: "error", message: (err as Error).message ?? String(err) });
			this.send({ type: "done", aborted: false });
		});
	}

	/** One turn. */
	private async run(text: string, images: { data: string; mimeType: string }[]): Promise<void> {
		const session = this.session;
		if (!session) throw new Error("No active chat. Start one first.");
		this.userStop = false;
		this.resetTurn();
		text = bundle(this.takeExampleLines(), text);
		// Busy from here: pi's run becomes active only after its async preflight (the R4 check must not remove a tab-less runtime meanwhile).
		this.starting++;
		let done = false;
		let off: (() => void) | undefined;
		const started = () => {
			if (done) return;
			done = true;
			off?.();
			this.starting--;
		};
		off = session.subscribe(() => {
			if (session.isStreaming) started();
		});
		try {
			await session.prompt(text, {
				images: images.map((i) => ({ type: "image" as const, data: i.data, mimeType: i.mimeType })),
				expandPromptTemplates: false,
			});
		} finally {
			started();
		}
	}
}
