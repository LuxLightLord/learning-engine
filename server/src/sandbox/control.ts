/**
 * Remote control of sandbox chats from the terminal (Archive/sandbox-fixes-plan.md Phase 2): `npm run puppet -- start |
 * push | model | state` (puppetCli.ts) call the local-only HTTP routes in app.ts, which call these. They act on chat
 * ids: the Engine creates and drives the ChatRuntime itself (no tab needed). Never acts as the user (no card answers).
 */
import { type ChatRuntime, Refused, SEED_AGENT, seedPrompt } from "../chats/runtime.ts";
import * as registry from "../chats/registry.ts";
import { graphStructure } from "../graph/course.ts";
import { findSubject, listSubjects } from "../graph/store.ts";
import type { DrillDifficulty, ModelChoice, SessionSeed } from "../protocol.ts";
import { AgentLoadError } from "../vault/agents.ts";
import { isListening, pendingFor, PuppetReplyError } from "./puppet.ts";

/** A refused or bad command: the HTTP status and the message the CLI prints. */
export class ControlError extends Error {
	constructor(
		message: string,
		readonly status: 400 | 404 | 409,
		readonly problems?: string[],
	) {
		super(message);
	}
}

/** What start / push / model answer: the chat they acted on. */
export interface ChatRef {
	chat_id: string;
	title: string;
	agent: string;
	model: ModelChoice;
}

const MAX_CANDIDATES = 15;
const LEVELS: Record<string, DrillDifficulty> = { latt: "easy", lätt: "easy", medium: "medium", svar: "hard", svår: "hard", tenta: "exam" };
const norm = (s: string) => s.trim().toLowerCase();
const bad = (msg: string, problems?: string[]): never => {
	throw new ControlError(msg, 400, problems);
};

/** Known errors → ControlError (Refused 409, a bad reply / unloadable agent 400); anything else is rethrown. */
function mapError(err: unknown): never {
	if (err instanceof ControlError) throw err;
	if (err instanceof Refused) throw new ControlError(err.message, 409);
	if (err instanceof PuppetReplyError) throw new ControlError(err.message, 400);
	if (err instanceof AgentLoadError) throw new ControlError("Could not load agent", 400, err.problems);
	throw err;
}

function validModel(x: unknown): ModelChoice {
	if (x === undefined || x === "puppet") return "puppet";
	if (x === "claude") return "claude";
	return bad(`Unknown model "${String(x)}" (claude | puppet).`);
}

const optString = (x: unknown, what: string): string | undefined => {
	if (x === undefined || x === null) return undefined;
	if (typeof x !== "string") bad(`${what} must be a string.`);
	return x as string;
};

/** A name within a list, case-insensitive; unknown or ambiguous → 400 with the candidates (max 15). */
function pick<T extends { name: string }>(what: string, query: string, list: T[], where: string): T {
	const hits = list.filter((x) => norm(x.name) === norm(query));
	if (hits.length === 1) return hits[0]!;
	const near = hits.length > 1 ? hits : list.filter((x) => norm(x.name).includes(norm(query)));
	const cands = (near.length ? near : list).map((x) => x.name);
	const more = cands.length > MAX_CANDIDATES ? ` (+${cands.length - MAX_CANDIDATES} more)` : "";
	return bad(`${hits.length > 1 ? "Ambiguous" : "Unknown"} ${what} "${query}" in ${where}. Candidates: ${cands.slice(0, MAX_CANDIDATES).join(" · ")}${more}`);
}

/** "<subject>/<topic>" or "<subject>/<item>[,<item>…]" → a SessionSeed, matched against the sandbox DB (like the graph's buttons). */
export async function resolveSeed(kind: "teach" | "calibrate" | "drill", spec: string, level: string | undefined): Promise<SessionSeed> {
	const slash = spec.indexOf("/");
	if (slash < 0) bad(`--${kind} needs "<subject>/${kind === "drill" ? "<item>[,<item>…]" : "<topic>"}".`);
	const code = spec.slice(0, slash).trim();
	const rest = spec.slice(slash + 1).trim();
	const subject = await findSubject(code);
	if (!subject) {
		const all = (await listSubjects()).map((s) => s.code);
		bad(`Unknown subject "${code}". Subjects: ${all.slice(0, MAX_CANDIDATES).join(" · ") || "(none)"}`);
	}
	const g = await graphStructure(subject!.code);
	const where = subject!.code;
	if (kind !== "drill") {
		if (level !== undefined) bad("--level only goes with --drill.");
		const topic = pick("topic", rest, g.topics, where);
		return { kind, subject: where, topic: topic.name };
	}
	const difficulty = level === undefined ? "easy" : LEVELS[norm(level)];
	if (!difficulty) bad(`Unknown level "${level}" (latt | medium | svar | tenta).`);
	const names = rest
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
	if (names.length === 0) bad("--drill needs at least one item.");
	const items = [...g.nodeItems.values()].flat();
	const ids = names.map((n) => pick("item", n, items, where).id);
	return { kind: "drill", subject: where, items: [...new Set(ids)], difficulty: difficulty! };
}

function ref(rt: ChatRuntime): ChatRef {
	return { chat_id: rt.id ?? "", title: rt.title, agent: rt.role ?? rt.agent, model: rt.model };
}

/** POST /api/puppet/start: a new chat (no tab), a seeded start or a role with a prompt / a pushed first turn. */
export async function start(body: unknown): Promise<ChatRef> {
	const b = (body ?? {}) as Record<string, unknown>;
	const model = validModel(b.model);
	const teach = optString(b.teach, "teach");
	const calibrate = optString(b.calibrate, "calibrate");
	const drill = optString(b.drill, "drill");
	const agent = optString(b.agent, "agent");
	const prompt = optString(b.prompt, "prompt");
	const level = optString(b.level, "level");
	const note = optString(b.note, "note");
	const seeds = [teach !== undefined && "teach", calibrate !== undefined && "calibrate", drill !== undefined && "drill"].filter(Boolean) as ("teach" | "calibrate" | "drill")[];
	if (seeds.length > 1) bad("Give only one of --teach, --calibrate, --drill.");
	if (seeds.length === 1 && agent !== undefined) bad("--agent doesn't go with --teach/--calibrate/--drill (they pick the role).");
	if (seeds.length === 0 && agent === undefined) bad("Give --teach, --calibrate, --drill or --agent.");
	if (level !== undefined && seeds[0] !== "drill") bad("--level only goes with --drill.");
	if (seeds.length === 1 && (prompt !== undefined || b.push !== undefined)) bad("--prompt/--push only go with --agent.");
	if (agent !== undefined) {
		if (prompt === undefined && b.push === undefined) bad("--agent needs --prompt or --push (or use --teach/--calibrate/--drill).");
		if (prompt !== undefined && b.push !== undefined) bad("Give either --prompt or --push, not both.");
		if (prompt !== undefined && !prompt.trim()) bad("--prompt is empty.");
	}
	if (note !== undefined && b.push === undefined) bad("--note only goes with --push.");

	try {
		if (seeds.length === 1) {
			const kind = seeds[0]!;
			const seed = await resolveSeed(kind, (teach ?? calibrate ?? drill)!, level);
			const { prompt: first, title } = await seedPrompt(seed);
			return await withNewRuntime(model, (rt) => rt.start(SEED_AGENT[kind], first, { title }));
		}
		return await withNewRuntime(model, async (rt) => {
			await rt.start(agent!);
			if (prompt !== undefined) {
				// Logged as the user's message; the turn runs on (not awaited). Its errors end the turn in the chat.
				void rt.prompt(undefined, prompt, [], [], []).catch(() => undefined);
			} else await rt.push(b.push, note);
		});
	} catch (err) {
		mapError(err);
	}
}

/** A fresh tab-less runtime: run `fn`, answer once the chat is saved, then the R4 check. */
async function withNewRuntime(model: ModelChoice, fn: (rt: ChatRuntime) => Promise<void>): Promise<ChatRef> {
	const rt = registry.create(model);
	try {
		await fn(rt);
		if (!rt.id) throw new Error("The chat was not saved.");
		return ref(rt);
	} finally {
		registry.release(rt);
	}
}

/** The chat's runtime for one command (opened from disk without a tab if needed), released afterwards. */
async function withChat<T>(chatId: unknown, fn: (rt: ChatRuntime) => Promise<T>): Promise<T> {
	if (typeof chatId !== "string" || !chatId.trim()) bad("chat (id) is required.");
	let rt: ChatRuntime | undefined;
	try {
		rt = await registry.ensure((chatId as string).trim());
	} catch (err) {
		mapError(err);
	}
	if (!rt) throw new ControlError(`Unknown chat "${String(chatId)}".`, 404);
	try {
		return await fn(rt);
	} catch (err) {
		mapError(err);
	} finally {
		registry.release(rt);
	}
}

/** POST /api/puppet/push: the puppet starts and answers a turn in the chat ({chat, reply, note?}). */
export function push(body: unknown): Promise<ChatRef> {
	const b = (body ?? {}) as Record<string, unknown>;
	const note = optString(b.note, "note");
	return withChat(b.chat, async (rt) => {
		await rt.push(b.reply, note);
		return ref(rt);
	});
}

/** POST /api/puppet/model: switch the chat's model ({chat, model}); same as the dropdown (refused while busy). */
export function model(body: unknown): Promise<ChatRef> {
	const b = (body ?? {}) as Record<string, unknown>;
	if (b.model !== "claude" && b.model !== "puppet") bad(`model must be claude or puppet.`);
	return withChat(b.chat, async (rt) => {
		await rt.setModel(b.model as ModelChoice);
		return ref(rt);
	});
}

export interface ChatState extends registry.ChatDescription {
	/** Waiting puppet requests of the chat (ids, oldest first). */
	requests: string[];
	/** A `puppet wait` is listening. */
	listening: boolean;
	/** The other busy chats (chats_status). */
	others: { id: string; title: string; agent: string; state: "working" | "waiting" }[];
}

/** GET /api/puppet/state?chat=: answered by the server alone (never opens a chat). */
export function state(chatId: unknown): ChatState {
	if (typeof chatId !== "string" || !chatId.trim()) bad("chat (id) is required.");
	const id = (chatId as string).trim();
	const d = registry.describe(id);
	if (!d) throw new ControlError(`Unknown chat "${id}".`, 404);
	return { ...d, requests: pendingFor(id), listening: isListening(), others: registry.busyChats().filter((c) => c.id !== id) };
}
