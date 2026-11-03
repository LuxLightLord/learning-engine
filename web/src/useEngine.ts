import { useCallback, useEffect, useRef, useState } from "react";
import type { ClientMessage, ImageAttachment, ServerMessage, SyncState } from "../../server/src/protocol.ts";

export type Part =
	| { kind: "text"; text: string }
	| { kind: "thinking"; text: string }
	| { kind: "tool"; id: string; name: string; args: unknown; status: "running" | "ok" | "error"; result?: string };

export type ChatItem =
	| { role: "user"; text: string; images: ImageAttachment[] }
	| { role: "assistant"; parts: Part[] }
	| { role: "error"; message: string; problems?: string[] }
	| { role: "notice"; text: string };

export interface AgentInfo {
	agent: string;
	model: string;
	thinking: string;
	tools: string[];
}

/** Agent used by the Foundation test chat. */
const DEFAULT_AGENT = "Assistant";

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

export function useEngine() {
	const [items, setItems] = useState<ChatItem[]>([]);
	const [running, setRunning] = useState(false);
	const [connected, setConnected] = useState(false);
	const [agent, setAgent] = useState<AgentInfo | undefined>();
	const [sync, setSync] = useState<{ state: SyncState; message?: string }>({ state: "syncing" });
	const wsRef = useRef<WebSocket | undefined>(undefined);
	const everConnected = useRef(false);

	const sendRaw = useCallback((msg: ClientMessage) => {
		const ws = wsRef.current;
		if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
	}, []);

	const handle = useCallback((msg: ServerMessage) => {
		switch (msg.type) {
			case "started":
				setAgent({ agent: msg.agent, model: msg.model, thinking: msg.thinking, tools: msg.tools });
				break;
			case "text_delta":
				setItems((it) => appendDelta(it, "text", msg.delta));
				break;
			case "thinking_delta":
				setItems((it) => appendDelta(it, "thinking", msg.delta));
				break;
			case "tool_start":
				setItems((it) =>
					updateTurn(it, (parts) => [
						...parts,
						{ kind: "tool", id: msg.id, name: msg.name, args: msg.args, status: "running" },
					]),
				);
				break;
			case "tool_end":
				setItems((it) =>
					updateTurn(it, (parts) =>
						parts.map((p) =>
							p.kind === "tool" && p.id === msg.id
								? { ...p, status: msg.isError ? "error" : "ok", result: msg.result }
								: p,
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
		}
	}, []);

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
				ws.send(JSON.stringify({ type: "start", agent: DEFAULT_AGENT } satisfies ClientMessage));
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
		(text: string, images: ImageAttachment[]) => {
			setItems((it) => [...it, { role: "user", text, images }]);
			setRunning(true);
			sendRaw({ type: "prompt", text, images });
		},
		[sendRaw],
	);

	const abort = useCallback(() => sendRaw({ type: "abort" }), [sendRaw]);

	const newChat = useCallback(() => {
		setItems([]);
		setRunning(false);
		sendRaw({ type: "start", agent: agent?.agent ?? DEFAULT_AGENT });
	}, [sendRaw, agent]);

	return { items, running, connected, agent, sync, send, abort, newChat };
}
