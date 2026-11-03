import type { Server } from "node:http";
import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { WebSocketServer, type WebSocket } from "ws";
import { createSessionForAgent } from "./agentSession.ts";
import type { ClientMessage, ServerMessage } from "./protocol.ts";
import { AgentLoadError, loadAgent } from "./vault/agents.ts";
import { getSyncStatus, onSyncStatus } from "./vault/sync.ts";
import { jobRunner } from "./jobs/runner.ts";

/** Role that receives final import reports in its open chats. */
const REPORT_AGENT = "Extractor";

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
		case "tool_execution_end":
			return {
				type: "tool_end",
				id: event.toolCallId,
				name: event.toolName,
				isError: event.isError,
				result: toolResultText(event.result),
			};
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

	constructor(private readonly ws: WebSocket) {
		const offSync = onSyncStatus((s) => this.send({ type: "sync", ...s }));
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
			this.disposeSession();
		});
	}

	private send(msg: ServerMessage): void {
		if (this.ws.readyState === this.ws.OPEN) this.ws.send(JSON.stringify(msg));
	}

	private disposeSession(): void {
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
					await this.start(msg.agent);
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

	/** Start a new chat: re-reads the agent note from the vault each time. */
	private async start(agentName: string): Promise<void> {
		this.disposeSession();
		const def = loadAgent(agentName);
		if (!def.chat) throw new AgentLoadError([`Agent/${agentName}.md has chat: false (job role, not a chat role)`]);
		const session = await createSessionForAgent(def);
		this.session = session;
		this.agentName = def.name;
		this.unsubscribe = session.subscribe((event) => {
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
		});
	}

	private async prompt(text: string, images: { data: string; mimeType: string }[], files: string[]): Promise<void> {
		if (!this.session) throw new Error("No active chat. Start one first.");
		if (this.session.isStreaming) throw new Error("The agent is still answering. Stop it or wait.");
		if (files.length) text = `${text}\n\nBifogade filer: ${files.join(", ")}`.trim();
		await this.session.prompt(text, {
			images: images.map((i) => ({ type: "image" as const, data: i.data, mimeType: i.mimeType })),
			expandPromptTemplates: false,
		});
	}
}

export function attachWebSocket(server: Server): void {
	const wss = new WebSocketServer({ server, path: "/ws" });
	wss.on("connection", (ws) => new Connection(ws));
}
