import { useCallback, useEffect, useRef, useState } from "react";
import type {
	ChatEvent,
	ChatStatus,
	ClientMessage,
	DrillDifficulty,
	ExampleView,
	ExerciseAnswer,
	ExerciseAnswerType,
	ExerciseResult,
	FeedbackBox,
	ImageAttachment,
	JobsStateMessage,
	McqAnswer,
	McqResult,
	ModelChoice,
	PhoneTarget,
	PrototypeBlock,
	ServerMessage,
	SessionSeed,
	SyncState,
	WrittenAnswer,
	WrittenProblem,
} from "../../server/src/protocol.ts";

/** Tools whose calls are shown as cards instead of tool lines (their args contain the key). */
const MCQ_TOOL = "ask_mcq";
const EXERCISE_TOOL = "ask_exercise";
const WRITTEN_TOOL = "ask_written";
/** Shown as the feedback box (from its feedback message), never as a tool line (D8). */
const FEEDBACK_TOOL = "give_feedback";
/** show_example: a placeholder while its call streams / runs, then the player (its example message replaces it). */
export const SHOW_EXAMPLE_TOOL = "show_example";

/** The worked-example player (Archive/worked-examples-plan.md). id = the example id (view.kind is the example's own kind). */
export type ExamplePart = { kind: "example"; id: string; view: ExampleView };

/** give_feedback's box under a card (Archive/conversation-flow-plan.md 1.4). sent: the follow-up answer is on its way. */
export type FeedbackPart = { kind: "feedback"; sent?: boolean } & FeedbackBox;

/** The Grader's tenta card (ask_written). */
export type WrittenPart = {
	kind: "written";
	id: string;
	run_id: string;
	problems: WrittenProblem[];
	/** open: waiting for photos; sent: handed in; done: the tool finished; aborted: never handed in. */
	status: "open" | "sent" | "done" | "aborted";
	answer?: WrittenAnswer;
};

/** Photos from the phone page (phone_upload). */
export type PhoneUpload = { target: PhoneTarget; problem?: number; images: ImageAttachment[] };
/** QR for the phone page (phone_token). */
export type PhoneToken = { url: string | null; qr_svg: string | null; error?: string };

/** Same target (phone_token / phone_upload routing). */
export const sameTarget = (a: PhoneTarget, b: PhoneTarget) => JSON.stringify(a) === JSON.stringify(b);

export type McqPart = {
	kind: "mcq";
	id: string;
	question: string;
	options: string[];
	/** Show the confidence slider (Quizzer only). */
	confidence: boolean;
	/** Exam-equivalent points (shown on the card). */
	points: number;
	/** Drill cards only: the card's level (chip). */
	difficulty?: DrillDifficulty;
	/** open: waiting for the user; sent: answered, waiting for the result; done: result shown; aborted: never answered. */
	status: "open" | "sent" | "done" | "aborted";
	answer?: McqAnswer;
	result?: McqResult;
	/** The stored attempt (from the result): matches give_feedback's box to the card. */
	attempt_id?: string;
};

export type ExercisePart = {
	kind: "exercise";
	id: string;
	problem: string;
	/** 1+ answer fields (label null for a single part). */
	parts: { label: string | null; answer_type: ExerciseAnswerType; vars?: string[] }[];
	/** Exam-equivalent points (shown on the card). */
	points: number;
	/** Drill cards only: the card's level (chip). */
	difficulty?: DrillDifficulty;
	/** open: waiting for the user; sent: answered, waiting for the result; done: result shown (may still be "pending" until judged); aborted: never answered. */
	status: "open" | "sent" | "done" | "aborted";
	answer?: ExerciseAnswer;
	result?: ExerciseResult;
	/** The stored attempt (from the result): matches give_feedback's box to the card. */
	attempt_id?: string;
};

/** Sandbox prototype block of a puppet reply (Archive/sandbox-plan.md step 4). */
export type PrototypePart = { kind: "prototype"; id: string } & PrototypeBlock;

export type Part =
	| { kind: "text"; text: string }
	| PrototypePart
	| { kind: "thinking"; text: string }
	| { kind: "tool"; id: string; name: string; args: unknown; status: "running" | "ok" | "error"; result?: string; details?: unknown }
	| McqPart
	| ExercisePart
	| WrittenPart
	| FeedbackPart
	| ExamplePart;

/** Update the example part with this id anywhere in the chat. */
function updateExample(items: ChatItem[], id: string, fn: (p: ExamplePart) => ExamplePart): ChatItem[] {
	return items.map((it) =>
		it.role === "assistant" && it.parts.some((p) => p.kind === "example" && p.id === id)
			? { ...it, parts: it.parts.map((p) => (p.kind === "example" && p.id === id ? fn(p) : p)) }
			: it,
	);
}

/** Update the feedback part with this id anywhere in the chat. */
function updateFeedback(items: ChatItem[], id: string, fn: (p: FeedbackPart) => FeedbackPart): ChatItem[] {
	return items.map((it) =>
		it.role === "assistant" && it.parts.some((p) => p.kind === "feedback" && p.id === id)
			? { ...it, parts: it.parts.map((p) => (p.kind === "feedback" && p.id === id ? fn(p) : p)) }
			: it,
	);
}

/** A follow-up that can no longer be answered (Stop, interrupted turn). */
const abortFollowUp = (p: FeedbackPart): FeedbackPart =>
	p.follow_up?.state === "waiting" ? { ...p, sent: false, follow_up: { ...p.follow_up, state: "aborted" } } : p;

/** Update the written part with this id anywhere in the chat. */
function updateWritten(items: ChatItem[], id: string, fn: (p: WrittenPart) => WrittenPart): ChatItem[] {
	return items.map((it) =>
		it.role === "assistant" && it.parts.some((p) => p.kind === "written" && p.id === id)
			? { ...it, parts: it.parts.map((p) => (p.kind === "written" && p.id === id ? fn(p) : p)) }
			: it,
	);
}

/** Update the exercise part with this id anywhere in the chat. */
function updateExercise(items: ChatItem[], id: string, fn: (p: ExercisePart) => ExercisePart): ChatItem[] {
	return items.map((it) =>
		it.role === "assistant" && it.parts.some((p) => p.kind === "exercise" && p.id === id)
			? { ...it, parts: it.parts.map((p) => (p.kind === "exercise" && p.id === id ? fn(p) : p)) }
			: it,
	);
}

/** Update the mcq part with this id anywhere in the chat. */
function updateMcq(items: ChatItem[], id: string, fn: (p: McqPart) => McqPart): ChatItem[] {
	return items.map((it) =>
		it.role === "assistant" && it.parts.some((p) => p.kind === "mcq" && p.id === id)
			? { ...it, parts: it.parts.map((p) => (p.kind === "mcq" && p.id === id ? fn(p) : p)) }
			: it,
	);
}

export type ChatItem =
	| { role: "user"; text: string; images: ImageAttachment[]; files: string[] }
	| { role: "assistant"; parts: Part[] }
	| { role: "error"; message: string; problems?: string[] }
	| { role: "notice"; text: string }
	/** A prompt the server sent by itself (seeded start / fresh session). */
	| { role: "system"; text: string }
	/** The chat continued in a fresh session (role switch / next item; earlier messages are no longer in context). */
	| { role: "divider"; label: string }
	| { role: "report"; subject: string; text: string };

export interface AgentInfo {
	agent: string;
	model: string;
	thinking: string;
	tools: string[];
	uploads?: "material";
}

export interface Toast {
	id: number;
	text: string;
	level: "info" | "warning" | "error";
}

/** A pending attachment in the composer. */
export interface Attachment {
	file: File;
	/** Set for images (sent to the model as before). */
	image?: ImageAttachment;
}

/** Pause reminder state from the server (answered points since max(now − 1 h, taken_at)). */
export interface PauseInfo {
	threshold: number;
	taken_at: string | null;
	entries: { at: string; points: number }[];
}

const PAUSE_WINDOW_MS = 60 * 60 * 1000;
/** The rolling window shrinks without server pushes. */
const PAUSE_TICK_MS = 30_000;

/**
 * Points answered within the last hour since the last pause, rounded to 1 decimal (the live count). Once it
 * reaches the threshold the reminder latches (browser memory) until a pause is taken or the threshold changes;
 * while latched the shown points are max(threshold, live count).
 */
function pausePoints(p: PauseInfo, now: number): number {
	const since = Math.max(now - PAUSE_WINDOW_MS, p.taken_at ? new Date(p.taken_at).getTime() : 0);
	const sum = p.entries.reduce((s, e) => (new Date(e.at).getTime() > since ? s + e.points : s), 0);
	return Math.round(sum * 10) / 10;
}

const FALLBACK_AGENT = "Extractor";
/** Role of a seeded start (mirrors the server). */
const SEED_AGENT: Record<SessionSeed["kind"], string> = {
	calibrate: "Quizzer",
	teach: "Teacher",
	drill: "Driller",
	tenta: "Grader",
	mock: "Grader",
	card: "Grader",
	card_fix: "CardMaker",
};
/** The drill role: never remembered as the wanted agent (a new chat with it would have no items). */
export const DRILL_AGENT = SEED_AGENT.drill;
/**
 * The page: "main" (course graph + chat) or "memorera" (/memorera: cards + its own chat, Archive/memorera.md §5.2).
 * Each page keeps its own open chat and agent, so the two tabs don't share a chat.
 */
export type Page = "main" | "memorera";
const AGENT_KEYS: Record<Page, string> = { main: "engine.agent", memorera: "engine.agent.memorera" };
/** Open saved chat (auto-resume after reconnect / reload). */
const CHAT_KEYS: Record<Page, string> = { main: "engine.chat", memorera: "engine.chat.memorera" };
/** A new chat on the Memorera page defaults to the CardMaker. */
const PAGE_FALLBACK: Record<Page, string> = { main: FALLBACK_AGENT, memorera: "CardMaker" };
const TOAST_MS = 8000;
/** Sandbox: the model of new chats (Claude / Puppet). Only ever set on the sandbox origin (its own port). */
const MODEL_KEY = "engine.model";
const INTERRUPTED_NOTICE = "Den senaste turen avbröts (Engine eller sidan startades om).";

function initialAgent(page: Page): string {
	try {
		return localStorage.getItem(AGENT_KEYS[page]) || PAGE_FALLBACK[page];
	} catch {
		return PAGE_FALLBACK[page];
	}
}

function storeGet(key: string): string | null {
	try {
		return localStorage.getItem(key);
	} catch {
		return null;
	}
}

function storeSet(key: string, value: string | null): void {
	try {
		if (value === null) localStorage.removeItem(key);
		else localStorage.setItem(key, value);
	} catch {
		// ignore
	}
}

/**
 * Chat link (R14): `?chat=<id>` (also `/memorera?chat=<id>`) is read once at page load, stored as this page's open chat
 * (so the connection resumes it, and a reload keeps it as today), and removed from the address bar.
 */
function takeChatLink(chatKey: string): void {
	const url = new URL(location.href);
	const id = url.searchParams.get("chat");
	if (id === null) return;
	if (/^[0-9a-f-]{36}$/i.test(id)) storeSet(chatKey, id);
	url.searchParams.delete("chat");
	history.replaceState(history.state, "", `${url.pathname}${url.search}${url.hash}`);
}

/** Pure chat-item update for one server message (live stream and transcript replay). */
function reduceItems(items: ChatItem[], msg: ServerMessage): ChatItem[] {
	switch (msg.type) {
		case "started":
			return msg.auto_prompt ? [...items, { role: "system", text: msg.auto_prompt }] : items;
		case "auto_prompt":
			return [...items, { role: "system", text: msg.text }];
		case "text_delta":
			return appendDelta(items, "text", msg.delta);
		case "thinking_delta":
			return appendDelta(items, "thinking", msg.delta);
		case "tool_streaming":
			// show_example's placeholder from the call's first token (tool_start later fills in the args).
			return updateTurn(items, (parts) => (parts.some((p) => p.kind === "tool" && p.id === msg.id) ? parts : [...parts, { kind: "tool", id: msg.id, name: msg.name, args: undefined, status: "running" }]));
		case "tool_start":
			if (msg.name === MCQ_TOOL || msg.name === EXERCISE_TOOL || msg.name === WRITTEN_TOOL || msg.name === FEEDBACK_TOOL) return items; // shown as a card / box when its message arrives
			return updateTurn(items, (parts) =>
				parts.some((p) => p.kind === "tool" && p.id === msg.id)
					? parts.map((p) => (p.kind === "tool" && p.id === msg.id ? { ...p, args: msg.args } : p))
					: [...parts, { kind: "tool", id: msg.id, name: msg.name, args: msg.args, status: "running" }],
			);
		case "tool_end":
			// A card that never got its result was aborted (Stop, chat closed, error).
			if (msg.name === MCQ_TOOL) return updateMcq(items, msg.id, (p) => (p.status === "done" ? p : { ...p, status: "aborted" }));
			if (msg.name === EXERCISE_TOOL) return updateExercise(items, msg.id, (p) => (p.status === "done" ? p : { ...p, status: "aborted" }));
			if (msg.name === WRITTEN_TOOL) return updateWritten(items, msg.id, (p) => ({ ...p, status: p.status === "open" ? "aborted" : "done" }));
			if (msg.name === FEEDBACK_TOOL) return updateFeedback(items, msg.id, abortFollowUp);
			return updateTurn(items, (parts) =>
				parts.map((p) =>
					p.kind === "tool" && p.id === msg.id ? { ...p, status: msg.isError ? "error" : "ok", result: msg.result, details: msg.details } : p,
				),
			);
		case "error":
			return [...items, { role: "error", message: msg.message, problems: msg.problems }];
		case "done":
			return msg.aborted ? [...items, { role: "notice", text: "Stopped." }] : items;
		case "report":
			return [...items, { role: "report", subject: msg.subject, text: msg.text }];
		case "mcq":
			return updateTurn(items, (parts) => [
				...parts,
				{ kind: "mcq", id: msg.id, question: msg.question, options: msg.options, confidence: msg.confidence, points: msg.points, difficulty: msg.difficulty, status: "open" },
			]);
		case "exercise":
			return updateTurn(items, (parts) => [...parts, { kind: "exercise", id: msg.id, problem: msg.problem, parts: msg.parts, points: msg.points, difficulty: msg.difficulty, status: "open" }]);
		case "written":
			return updateTurn(items, (parts) => [...parts, { kind: "written", id: msg.id, run_id: msg.run_id, problems: msg.problems, status: "open" }]);
		case "feedback": {
			const { type: _t, ...box } = msg;
			return updateTurn(items, (parts) => [...parts, { kind: "feedback", ...box }]);
		}
		case "feedback_update":
			return updateFeedback(items, msg.id, (p) => ({ ...p, sent: false, follow_up: msg.follow_up }));
		case "example": {
			// The player replaces show_example's placeholder (its tool part); its tool_end then finds nothing to update.
			const { type: _t, ...view } = msg;
			const part: ExamplePart = { kind: "example", id: view.id, view };
			return updateTurn(items, (parts) =>
				parts.some((p) => p.kind === "tool" && p.id === view.tool_call_id)
					? parts.map((p) => (p.kind === "tool" && p.id === view.tool_call_id ? part : p))
					: [...parts, part],
			);
		}
		case "example_update":
			return updateExample(items, msg.id, (p) => ({ ...p, view: { ...p.view, state: p.view.state.map((s, i) => (i === msg.step - 1 ? msg.state : s)) } }));
		case "exercise_result": {
			// A later result for a done card is a re-judge (give_feedback): it replaces the shown result.
			const { type: _t, id, attempt_id, ...result } = msg;
			return updateExercise(items, id, (p) => ({ ...p, status: "done", result, ...(attempt_id ? { attempt_id } : {}) }));
		}
		case "mcq_result": {
			const { type: _t, id, attempt_id, ...result } = msg;
			return updateMcq(items, id, (p) => ({ ...p, status: "done", result, ...(attempt_id ? { attempt_id } : {}) }));
		}
		case "context_reset":
			return [...items, { role: "divider", label: msg.label }];
		case "model_set":
			return [...items, { role: "system", text: `Modell: ${msg.model}` }];
		case "prototype": {
			const { type: _t, ...block } = msg;
			return updateTurn(items, (parts) => [...parts, { kind: "prototype", ...block }]);
		}
		case "chat_event":
			return applyClientEvent(items, msg.event);
		default:
			return items;
	}
}

/** Cards that can no longer be answered (chat closed / turn interrupted); keep: restored cards that stay open. */
function abortOpenCards(items: ChatItem[], keep: ReadonlySet<string> = new Set()): ChatItem[] {
	return items.map((x) =>
		x.role === "assistant"
			? {
					...x,
					parts: x.parts.map((p) =>
						p.kind === "feedback"
							? (keep.has(p.id) ? p : abortFollowUp(p))
							: (p.kind === "mcq" || p.kind === "exercise" || p.kind === "written") && keep.has(p.id) && p.status === "open"
							? p
							: (p.kind === "mcq" || p.kind === "exercise") && p.status !== "done"
								? { ...p, status: "aborted" as const }
								: p.kind === "written" && p.status === "open"
									? { ...p, status: "aborted" as const }
									: p,
					),
				}
			: x,
	);
}

/**
 * One transcript event (replay) or chat_event (live, from another tab or the server's answer): a user bubble, or a card
 * answer shown as sent. The answer replaces an optimistic "sent" answer (the server's is authoritative); a follow-up
 * answer marks the box as sending (its state comes from feedback_update).
 */
function applyClientEvent(items: ChatItem[], ev: ChatEvent): ChatItem[] {
	switch (ev.kind) {
		case "server":
			return reduceItems(items, ev.msg);
		case "user":
			return [...items, { role: "user", text: ev.text, images: ev.images, files: ev.files }];
		case "mcq_answer": {
			const answer = ev.answer;
			return updateMcq(items, ev.id, (p) => (p.status === "open" || p.status === "sent" ? { ...p, status: "sent", answer } : p));
		}
		case "exercise_answer": {
			const answer = ev.answer;
			return updateExercise(items, ev.id, (p) => (p.status === "open" || p.status === "sent" ? { ...p, status: "sent", answer } : p));
		}
		case "written_answer": {
			const answer = ev.answer;
			return updateWritten(items, ev.id, (p) => (p.status === "open" || p.status === "sent" ? { ...p, status: "sent", answer } : p));
		}
		case "follow_up_answer":
			return updateFeedback(items, ev.id, (p) => (p.follow_up?.state === "waiting" ? { ...p, sent: true } : p));
		case "example_line":
		case "example_lines_sent":
			return items;
	}
}

/**
 * Example steps still marked pending (a Förklara answer being judged, a question being answered) lose the mark: nothing
 * is working on them any more (restart). A pending question is dropped.
 */
function clearStalePending(items: ChatItem[]): ChatItem[] {
	return items.map((it) =>
		it.role === "assistant" && it.parts.some((p) => p.kind === "example" && p.view.state.some((s) => s.pending || s.questions.some((q) => q.pending)))
			? {
					...it,
					parts: it.parts.map((p) =>
						p.kind === "example"
							? { ...p, view: { ...p.view, state: p.view.state.map(({ pending: _p, ...s }) => ({ ...s, questions: s.questions.filter((q) => !q.pending) })) } }
							: p,
					),
				}
			: it,
	);
}

/** Joined a running chat: open cards the server doesn't have open any more can't be answered (answered ones stay sent). */
function closeStaleCards(items: ChatItem[], open: ReadonlySet<string>): ChatItem[] {
	return items.map((x) =>
		x.role === "assistant"
			? {
					...x,
					parts: x.parts.map((p): Part => {
						if (p.kind === "feedback") return open.has(p.id) || p.sent ? p : abortFollowUp(p);
						if ((p.kind === "mcq" || p.kind === "exercise" || p.kind === "written") && p.status === "open" && !open.has(p.id)) return { ...p, status: "aborted" as const };
						return p;
					}),
				}
			: x,
	);
}

/**
 * Rebuild a resumed chat from its saved transcript. restored: open cards the server restored (Archive/card-restore.md §E):
 * they stay open, every other open card is aborted, and no notice is added. running: the chat's turn is live (another
 * tab or the background): the cards in restored stay open, no notice.
 */
function replayHistory(events: ChatEvent[], interrupted: boolean, restored: string[] = [], running = false): ChatItem[] {
	let items: ChatItem[] = [];
	for (const ev of events) items = applyClientEvent(items, ev);
	// A Förklara answer whose turn never ended (restart): its pause is open again.
	if (!running) items = clearStalePending(items);
	if (running) items = closeStaleCards(items, new Set(restored));
	else if (interrupted && restored.length) items = abortOpenCards(items, new Set(restored));
	else if (interrupted) items = [...abortOpenCards(items), { role: "notice", text: INTERRUPTED_NOTICE }];
	return items;
}

/** Append a streamed delta to the current assistant turn (immutably). */
function appendDelta(items: ChatItem[], kind: "text" | "thinking", delta: string): ChatItem[] {
	const last = items[items.length - 1];
	const turn = last?.role === "assistant" ? last : { role: "assistant" as const, parts: [] };
	const parts = [...turn.parts];
	const lastPart = parts[parts.length - 1];
	if (lastPart && lastPart.kind === kind) parts[parts.length - 1] = { ...lastPart, text: lastPart.text + delta };
	else parts.push({ kind, text: delta });
	const next = { ...turn, parts };
	return last?.role === "assistant" ? [...items.slice(0, -1), next] : [...items, next];
}

function updateTurn(items: ChatItem[], fn: (parts: Part[]) => Part[]): ChatItem[] {
	const last = items[items.length - 1];
	if (last?.role === "assistant") return [...items.slice(0, -1), { ...last, parts: fn(last.parts) }];
	return [...items, { role: "assistant", parts: fn([]) }];
}

async function uploadFiles(agent: string, files: File[]): Promise<string[]> {
	const form = new FormData();
	for (const f of files) form.append("files", f, f.name);
	const res = await fetch(`/api/upload?agent=${encodeURIComponent(agent)}`, { method: "POST", body: form });
	const body = (await res.json().catch(() => ({}))) as { files?: { path: string }[]; error?: string };
	if (!res.ok || !body.files) throw new Error(body.error ?? `Upload failed (HTTP ${res.status})`);
	return body.files.map((f) => f.path);
}

export function useEngine(page: Page = "main") {
	const AGENT_KEY = AGENT_KEYS[page];
	const CHAT_KEY = CHAT_KEYS[page];
	const [items, setItems] = useState<ChatItem[]>([]);
	const [chatId, setChatId] = useState<string | null>(() => {
		takeChatLink(CHAT_KEY);
		return storeGet(CHAT_KEY);
	});
	const [running, setRunning] = useState(false);
	const [connected, setConnected] = useState(false);
	/** Not connected because the Engine is still starting (/api/health ready: false; Archive/desktop-app-plan.md step 2). */
	const [starting, setStarting] = useState(false);
	const [agent, setAgent] = useState<AgentInfo | undefined>();
	const [agents, setAgents] = useState<string[]>([]);
	const [sync, setSync] = useState<{ state: SyncState; message?: string }>({ state: "syncing" });
	const [jobs, setJobs] = useState<JobsStateMessage>({ running: 0, queued: 0, failed: 0, paused: true });
	const [jobsVersion, setJobsVersion] = useState(0);
	const [toasts, setToasts] = useState<Toast[]>([]);
	/** Bumped on graph_changed: the course graph refetches. */
	const [graphVersion, setGraphVersion] = useState(0);
	const [pause, setPause] = useState<PauseInfo | undefined>();
	/** The latest worked example that arrived live (not from a replay): the chat scrolls it into view (E6). */
	const [exampleShown, setExampleShown] = useState<{ id: string } | undefined>();
	/** The running turn is a hidden Förklara turn (the chat doesn't jump to the bottom). Reset by every other turn start. */
	const quietTurn = useRef(false);
	/** The busy saved chats (header counter, Chattar markers). */
	const [chatsStatus, setChatsStatus] = useState<ChatStatus[]>([]);
	const [now, setNow] = useState(() => Date.now());
	const wsRef = useRef<WebSocket | undefined>(undefined);
	const wantedAgent = useRef(initialAgent(page));
	/** Sandbox: the model choice sent with start/resume (unset outside the sandbox). */
	const wantedModel = useRef(storeGet(MODEL_KEY) as ModelChoice | null);
	const modelOpt = useCallback(() => (wantedModel.current ? { model: wantedModel.current } : {}), []);
	const toastId = useRef(0);
	const previewId = useRef(0);
	const previewWaiters = useRef(new Map<string, (r: { latex: string | null; error?: string }) => void>());
	const phoneWaiters = useRef(new Map<string, (r: PhoneToken) => void>());
	const phoneListeners = useRef(new Set<(u: PhoneUpload) => void>());

	const sendRaw = useCallback((msg: ClientMessage) => {
		const ws = wsRef.current;
		if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
	}, []);

	const addToast = useCallback((text: string, level: Toast["level"]) => {
		const id = ++toastId.current;
		setToasts((t) => [...t, { id, text, level }]);
		window.setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), TOAST_MS);
	}, []);

	const dismissToast = useCallback((id: number) => setToasts((t) => t.filter((x) => x.id !== id)), []);

	/** The open saved chat (auto-resume, highlighted in the Chattar panel). */
	const rememberChat = useCallback(
		(id: string | null) => {
			storeSet(CHAT_KEY, id);
			setChatId(id);
		},
		[CHAT_KEY],
	);

	const handle = useCallback(
		(msg: ServerMessage) => {
			// Chat items (shared with the transcript replay).
			setItems((it) => reduceItems(it, msg));
			switch (msg.type) {
				case "model_set":
					setAgent((a) => (a ? { ...a, model: msg.model, thinking: msg.thinking } : a));
					break;
				case "started":
					setAgent({ agent: msg.agent, model: msg.model, thinking: msg.thinking, tools: msg.tools, uploads: msg.uploads });
					if (msg.auto_prompt) setRunning(true);
					if (msg.chat_id) rememberChat(msg.chat_id);
					if (msg.resumed && msg.agent !== DRILL_AGENT && !(page === "memorera" && msg.agent === SEED_AGENT.card)) {
						// The picker / New chat follow the reopened chat's role (not the Driller: it needs a seeded start).
						wantedAgent.current = msg.agent;
						storeSet(AGENT_KEY, msg.agent);
					}
					break;
				case "auto_prompt":
					quietTurn.current = false;
					setRunning(true);
					break;
				case "example":
					setExampleShown({ id: msg.id });
					break;
				case "example_turn":
					// A hidden Förklara turn: working indicator, but the view stays at the player.
					quietTurn.current = true;
					setRunning(true);
					break;
				case "history":
					setItems(replayHistory(msg.events, msg.interrupted, msg.restored, msg.running));
					// Restored cards or a live turn: the turn is still running (Stop shown, input locked) until its done.
					setRunning(!!msg.running || (msg.interrupted && !!msg.restored?.length));
					break;
				case "chat_event":
					// Another tab's message starts a turn.
					if (msg.event.kind === "user") setRunning(true);
					break;
				case "refused":
					addToast(msg.text, "warning");
					break;
				case "chats_status":
					setChatsStatus(msg.chats);
					break;
				case "chat_saved":
					rememberChat(msg.chat_id);
					break;
				case "chat_deleted":
					rememberChat(null);
					setItems([]);
					setRunning(false);
					sendRaw({ type: "start", agent: wantedAgent.current, ...modelOpt() });
					break;
				case "graph_changed":
					setGraphVersion((v) => v + 1);
					break;
				case "pause":
					setPause({ threshold: msg.threshold, taken_at: msg.taken_at, entries: msg.entries });
					setNow(Date.now());
					break;
				case "done":
					quietTurn.current = false;
					setRunning(false);
					break;
				case "sync":
					setSync({ state: msg.state, message: msg.message });
					break;
				case "jobs": {
					const { type: _t, ...state } = msg;
					setJobs(state);
					setJobsVersion((v) => v + 1);
					break;
				}
				case "toast":
					addToast(msg.text, msg.level);
					break;
				case "phone_token": {
					const key = JSON.stringify(msg.target);
					const w = phoneWaiters.current.get(key);
					phoneWaiters.current.delete(key);
					w?.({ url: msg.url, qr_svg: msg.qr_svg, error: msg.error });
					break;
				}
				case "phone_upload":
					for (const l of phoneListeners.current) l({ target: msg.target, problem: msg.problem, images: msg.images });
					break;
				case "preview": {
					const w = previewWaiters.current.get(msg.id);
					previewWaiters.current.delete(msg.id);
					w?.({ latex: msg.latex, error: msg.error });
					break;
				}
			}
		},
		[addToast, sendRaw, rememberChat, page, AGENT_KEY, modelOpt],
	);

	// Agent list for the picker.
	useEffect(() => {
		fetch("/api/agents")
			.then((r) => r.json())
			.then((b: { agents: string[] }) => setAgents(b.agents))
			.catch(() => undefined);
	}, [connected]);

	// Connect, and reconnect when the server restarts.
	useEffect(() => {
		let closed = false;
		let retry: number | undefined;
		let probe: number | undefined;
		/** While not connected: "Startar…" when the Engine listens but its app isn't loaded yet, else "disconnected". */
		const probeHealth = () =>
			fetch("/api/health")
				.then((r) => r.json())
				.then((b: { ready?: boolean }) => {
					if (!closed && wsRef.current?.readyState !== WebSocket.OPEN) setStarting(b.ready === false);
				})
				.catch(() => setStarting(false));
		const connect = () => {
			const proto = location.protocol === "https:" ? "wss" : "ws";
			const ws = new WebSocket(`${proto}://${location.host}/ws`);
			wsRef.current = ws;
			// The Engine holds the upgrade while it starts: check why we aren't connected yet.
			window.clearTimeout(probe);
			probe = window.setTimeout(() => {
				if (ws.readyState === WebSocket.CONNECTING) void probeHealth();
			}, 300);
			ws.onopen = () => {
				setConnected(true);
				setStarting(false);
				// Either the saved chat is replayed (history) or a new chat starts.
				setItems([]);
				setRunning(false);
				const chat = storeGet(CHAT_KEY);
				ws.send(
					JSON.stringify(
						(chat
							? { type: "resume", chat, agent: wantedAgent.current, ...modelOpt() }
							: { type: "start", agent: wantedAgent.current, ...modelOpt() }) satisfies ClientMessage,
					),
				);
			};
			ws.onmessage = (ev) => handle(JSON.parse(ev.data as string) as ServerMessage);
			ws.onclose = () => {
				setConnected(false);
				if (closed) return;
				void probeHealth();
				retry = window.setTimeout(connect, 1000);
			};
		};
		connect();
		return () => {
			closed = true;
			window.clearTimeout(retry);
			window.clearTimeout(probe);
			wsRef.current?.close();
		};
	}, [handle, CHAT_KEY, modelOpt]);

	const send = useCallback(
		async (text: string, attachments: Attachment[]) => {
			const images = attachments.flatMap((a) => (a.image ? [a.image] : []));
			const names = attachments.filter((a) => !a.image).map((a) => a.file.name);
			setItems((it) => [...it, { role: "user", text, images, files: names }]);
			quietTurn.current = false;
			setRunning(true);
			let files: string[] = [];
			if (agent?.uploads === "material" && attachments.length) {
				try {
					files = await uploadFiles(agent.agent, attachments.map((a) => a.file));
				} catch (err) {
					setItems((it) => [...it, { role: "error", message: (err as Error).message }]);
					setRunning(false);
					return;
				}
			}
			sendRaw({ type: "prompt", text, images, files, display_files: names });
		},
		[sendRaw, agent],
	);

	const abort = useCallback(() => sendRaw({ type: "abort" }), [sendRaw]);

	const answerMcq = useCallback(
		(id: string, answer: McqAnswer) => {
			setItems((it) => updateMcq(it, id, (p) => (p.status === "open" ? { ...p, status: "sent", answer } : p)));
			sendRaw({ type: "mcq_answer", id, ...answer });
		},
		[sendRaw],
	);

	const answerExercise = useCallback(
		(id: string, answer: ExerciseAnswer) => {
			setItems((it) => updateExercise(it, id, (p) => (p.status === "open" ? { ...p, status: "sent", answer } : p)));
			sendRaw({ type: "exercise_answer", id, ...answer });
		},
		[sendRaw],
	);

	/** Answer a feedback box's waiting follow-up question; text null = Hoppa över. */
	const followUpAnswer = useCallback(
		(id: string, text: string | null) => {
			setItems((it) => updateFeedback(it, id, (p) => (p.follow_up?.state === "waiting" ? { ...p, sent: true } : p)));
			sendRaw({ type: "follow_up_answer", id, text });
		},
		[sendRaw],
	);

	/** Worked example: the Förklara pause's explanation (the server judges it in a hidden turn, queued while busy). */
	const exampleExplain = useCallback((id: string, step: number, text: string) => sendRaw({ type: "example_explain", example_id: id, step, text }), [sendRaw]);
	/** Worked example: Fråga om steget (answered by a side session; the answer comes as example_update). */
	const exampleQuestion = useCallback((id: string, step: number, text: string) => sendRaw({ type: "example_question", example_id: id, step, text }), [sendRaw]);
	/** Worked example: a quick choice (option index) or Hoppa över (choice undefined). */
	const exampleEvent = useCallback(
		(id: string, step: number, choice: number | undefined) =>
			sendRaw(choice === undefined ? { type: "example_event", example_id: id, step, skipped: true } : { type: "example_event", example_id: id, step, choice }),
		[sendRaw],
	);

	/** Hand in the tenta card (photos per problem, null = Vet inte). */
	const answerWritten = useCallback(
		(id: string, answer: WrittenAnswer) => {
			setItems((it) => updateWritten(it, id, (p) => (p.status === "open" ? { ...p, status: "sent", answer } : p)));
			sendRaw({ type: "written_answer", id, ...answer });
		},
		[sendRaw],
	);

	/**
	 * Memorera "Lämna in för rättning": a fresh Grader chat in this tab (the server starts it); the user bubble shows
	 * the same first prompt the server sends, with the photos.
	 */
	const cardSubmit = useCallback(
		(cardId: string, images: ImageAttachment[], text: string) => {
			rememberChat(null);
			setItems([{ role: "user", text, images, files: [] }]);
			setRunning(true);
			sendRaw({ type: "card_submit", card_id: cardId, images });
		},
		[sendRaw, rememberChat],
	);

	/** Provtenta "Lämna in": the user bubble (same text as the server's prompt) and the photos per problem. */
	const mockSubmit = useCallback(
		(runId: string, problems: { number: number; images: ImageAttachment[] }[], text: string) => {
			setItems((it) => [...it, { role: "user", text, images: problems.flatMap((p) => p.images), files: [] }]);
			setRunning(true);
			sendRaw({ type: "mock_submit", run_id: runId, problems });
		},
		[sendRaw],
	);

	/** A fresh QR / URL for the phone upload page of this target. */
	const requestPhoneToken = useCallback(
		(target: PhoneTarget) =>
			new Promise<PhoneToken>((resolve) => {
				const key = JSON.stringify(target);
				phoneWaiters.current.set(key, resolve);
				sendRaw({ type: "phone_token_request", target });
				window.setTimeout(() => {
					if (phoneWaiters.current.get(key) === resolve) {
						phoneWaiters.current.delete(key);
						resolve({ url: null, qr_svg: null, error: "Ingen QR-kod (timeout)." });
					}
				}, 8000);
			}),
		[sendRaw],
	);

	/** Listen for phone uploads (all targets; the listener filters). Returns the unsubscribe. */
	const subscribePhone = useCallback((fn: (u: PhoneUpload) => void) => {
		phoneListeners.current.add(fn);
		return () => {
			phoneListeners.current.delete(fn);
		};
	}, []);

	/** Live preview of an exercise answer (SymPy on the server). */
	const requestPreview = useCallback(
		(answerType: ExerciseAnswerType, text: string, vars?: string[]) =>
			new Promise<{ latex: string | null; error?: string }>((resolve) => {
				const id = String(++previewId.current);
				previewWaiters.current.set(id, resolve);
				sendRaw({ type: "preview_request", id, answer_type: answerType, text, ...(vars?.length ? { vars } : {}) });
				window.setTimeout(() => {
					if (previewWaiters.current.delete(id)) resolve({ latex: null, error: "Ingen förhandsvisning (timeout)." });
				}, 8000);
			}),
		[sendRaw],
	);

	const newChat = useCallback(() => {
		rememberChat(null);
		setItems([]);
		setRunning(false);
		sendRaw({ type: "start", agent: wantedAgent.current, ...modelOpt() });
	}, [sendRaw, rememberChat, modelOpt]);

	/** Switching agent starts a new chat; the choice is remembered. */
	const switchAgent = useCallback(
		(name: string) => {
			wantedAgent.current = name;
			storeSet(AGENT_KEY, name);
			rememberChat(null);
			setItems([]);
			setRunning(false);
			sendRaw({ type: "start", agent: name, ...modelOpt() });
		},
		[sendRaw, rememberChat, modelOpt],
	);

	/** Reopen a saved chat (Chattar panel); replaces the current chat. */
	const openChat = useCallback(
		(id: string) => {
			setItems([]);
			setRunning(false);
			sendRaw({ type: "resume", chat: id, agent: wantedAgent.current, ...modelOpt() });
		},
		[sendRaw, modelOpt],
	);

	/** A remembered agent that no longer exists (e.g. a removed role) falls back to the page's default. */
	useEffect(() => {
		const fallback = agents.includes(PAGE_FALLBACK[page]) ? PAGE_FALLBACK[page] : FALLBACK_AGENT;
		if (agents.length && !agents.includes(wantedAgent.current) && agents.includes(fallback)) switchAgent(fallback);
	}, [agents, switchAgent, page]);

	/** Start a seeded chat from the course graph (replaces the current chat). */
	const startSeeded = useCallback(
		(seed: SessionSeed) => {
			const name = SEED_AGENT[seed.kind];
			// The Memorera page's seeds (Grader hand-in, Fel i kortet) don't change its default role.
			if (name !== DRILL_AGENT && page !== "memorera") {
				wantedAgent.current = name;
				storeSet(AGENT_KEY, name);
			}
			rememberChat(null);
			setItems([]);
			setRunning(false);
			sendRaw({ type: "start", agent: name, seed, ...modelOpt() });
		},
		[sendRaw, rememberChat, page, AGENT_KEY, modelOpt],
	);

	/** Switch role within the current chat (Drilla / Nästa item / Tillbaka till Teachern): divider + fresh session. */
	const switchTo = useCallback(
		(seed: SessionSeed) => {
			sendRaw({ type: "switch", seed });
		},
		[sendRaw],
	);

	/** Driller chats: "Nästa uppgift" at this level (skips an open follow-up question). */
	const drillNext = useCallback(
		(difficulty: DrillDifficulty) => {
			setRunning(true);
			sendRaw({ type: "drill_next", difficulty });
		},
		[sendRaw],
	);

	/** Teacher chats: Testa mig (action test) / Fortsätt (action continue); the server sends the fixed prompt. */
	const teachNext = useCallback(
		(action: "test" | "continue") => {
			setRunning(true);
			sendRaw({ type: "teach_next", action });
		},
		[sendRaw],
	);

	/** Sandbox: Claude / Puppet for the open chat (set_model, only when idle) and for new chats. */
	const setModel = useCallback(
		(model: ModelChoice) => {
			wantedModel.current = model;
			storeSet(MODEL_KEY, model);
			sendRaw({ type: "set_model", model });
		},
		[sendRaw],
	);
	/** The open chat's model as a choice (from the started / model_set model string). */
	const modelChoice: ModelChoice = agent?.model.startsWith("puppet/") ? "puppet" : "claude";

	const jobsStart = useCallback(() => sendRaw({ type: "jobs_start" }), [sendRaw]);
	const jobsPause = useCallback(() => sendRaw({ type: "jobs_pause" }), [sendRaw]);
	const jobRetry = useCallback((id: string) => sendRaw({ type: "job_retry", id }), [sendRaw]);

	const pauseSetThreshold = useCallback((n: number) => sendRaw({ type: "pause_set_threshold", threshold: n }), [sendRaw]);
	const pauseTaken = useCallback(() => sendRaw({ type: "pause_taken" }), [sendRaw]);

	useEffect(() => {
		const t = window.setInterval(() => setNow(Date.now()), PAUSE_TICK_MS);
		return () => window.clearInterval(t);
	}, []);
	const livePts = pause ? pausePoints(pause, now) : 0;
	const liveOver = !!pause && livePts >= pause.threshold;
	// Latch: the reminder stays on after the points expire, until a pause (new taken_at) or a threshold change.
	const [pauseLatched, setPauseLatched] = useState(false);
	useEffect(() => {
		if (liveOver) setPauseLatched(true);
	}, [liveOver]);
	useEffect(() => {
		setPauseLatched(liveOver);
		// Deps are only the pause setting on purpose (not liveOver): re-evaluate on a pause or threshold change.
	}, [pause?.threshold, pause?.taken_at]);
	const pauseOver = liveOver || pauseLatched;
	const pausePts = pauseOver && pause ? Math.max(pause.threshold, livePts) : livePts;

	return {
		items,
		exampleShown,
		quietTurn,
		exampleExplain,
		exampleEvent,
		exampleQuestion,
		chatId,
		chatsStatus,
		running,
		connected,
		starting,
		agent,
		agents,
		sync,
		jobs,
		jobsVersion,
		toasts,
		addToast,
		dismissToast,
		send,
		abort,
		answerMcq,
		answerExercise,
		answerWritten,
		followUpAnswer,
		mockSubmit,
		cardSubmit,
		requestPhoneToken,
		subscribePhone,
		requestPreview,
		newChat,
		switchAgent,
		openChat,
		startSeeded,
		switchTo,
		drillNext,
		teachNext,
		setModel,
		modelChoice,
		graphVersion,
		jobsStart,
		jobsPause,
		jobRetry,
		/** undefined until the server sent the pause state. */
		pause,
		pausePoints: pausePts,
		pauseOver,
		pauseSetThreshold,
		pauseTaken,
	};
}
