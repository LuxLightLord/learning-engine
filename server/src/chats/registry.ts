/**
 * The open chat runtimes (Plans/chat-runtime-plan.md): one ChatRuntime per saved chat id. A viewer joins (an open
 * runtime, else it is reopened from disk) and leaves. A runtime leaves memory only when it has no viewer and no
 * running turn (R4): checked when a viewer leaves and after every turn end. A private, unsaved runtime (R8) belongs to
 * its tab: registered once it is saved (first prompt), disposed when the tab leaves it before that.
 */
import type { ModelChoice } from "../protocol.ts";
import { AgentLoadError, type AgentDefinition, loadAgent } from "../vault/agents.ts";
import { ChatRuntime, type ChatViewer, currentRole, type RuntimeHooks } from "./runtime.ts";
import * as chats from "./store.ts";

const runtimes = new Map<string, ChatRuntime>();

const hooks: RuntimeHooks = {
	saved: (rt) => {
		if (rt.id) runtimes.set(rt.id, rt);
	},
	// After the done is out (and pi has finished its event): the turn may have ended for good.
	settled: (rt) => void setTimeout(() => check(rt), 0),
};

/** R4: no viewer and idle → removed from memory. */
function check(rt: ChatRuntime): void {
	if (rt.disposed || rt.creating || rt.viewers.size > 0 || rt.isBusy()) return;
	remove(rt);
}

function remove(rt: ChatRuntime): void {
	if (rt.id && runtimes.get(rt.id) === rt) runtimes.delete(rt.id);
	rt.dispose();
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
	rt.viewers.add(viewer);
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

/** A chat was deleted (DELETE /api/chats/:id): its runtime is removed and every viewer starts a new chat. */
export function chatDeleted(id: string): void {
	const rt = runtimes.get(id);
	if (!rt) return;
	const viewers = [...rt.viewers];
	remove(rt);
	for (const v of viewers) v.send({ type: "chat_deleted" });
}
