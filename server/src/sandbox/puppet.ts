/**
 * The puppet model (Archive/sandbox-plan.md step 3), sandbox mode only: a pi-ai faux provider ("puppet/puppet")
 * registered on the shared ModelRuntime. Each model request of a chat that uses it waits in a queue until the AI in
 * the terminal answers with `npm run puppet -- reply` (HTTP: GET /api/puppet/wait, POST /api/puppet/reply).
 * No timeout; Stop (the request's abort signal) cancels it.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type AssistantMessage, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { PrototypeBlock } from "../protocol.ts";

export const PUPPET_PROVIDER = "puppet";
export const PUPPET_MODEL = "puppet";
const PUPPET_DIR = "E:\\Learning\\Sandbox\\puppet";
/** A long-poll wait answers 204 after this long without a request (the CLI polls again). */
const WAIT_MS = 25_000;
/** The puppet counts as listening this long after its last wait ended or reply came (the CLI's re-poll / reply→wait gap). */
const LISTEN_GRACE_MS = 10_000;

/** What a chat session tells the puppet (registered by chats/runtime.ts per pi session). */
export interface PuppetSessionInfo {
	agent: string;
	chatId: () => string | null;
	/** A warning toast in the chat (no puppet wait is listening). */
	warn: (text: string) => void;
	/** A worked example's step-question side session (its requests are marked side). */
	side?: boolean;
}

/** One item of `new`: what came in since the last assistant reply. */
type NewItem =
	| { role: "user"; text: string }
	| { role: "tool_result"; tool: string; tool_call_id: string; is_error: boolean; text: string };

export interface PuppetRequestView {
	request_id: string;
	chat_id: string | null;
	agent: string;
	new: NewItem[];
	full_path: string;
	/** Tool names of the session (a reply may only call these). */
	tools: string[];
	/** A step-question side session (Archive/worked-examples-plan.md Phase 3): answer with answer_step_question. */
	side?: boolean;
}

interface PendingRequest {
	view: PuppetRequestView;
	sessionId: string | undefined;
	resolve: (m: AssistantMessage) => void;
}

const sessions = new Map<string, PuppetSessionInfo>();
/** Unanswered requests, oldest first. */
const queue: PendingRequest[] = [];
const waiters = new Set<(r: PuppetRequestView) => void>();
let lastWaitEnded = 0;
/** Prototype blocks of a reply, sent by chats/runtime.ts when the assistant message ends (responseId = request id). */
const prototypes = new Map<string, PrototypeBlock[]>();

let registered = false;

/** Register the puppet provider on the runtime (once; sandbox mode only). */
export function registerPuppet(runtime: ModelRuntime): void {
	if (registered) return;
	registered = true;
	const faux = fauxProvider({ provider: PUPPET_PROVIDER, models: [{ id: PUPPET_MODEL, name: "Puppet", reasoning: false, input: ["text", "image"] }] });
	// Every request consumes one queued step; keep the queue full of the same factory.
	const factory: FauxResponseFactory = (context, options) => {
		if (faux.getPendingResponseCount() < 100) faux.appendResponses(Array(1000).fill(factory));
		return request(context as unknown as TranscriptLike, options?.sessionId, options?.signal);
	};
	faux.setResponses(Array(1000).fill(factory));
	runtime.registerNativeProvider(faux.provider);
}

export function registerPuppetSession(sessionId: string, info: PuppetSessionInfo): void {
	sessions.set(sessionId, info);
}

/** The pi session was disposed: its open requests end as aborted. */
export function unregisterPuppetSession(sessionId: string): void {
	sessions.delete(sessionId);
	presets.delete(sessionId);
	for (const r of [...queue]) if (r.sessionId === sessionId) finish(r, aborted(r.view.request_id));
}

export function takePrototypes(requestId: string | undefined): PrototypeBlock[] {
	if (!requestId) return [];
	const p = prototypes.get(requestId) ?? [];
	prototypes.delete(requestId);
	return p;
}

// ---------- requests ----------

type Block = { type: string; text?: string; thinking?: string; name?: string; id?: string; arguments?: unknown };
type TranscriptMessage = {
	role: string;
	content?: string | Block[];
	sections?: Record<string, string | null>;
	toolsAdded?: { name: string; description?: string; parameters?: unknown }[];
	toolsRemoved?: ({ name: string } | string)[];
	toolCallId?: string;
	toolName?: string;
	isError?: boolean;
};
type TranscriptLike = { messages: TranscriptMessage[] };

const textOf = (content: string | Block[] | undefined): string =>
	typeof content === "string"
		? content
		: (content ?? []).map((c) => (c.type === "text" ? (c.text ?? "") : c.type === "image" ? "[bild]" : `[${c.type}]`)).join("\n");

/** Replay the system messages: the current system prompt and tools. */
function systemState(messages: TranscriptMessage[]) {
	const contents: string[] = [];
	const sections: Record<string, string> = {};
	const tools = new Map<string, { name: string; description?: string; parameters?: unknown }>();
	for (const m of messages) {
		if (m.role !== "system") continue;
		const c = textOf(m.content);
		if (c) contents.push(c);
		for (const [k, v] of Object.entries(m.sections ?? {})) {
			if (v === null) delete sections[k];
			else sections[k] = v;
		}
		for (const t of m.toolsAdded ?? []) tools.set(t.name, t);
		for (const t of m.toolsRemoved ?? []) tools.delete(typeof t === "string" ? t : t.name);
	}
	return { system_prompt: [...contents, ...Object.values(sections)].join("\n\n"), tools: [...tools.values()] };
}

/** Everything after the last assistant message (user messages, tool results). */
function newItems(messages: TranscriptMessage[]): NewItem[] {
	let start = 0;
	messages.forEach((m, i) => {
		if (m.role === "assistant") start = i + 1;
	});
	const out: NewItem[] = [];
	for (const m of messages.slice(start)) {
		if (m.role === "user") out.push({ role: "user", text: textOf(m.content) });
		else if (m.role === "toolResult")
			out.push({ role: "tool_result", tool: m.toolName ?? "?", tool_call_id: m.toolCallId ?? "?", is_error: !!m.isError, text: textOf(m.content) });
	}
	return out;
}

function aborted(requestId: string): AssistantMessage {
	return fauxAssistantMessage([], { stopReason: "aborted", errorMessage: "Request was aborted", responseId: requestId });
}

function finish(r: PendingRequest, m: AssistantMessage): void {
	const i = queue.indexOf(r);
	if (i >= 0) queue.splice(i, 1);
	r.resolve(m);
}

const listening = () => waiters.size > 0 || Date.now() - lastWaitEnded < LISTEN_GRACE_MS;

function request(context: TranscriptLike, sessionId: string | undefined, signal: AbortSignal | undefined): Promise<AssistantMessage> {
	const info = sessionId ? sessions.get(sessionId) : undefined;
	const id = randomUUID();
	const preset = sessionId ? presets.get(sessionId) : undefined;
	if (sessionId) presets.delete(sessionId);
	if (signal?.aborted) return Promise.resolve(aborted(id));
	if (preset) return Promise.resolve(replyMessage(preset, id));
	const messages = context.messages ?? [];
	const { system_prompt, tools } = systemState(messages);
	const fullPath = path.join(PUPPET_DIR, `${id}.json`);
	const view: PuppetRequestView = {
		request_id: id,
		chat_id: info?.chatId() ?? null,
		agent: info?.agent ?? "?",
		new: newItems(messages),
		full_path: fullPath,
		tools: tools.map((t) => t.name),
		...(info?.side ? { side: true } : {}),
	};
	mkdirSync(PUPPET_DIR, { recursive: true });
	writeFileSync(fullPath, `${JSON.stringify({ ...view, system_prompt, tool_definitions: tools, messages }, null, 2)}\n`);
	return new Promise<AssistantMessage>((resolve) => {
		const pending: PendingRequest = { view, sessionId, resolve };
		queue.push(pending);
		signal?.addEventListener("abort", () => finish(pending, aborted(id)), { once: true });
		if (!listening()) info?.warn("Ingen puppet lyssnar: kör `npm run puppet -- wait` i Engine/.");
		for (const w of [...waiters]) w(view);
	});
}

/** GET /api/puppet/wait: the oldest unanswered request, or undefined after WAIT_MS (or when the client left). */
export function waitForRequest(onClose: (fn: () => void) => void): Promise<PuppetRequestView | undefined> {
	if (queue[0]) {
		lastWaitEnded = Date.now();
		return Promise.resolve(queue[0].view);
	}
	return new Promise((resolve) => {
		const done = (v: PuppetRequestView | undefined) => {
			if (!waiters.delete(waiter)) return;
			clearTimeout(timer);
			lastWaitEnded = Date.now();
			resolve(v);
		};
		const waiter = (v: PuppetRequestView) => done(v);
		const timer = setTimeout(() => done(undefined), WAIT_MS);
		waiters.add(waiter);
		onClose(() => done(undefined));
	});
}

export class PuppetReplyError extends Error {}

/** A validated puppet reply (reply's body without request_id). */
export interface ParsedReply {
	text: string;
	calls: { name: string; args: Record<string, unknown> }[];
	protos: PrototypeBlock[];
}

const replyErr = (msg: string): never => {
	throw new PuppetReplyError(msg);
};

/** Validate a reply ({text?, tool_calls?, prototypes?}) against the session's tool names; PuppetReplyError on a bad one. */
export function parseReply(body: unknown, tools: string[]): ParsedReply {
	const b = (body ?? {}) as { text?: unknown; tool_calls?: unknown; prototypes?: unknown };
	const err = replyErr;
	if (b.text !== undefined && typeof b.text !== "string") err("text must be a string.");
	const calls = b.tool_calls === undefined ? [] : Array.isArray(b.tool_calls) ? b.tool_calls : err("tool_calls must be a list of {name, args}.");
	const parsedCalls = calls.map((c, i) => {
		const call = (c ?? {}) as { name?: unknown; args?: unknown };
		if (typeof call.name !== "string") err(`tool_calls[${i}].name (string) is required.`);
		if (!tools.includes(call.name as string)) err(`tool_calls[${i}]: unknown tool "${String(call.name)}". This session's tools: ${tools.join(", ") || "(none)"}.`);
		const args = call.args === undefined ? {} : call.args;
		if (!args || typeof args !== "object" || Array.isArray(args)) err(`tool_calls[${i}].args must be an object.`);
		return { name: call.name as string, args: args as Record<string, unknown> };
	});
	const protos = b.prototypes === undefined ? [] : Array.isArray(b.prototypes) ? b.prototypes : err("prototypes must be a list.");
	const parsedProtos = protos.map((p, i): PrototypeBlock => {
		const x = (p ?? {}) as { title?: unknown; html?: unknown; component?: unknown; props?: unknown };
		if (typeof x.title !== "string" || !x.title.trim()) err(`prototypes[${i}].title (string) is required.`);
		const title = (x.title as string).trim();
		if (typeof x.html === "string" && x.component === undefined) return { title, html: x.html };
		if (typeof x.component === "string" && x.html === undefined) {
			if (x.props !== undefined && (!x.props || typeof x.props !== "object" || Array.isArray(x.props))) err(`prototypes[${i}].props must be an object.`);
			return { title, component: x.component, props: (x.props ?? {}) as Record<string, unknown> };
		}
		return err(`prototypes[${i}] needs either html (string) or component (string) + props.`);
	});
	const text = [typeof b.text === "string" ? b.text : "", ...parsedProtos.map((p) => `[prototyp: ${p.title}]`)].filter((t) => t.trim()).join("\n\n");
	if (!text && parsedCalls.length === 0) err("A reply needs text, tool_calls or prototypes.");
	return { text, calls: parsedCalls, protos: parsedProtos };
}

/** The assistant message of a reply to request `requestId` (its prototype blocks are kept for takePrototypes). */
function replyMessage(p: ParsedReply, requestId: string): AssistantMessage {
	const content = [...(p.text ? [fauxText(p.text)] : []), ...p.calls.map((c) => fauxToolCall(c.name, c.args as never))];
	if (p.protos.length) prototypes.set(requestId, p.protos);
	return fauxAssistantMessage(content, { stopReason: p.calls.length ? "toolUse" : "stop", responseId: requestId });
}

/** POST /api/puppet/reply: validate and answer a request. */
export function reply(body: unknown): { ok: true } {
	const b = (body ?? {}) as { request_id?: unknown };
	if (typeof b.request_id !== "string") replyErr("request_id (string) is required.");
	const r =
		queue.find((x) => x.view.request_id === b.request_id) ?? replyErr(`Unknown or already answered request "${String(b.request_id)}". Run puppet wait for the current one.`);
	const parsed = parseReply(body, r.view.tools);
	lastWaitEnded = Date.now();
	finish(r, replyMessage(parsed, r.view.request_id));
	return { ok: true };
}

// ---------- push (Archive/sandbox-fixes-plan.md Phase 2) ----------

/** A pushed reply per pi session: its next request takes it at once (never queued). */
const presets = new Map<string, ParsedReply>();

export function presetReply(sessionId: string, parsed: ParsedReply): void {
	presets.set(sessionId, parsed);
}

/** The pushed turn ended without using its preset (e.g. Stop before the request): drop it. */
export function clearPreset(sessionId: string): void {
	presets.delete(sessionId);
}

/** The waiting requests of a chat (request ids, oldest first). */
export function pendingFor(chatId: string): string[] {
	return queue.filter((r) => r.view.chat_id === chatId).map((r) => r.view.request_id);
}

/** A `puppet wait` is listening (or was, within the grace period). */
export function isListening(): boolean {
	return listening();
}
