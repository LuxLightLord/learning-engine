import { useCallback, useEffect, useRef, useState } from "react";
import type { ClientMessage, ImageAttachment, JobsStateMessage, ServerMessage, SyncState } from "../../server/src/protocol.ts";

export type Part =
	| { kind: "text"; text: string }
	| { kind: "thinking"; text: string }
	| { kind: "tool"; id: string; name: string; args: unknown; status: "running" | "ok" | "error"; result?: string };

export type ChatItem =
	| { role: "user"; text: string; images: ImageAttachment[]; files: string[] }
	| { role: "assistant"; parts: Part[] }
	| { role: "error"; message: string; problems?: string[] }
	| { role: "notice"; text: string }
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

const FALLBACK_AGENT = "Assistant";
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
	const wsRef = useRef<WebSocket | undefined>(undefined);
	const everConnected = useRef(false);
	const wantedAgent = useRef(initialAgent());
	const toastId = useRef(0);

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
					break;
				case "text_delta":
					setItems((it) => appendDelta(it, "text", msg.delta));
					break;
				case "thinking_delta":
					setItems((it) => appendDelta(it, "thinking", msg.delta));
					break;
				case "tool_start":
					setItems((it) =>
						updateTurn(it, (parts) => [...parts, { kind: "tool", id: msg.id, name: msg.name, args: msg.args, status: "running" }]),
					);
					break;
				case "tool_end":
					setItems((it) =>
						updateTurn(it, (parts) =>
							parts.map((p) => (p.kind === "tool" && p.id === msg.id ? { ...p, status: msg.isError ? "error" : "ok", result: msg.result } : p)),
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
					setItems((it) => (it.length ? [...it, { role: "notice", text: "Reconnected to the Engine. A new chat was started." }] : it));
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

	const jobsStart = useCallback(() => sendRaw({ type: "jobs_start" }), [sendRaw]);
	const jobsPause = useCallback(() => sendRaw({ type: "jobs_pause" }), [sendRaw]);
	const jobRetry = useCallback((id: string) => sendRaw({ type: "job_retry", id }), [sendRaw]);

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
		dismissToast,
		send,
		abort,
		newChat,
		switchAgent,
		jobsStart,
		jobsPause,
		jobRetry,
	};
}
