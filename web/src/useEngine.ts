import { useCallback, useEffect, useRef, useState } from "react";
import type {
	ClientMessage,
	ExerciseAnswer,
	ExerciseAnswerType,
	ExerciseResult,
	ImageAttachment,
	JobsStateMessage,
	McqAnswer,
	McqResult,
	ServerMessage,
	SessionSeed,
	SyncState,
} from "../../server/src/protocol.ts";

/** Tools whose calls are shown as cards instead of tool lines (their args contain the key). */
const MCQ_TOOL = "ask_mcq";
const EXERCISE_TOOL = "ask_exercise";

export type McqPart = {
	kind: "mcq";
	id: string;
	question: string;
	options: string[];
	/** Show the confidence slider (Quizzer only). */
	confidence: boolean;
	/** Exam-equivalent points (shown on the card). */
	points: number;
	/** open: waiting for the user; sent: answered, waiting for the result; done: result shown; aborted: never answered. */
	status: "open" | "sent" | "done" | "aborted";
	answer?: McqAnswer;
	result?: McqResult;
};

export type ExercisePart = {
	kind: "exercise";
	id: string;
	problem: string;
	/** 1+ answer fields (label null for a single part). */
	parts: { label: string | null; answer_type: ExerciseAnswerType }[];
	/** Exam-equivalent points (shown on the card). */
	points: number;
	/** open: waiting for the user; sent: answered, waiting for the result; done: result shown (may still be "pending" until judged); aborted: never answered. */
	status: "open" | "sent" | "done" | "aborted";
	answer?: ExerciseAnswer;
	result?: ExerciseResult;
};

export type Part =
	| { kind: "text"; text: string }
	| { kind: "thinking"; text: string }
	| { kind: "tool"; id: string; name: string; args: unknown; status: "running" | "ok" | "error"; result?: string; details?: unknown }
	| McqPart
	| ExercisePart;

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
	/** The chat continued in a fresh session (earlier messages are no longer in context). */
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

/** Points answered within the last hour since the last pause, rounded to 1 decimal. */
function pausePoints(p: PauseInfo, now: number): number {
	const since = Math.max(now - PAUSE_WINDOW_MS, p.taken_at ? new Date(p.taken_at).getTime() : 0);
	const sum = p.entries.reduce((s, e) => (new Date(e.at).getTime() > since ? s + e.points : s), 0);
	return Math.round(sum * 10) / 10;
}

const FALLBACK_AGENT = "Extractor";
/** Role of a seeded start (mirrors the server). */
const SEED_AGENT: Record<SessionSeed["kind"], string> = { calibrate: "Quizzer", teach: "Teacher" };
const AGENT_KEY = "engine.agent";
const TOAST_MS = 8000;

function initialAgent(): string {
	try {
		return localStorage.getItem(AGENT_KEY) || FALLBACK_AGENT;
	} catch {
		return FALLBACK_AGENT;
	}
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

export function useEngine() {
	const [items, setItems] = useState<ChatItem[]>([]);
	const [running, setRunning] = useState(false);
	const [connected, setConnected] = useState(false);
	const [agent, setAgent] = useState<AgentInfo | undefined>();
	const [agents, setAgents] = useState<string[]>([]);
	const [sync, setSync] = useState<{ state: SyncState; message?: string }>({ state: "syncing" });
	const [jobs, setJobs] = useState<JobsStateMessage>({ running: 0, queued: 0, failed: 0, paused: true });
	const [jobsVersion, setJobsVersion] = useState(0);
	const [toasts, setToasts] = useState<Toast[]>([]);
	/** Bumped on graph_changed: the course graph refetches. */
	const [graphVersion, setGraphVersion] = useState(0);
	const [pause, setPause] = useState<PauseInfo | undefined>();
	const [now, setNow] = useState(() => Date.now());
	const wsRef = useRef<WebSocket | undefined>(undefined);
	const everConnected = useRef(false);
	const wantedAgent = useRef(initialAgent());
	const toastId = useRef(0);
	const previewId = useRef(0);
	const previewWaiters = useRef(new Map<string, (r: { latex: string | null; error?: string }) => void>());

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

	const handle = useCallback(
		(msg: ServerMessage) => {
			switch (msg.type) {
				case "started":
					setAgent({ agent: msg.agent, model: msg.model, thinking: msg.thinking, tools: msg.tools, uploads: msg.uploads });
					if (msg.auto_prompt) {
						const text = msg.auto_prompt;
						setItems((it) => [...it, { role: "system", text }]);
						setRunning(true);
					}
					break;
				case "graph_changed":
					setGraphVersion((v) => v + 1);
					break;
				case "pause":
					setPause({ threshold: msg.threshold, taken_at: msg.taken_at, entries: msg.entries });
					setNow(Date.now());
					break;
				case "text_delta":
					setItems((it) => appendDelta(it, "text", msg.delta));
					break;
				case "thinking_delta":
					setItems((it) => appendDelta(it, "thinking", msg.delta));
					break;
				case "tool_start":
					if (msg.name === MCQ_TOOL || msg.name === EXERCISE_TOOL) break; // shown as a card when the card message arrives
					setItems((it) =>
						updateTurn(it, (parts) => [...parts, { kind: "tool", id: msg.id, name: msg.name, args: msg.args, status: "running" }]),
					);
					break;
				case "tool_end":
					if (msg.name === MCQ_TOOL) {
						// A card that never got its result was aborted (Stop, chat closed, error).
						setItems((it) => updateMcq(it, msg.id, (p) => (p.status === "done" ? p : { ...p, status: "aborted" })));
						break;
					}
					if (msg.name === EXERCISE_TOOL) {
						setItems((it) => updateExercise(it, msg.id, (p) => (p.status === "done" ? p : { ...p, status: "aborted" })));
						break;
					}
					setItems((it) =>
						updateTurn(it, (parts) =>
							parts.map((p) =>
								p.kind === "tool" && p.id === msg.id ? { ...p, status: msg.isError ? "error" : "ok", result: msg.result, details: msg.details } : p,
							),
						),
					);
					break;
				case "error":
					setItems((it) => [...it, { role: "error", message: msg.message, problems: msg.problems }]);
					break;
				case "done":
					setRunning(false);
					if (msg.aborted) setItems((it) => [...it, { role: "notice", text: "Stopped." }]);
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
				case "report":
					setItems((it) => [...it, { role: "report", subject: msg.subject, text: msg.text }]);
					break;
				case "mcq":
					setItems((it) =>
						updateTurn(it, (parts) => [...parts, { kind: "mcq", id: msg.id, question: msg.question, options: msg.options, confidence: msg.confidence, points: msg.points, status: "open" }]),
					);
					break;
				case "exercise":
					setItems((it) =>
						updateTurn(it, (parts) => [
							...parts,
							{ kind: "exercise", id: msg.id, problem: msg.problem, parts: msg.parts, points: msg.points, status: "open" },
						]),
					);
					break;
				case "exercise_result": {
					const { type: _t, id, ...result } = msg;
					setItems((it) => updateExercise(it, id, (p) => ({ ...p, status: "done", result })));
					break;
				}
				case "preview": {
					const w = previewWaiters.current.get(msg.id);
					previewWaiters.current.delete(msg.id);
					w?.({ latex: msg.latex, error: msg.error });
					break;
				}
				case "context_reset":
					setItems((it) => [...it, { role: "divider", label: msg.label }]);
					break;
				case "mcq_result": {
					const { type: _t, id, ...result } = msg;
					setItems((it) => updateMcq(it, id, (p) => ({ ...p, status: "done", result })));
					break;
				}
			}
		},
		[addToast],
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
		const connect = () => {
			const proto = location.protocol === "https:" ? "wss" : "ws";
			const ws = new WebSocket(`${proto}://${location.host}/ws`);
			wsRef.current = ws;
			ws.onopen = () => {
				setConnected(true);
				if (everConnected.current) {
					setItems((it) => {
						if (!it.length) return it;
						// Cards of the old chat can no longer be answered.
						const closed = it.map((x) =>
							x.role === "assistant"
								? {
										...x,
										parts: x.parts.map((p) =>
											(p.kind === "mcq" || p.kind === "exercise") && p.status !== "done" ? { ...p, status: "aborted" as const } : p,
										),
									}
								: x,
						);
						return [...closed, { role: "notice", text: "Reconnected to the Engine. A new chat was started." }];
					});
				}
				everConnected.current = true;
				setRunning(false);
				ws.send(JSON.stringify({ type: "start", agent: wantedAgent.current } satisfies ClientMessage));
			};
			ws.onmessage = (ev) => handle(JSON.parse(ev.data as string) as ServerMessage);
			ws.onclose = () => {
				setConnected(false);
				if (!closed) retry = window.setTimeout(connect, 1000);
			};
		};
		connect();
		return () => {
			closed = true;
			window.clearTimeout(retry);
			wsRef.current?.close();
		};
	}, [handle]);

	const send = useCallback(
		async (text: string, attachments: Attachment[]) => {
			const images = attachments.flatMap((a) => (a.image ? [a.image] : []));
			const names = attachments.filter((a) => !a.image).map((a) => a.file.name);
			setItems((it) => [...it, { role: "user", text, images, files: names }]);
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
			sendRaw({ type: "prompt", text, images, files });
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

	/** Live preview of an exercise answer (SymPy on the server). */
	const requestPreview = useCallback(
		(answerType: ExerciseAnswerType, text: string) =>
			new Promise<{ latex: string | null; error?: string }>((resolve) => {
				const id = String(++previewId.current);
				previewWaiters.current.set(id, resolve);
				sendRaw({ type: "preview_request", id, answer_type: answerType, text });
				window.setTimeout(() => {
					if (previewWaiters.current.delete(id)) resolve({ latex: null, error: "Ingen förhandsvisning (timeout)." });
				}, 8000);
			}),
		[sendRaw],
	);

	const newChat = useCallback(() => {
		setItems([]);
		setRunning(false);
		sendRaw({ type: "start", agent: wantedAgent.current });
	}, [sendRaw]);

	/** Switching agent starts a new chat; the choice is remembered. */
	const switchAgent = useCallback(
		(name: string) => {
			wantedAgent.current = name;
			try {
				localStorage.setItem(AGENT_KEY, name);
			} catch {
				// ignore
			}
			setItems([]);
			setRunning(false);
			sendRaw({ type: "start", agent: name });
		},
		[sendRaw],
	);

	/** A remembered agent that no longer exists (e.g. a removed role) falls back to FALLBACK_AGENT. */
	useEffect(() => {
		if (agents.length && !agents.includes(wantedAgent.current) && agents.includes(FALLBACK_AGENT)) switchAgent(FALLBACK_AGENT);
	}, [agents, switchAgent]);

	/** Start a seeded chat from the course graph (replaces the current chat). */
	const startSeeded = useCallback(
		(seed: SessionSeed) => {
			const name = SEED_AGENT[seed.kind];
			wantedAgent.current = name;
			try {
				localStorage.setItem(AGENT_KEY, name);
			} catch {
				// ignore
			}
			setItems([]);
			setRunning(false);
			sendRaw({ type: "start", agent: name, seed });
		},
		[sendRaw],
	);

	const jobsStart = useCallback(() => sendRaw({ type: "jobs_start" }), [sendRaw]);
	const jobsPause = useCallback(() => sendRaw({ type: "jobs_pause" }), [sendRaw]);
	const jobRetry = useCallback((id: string) => sendRaw({ type: "job_retry", id }), [sendRaw]);

	const pauseSetThreshold = useCallback((n: number) => sendRaw({ type: "pause_set_threshold", threshold: n }), [sendRaw]);
	const pauseTaken = useCallback(() => sendRaw({ type: "pause_taken" }), [sendRaw]);

	useEffect(() => {
		const t = window.setInterval(() => setNow(Date.now()), PAUSE_TICK_MS);
		return () => window.clearInterval(t);
	}, []);
	const pausePts = pause ? pausePoints(pause, now) : 0;
	const pauseOver = !!pause && pausePts >= pause.threshold;

	return {
		items,
		running,
		connected,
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
		requestPreview,
		newChat,
		switchAgent,
		startSeeded,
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
