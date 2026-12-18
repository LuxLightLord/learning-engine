/**
 * The open chat runtimes (Plans/chat-runtime-plan.md): one ChatRuntime per saved chat id. A viewer joins (an open
 * runtime, else it is reopened from disk) and leaves. A runtime leaves memory only when it has no viewer and no
 * running turn (R4): checked when a viewer leaves and after every turn end. A private, unsaved runtime (R8) belongs to
 * its tab: registered once it is saved (first prompt), disposed when the tab leaves it before that.
 * The registry also broadcasts the busy chats (chats_status) to every connected tab (R3, R11).
 */
import type { ChatStatus, ModelChoice, ServerMessage } from "../protocol.ts";
import { AgentLoadError, type AgentDefinition, loadAgent } from "../vault/agents.ts";
import { ChatRuntime, type ChatViewer, currentRole, type RuntimeHooks } from "./runtime.ts";
import * as cards from "./cards.ts";
import * as chats from "./store.ts";

const runtimes = new Map<string, ChatRuntime>();
/** Every connected tab (chats_status goes to all of them). */
const allViewers = new Set<ChatViewer>();
/** chats_status is sent at most this often (and only when it changed). */
const STATUS_DEBOUNCE_MS = 300;
let statusTimer: NodeJS.Timeout | undefined;
let lastStatus = "";

const hooks: RuntimeHooks = {
	saved: (rt) => {
		if (rt.id) runtimes.set(rt.id, rt);
		changed();
	},
	// After the done is out (and pi has finished its event): the turn may have ended for good.
	settled: (rt) => void setTimeout(() => check(rt), 0),
	changed: () => changed(),
};

/**
 * The busy saved chats: an open runtime that is working or waiting, plus "väntar" for chats with saved cards on disk
 * and no runtime (after a restart, R11).
 */
function statusList(): ChatStatus[] {
	const out: ChatStatus[] = [];
	for (const [id, rt] of runtimes) {
		const state = rt.disposed ? undefined : rt.status();
		if (state) out.push({ id, title: rt.title, agent: rt.agent, state });
	}
	for (const id of cards.chatsWithCards()) {
		if (runtimes.has(id)) continue;
		const meta = chats.getMeta(id);
		if (meta) out.push({ id, title: meta.title, agent: meta.agent, state: "waiting" });
	}
	return out;
}

const statusMsg = (): ServerMessage => ({ type: "chats_status", chats: statusList() });

/** A chat's status may have changed: chats_status to every tab (debounced, only when it changed). */
function changed(): void {
	if (statusTimer) return;
	statusTimer = setTimeout(() => {
		statusTimer = undefined;
		const msg = statusMsg();
		const json = JSON.stringify(msg);
		if (json === lastStatus) return;
		lastStatus = json;
		for (const v of allViewers) v.send(msg);
	}, STATUS_DEBOUNCE_MS);
}

/** A tab connected: it gets the current status at once, then every change. */
export function addViewer(viewer: ChatViewer): void {
	allViewers.add(viewer);
	const msg = statusMsg();
	const json = JSON.stringify(msg);
	if (json === lastStatus) return viewer.send(msg);
	// Something changed unnoticed (e.g. a card file on disk): every tab gets it, so the "only when changed" check holds.
	lastStatus = json;
	for (const v of allViewers) v.send(msg);
}

export function removeViewer(viewer: ChatViewer): void {
	allViewers.delete(viewer);
}

/** R4: no viewer and idle → removed from memory. */
function check(rt: ChatRuntime): void {
	if (rt.disposed || rt.creating || rt.viewers.size > 0 || rt.isBusy()) return;
	remove(rt);
}

function remove(rt: ChatRuntime): void {
	if (rt.id && runtimes.get(rt.id) === rt) runtimes.delete(rt.id);
	rt.dispose();
	changed();
}

/** A fresh, private runtime for one tab (New chat, a seeded start, a card hand-in). */
export function create(model: ModelChoice, viewer: ChatViewer): ChatRuntime {
	const rt = new ChatRuntime(model, hooks);
	rt.viewers.add(viewer);
	return rt;
}

export type JoinResult =
	| { kind: "ok"; rt: ChatRuntime; ready: Promise<void> }
	| { kind: "missing" }
	| { kind: "load_error"; role: string; problems: string[] };

/**
 * A viewer opens a saved chat: an open runtime → started + history (live), else it is reopened from disk (today's resume)
 * with model (used only when the runtime is created). The runtime is returned synchronously; ready settles once the
 * viewer has its history.
 */
export function join(viewer: ChatViewer, chatId: string, model: ModelChoice): JoinResult {
	const open = runtimes.get(chatId);
	if (open && !open.disposed) return { kind: "ok", rt: open, ready: open.join(viewer) };
	return openFromDisk(chatId, model, viewer);
}

/** Reopen a saved chat from disk (today's resume, with card-restore); viewer undefined: Stop from Chattar. */
function openFromDisk(chatId: string, model: ModelChoice, viewer: ChatViewer | undefined): JoinResult {
	const chat = chats.readChat(chatId);
	if (!chat) return { kind: "missing" };
	// The role of the latest session (a Drilla / Till tentan switch changes it), not the start role.
	const role = currentRole(chat.events, chat.meta.agent);
	let def: AgentDefinition;
	try {
		def = loadAgent(role);
		if (!def.chat) throw new AgentLoadError([`Agent/${def.name}.md has chat: false (job role, not a chat role)`]);
	} catch (err) {
		if (!(err instanceof AgentLoadError)) throw err;
		return { kind: "load_error", role, problems: err.problems };
	}
	const rt = new ChatRuntime(model, hooks);
	if (viewer) rt.viewers.add(viewer);
	runtimes.set(chatId, rt);
	const ready = rt.resumeFrom(chat, def, viewer).then(
		() => {
			rt.creating = undefined;
			setTimeout(() => check(rt), 0);
		},
		(err: unknown) => {
			rt.creating = undefined;
			remove(rt);
			throw err;
		},
	);
	rt.creating = ready;
	return { kind: "ok", rt, ready };
}

/**
 * A viewer leaves its runtime (another chat, New chat, closed tab). A private runtime is disposed. toast: the leave
 * toast (R10) when the chat keeps working or waiting. Then the R4 check.
 */
export function leave(viewer: ChatViewer, rt: ChatRuntime, toast: boolean): void {
	rt.viewers.delete(viewer);
	if (rt.disposed) return;
	if (!rt.id) {
		rt.dispose();
		return;
	}
	if (toast && rt.isBusy()) viewer.send({ type: "toast", text: `'${rt.title}' fortsätter i bakgrunden`, level: "info" });
	check(rt);
}

/**
 * Stop from Chattar (POST /api/chats/:id/stop, R13): the same as the abort message. A chat with saved cards and no
 * runtime is reopened (without a tab) and stopped, so its cards end as Avbruten. false: unknown chat. Idle: no-op.
 */
export async function stop(chatId: string): Promise<boolean> {
	const open = runtimes.get(chatId);
	if (open && !open.disposed) {
		if (open.creating) await open.creating.catch(() => undefined);
		await open.abort();
		return true;
	}
	if (!chats.getMeta(chatId)) return false;
	if (cards.listCards(chatId).length === 0) return true;
	const r = openFromDisk(chatId, "claude", undefined);
	if (r.kind !== "ok") return true;
	await r.ready;
	if (!r.rt.disposed) await r.rt.abort();
	return true;
}

/** A chat was deleted (DELETE /api/chats/:id): its runtime is removed and every viewer starts a new chat. */
export function chatDeleted(id: string): void {
	// The chat's files go right after this (app.ts); the debounced status sees them gone.
	changed();
	const rt = runtimes.get(id);
	if (!rt) return;
	const viewers = [...rt.viewers];
	remove(rt);
	for (const v of viewers) v.send({ type: "chat_deleted" });
}
