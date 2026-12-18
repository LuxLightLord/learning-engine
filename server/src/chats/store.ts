/**
 * Saved chats (plan: Archive/chat-persistence.md): per chat a meta file and an append-only UI transcript
 * in .sessions/chats/. The pi session files (model context) live in .sessions/ as before.
 */
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { config } from "../config.ts";
import type { ChatEvent, ChatSummary, ModelChoice } from "../protocol.ts";
import { deleteCardsFile } from "./cards.ts";

const CHATS_DIR = path.join(config.sessionsDir, "chats");
const TITLE_MAX = 80;
/** Delta buffer is flushed after this long without another delta. */
const DELTA_FLUSH_MS = 1000;
/** updated_at is written at most this often (plus on turn end). */
const META_THROTTLE_MS = 5000;

export interface ChatMeta extends ChatSummary {
	/** pi session file paths in order; the last one is the active session. */
	sessions: string[];
	/** Sandbox: the chat's model (Archive/sandbox-fixes-plan.md X6); missing in chats saved before it (and outside the sandbox). */
	model?: ModelChoice;
}

const metaPath = (id: string) => path.join(CHATS_DIR, `${id}.json`);
const eventsPath = (id: string) => path.join(CHATS_DIR, `${id}.events.jsonl`);
const validId = (id: string) => /^[0-9a-f-]{36}$/i.test(id);

function ensureDir(): void {
	if (!existsSync(CHATS_DIR)) mkdirSync(CHATS_DIR, { recursive: true });
}

function readMeta(id: string): ChatMeta | undefined {
	if (!validId(id)) return undefined;
	try {
		return JSON.parse(readFileSync(metaPath(id), "utf8")) as ChatMeta;
	} catch {
		return undefined;
	}
}

function writeMeta(meta: ChatMeta): void {
	ensureDir();
	writeFileSync(metaPath(meta.id), JSON.stringify(meta, null, "\t"));
}

/** The chat's meta (title, start role, sessions), or undefined if unknown. */
export function getMeta(id: string): ChatMeta | undefined {
	return readMeta(id);
}

export function makeTitle(text: string): string {
	const t = text.replace(/\s+/g, " ").trim();
	return t.length > TITLE_MAX ? `${t.slice(0, TITLE_MAX - 1)}…` : t;
}

/** Pending merged delta per chat + its flush timer. */
const deltaBuf = new Map<string, { kind: "text_delta" | "thinking_delta"; delta: string; timer: NodeJS.Timeout }>();
/** Last time updated_at was written per chat. */
const lastMetaWrite = new Map<string, number>();

function writeLine(id: string, ev: ChatEvent): void {
	ensureDir();
	appendFileSync(eventsPath(id), `${JSON.stringify(ev)}\n`);
}

function flushDelta(id: string): void {
	const b = deltaBuf.get(id);
	if (!b) return;
	clearTimeout(b.timer);
	deltaBuf.delete(id);
	if (readMeta(id)) writeLine(id, { kind: "server", msg: { type: b.kind, delta: b.delta } });
}

function touch(id: string, force: boolean): void {
	const now = Date.now();
	if (!force && now - (lastMetaWrite.get(id) ?? 0) < META_THROTTLE_MS) return;
	const meta = readMeta(id);
	if (!meta) return;
	meta.updated_at = new Date(now).toISOString();
	writeMeta(meta);
	lastMetaWrite.set(id, now);
}

export function createChat(agent: string, title: string): ChatMeta {
	const now = new Date().toISOString();
	const meta: ChatMeta = { id: randomUUID(), agent, title: makeTitle(title), created_at: now, updated_at: now, sessions: [] };
	writeMeta(meta);
	writeFileSync(eventsPath(meta.id), "");
	lastMetaWrite.set(meta.id, Date.now());
	return meta;
}

/** Append one event. Consecutive text/thinking deltas are merged; unknown (deleted) chats are ignored. */
export function appendEvent(id: string, ev: ChatEvent): void {
	if (ev.kind === "server" && (ev.msg.type === "text_delta" || ev.msg.type === "thinking_delta")) {
		const kind = ev.msg.type;
		const b = deltaBuf.get(id);
		if (b && b.kind === kind) {
			b.delta += ev.msg.delta;
			b.timer.refresh();
			return;
		}
		flushDelta(id);
		deltaBuf.set(id, { kind, delta: ev.msg.delta, timer: setTimeout(() => flushDelta(id), DELTA_FLUSH_MS) });
		return;
	}
	flushDelta(id);
	if (!readMeta(id)) return;
	writeLine(id, ev);
	touch(id, ev.kind === "server" && ev.msg.type === "done");
}

export function addSession(id: string, file: string): void {
	const meta = readMeta(id);
	if (!meta || meta.sessions.includes(file)) return;
	meta.sessions.push(file);
	writeMeta(meta);
}

/** Sandbox: store the chat's model (saved chat, set_model). */
export function setModel(id: string, model: ModelChoice): void {
	const meta = readMeta(id);
	if (!meta || meta.model === model) return;
	meta.model = model;
	writeMeta(meta);
}

export function listChats(filter: { agent?: string; q?: string } = {}): ChatSummary[] {
	if (!existsSync(CHATS_DIR)) return [];
	const q = filter.q?.trim().toLowerCase();
	const out: ChatSummary[] = [];
	for (const f of readdirSync(CHATS_DIR)) {
		if (!f.endsWith(".json")) continue;
		const m = readMeta(f.slice(0, -".json".length));
		if (!m) continue;
		if (filter.agent && m.agent !== filter.agent) continue;
		if (q && !m.title.toLowerCase().includes(q)) continue;
		out.push({ id: m.id, agent: m.agent, title: m.title, created_at: m.created_at, updated_at: m.updated_at });
	}
	return out.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
}

/** Meta + events; broken lines (e.g. a crash mid-write) are skipped. */
export function readChat(id: string): { meta: ChatMeta; events: ChatEvent[] } | undefined {
	flushDelta(id);
	const meta = readMeta(id);
	if (!meta) return undefined;
	let raw = "";
	try {
		raw = readFileSync(eventsPath(id), "utf8");
	} catch {
		// no events yet
	}
	const events: ChatEvent[] = [];
	for (const line of raw.split("\n")) {
		if (!line.trim()) continue;
		try {
			events.push(JSON.parse(line) as ChatEvent);
		} catch {
			// skip broken line
		}
	}
	return { meta, events };
}

/** Removes meta, transcript, saved cards and every pi session file of the chat. Returns false if unknown. */
export function deleteChat(id: string): boolean {
	const b = deltaBuf.get(id);
	if (b) {
		clearTimeout(b.timer);
		deltaBuf.delete(id);
	}
	const meta = readMeta(id);
	if (!meta) return false;
	const root = path.resolve(config.sessionsDir) + path.sep;
	for (const f of meta.sessions) if (path.resolve(f).startsWith(root)) rmSync(f, { force: true });
	rmSync(eventsPath(id), { force: true });
	deleteCardsFile(id);
	rmSync(metaPath(id), { force: true });
	lastMetaWrite.delete(id);
	return true;
}

/** Write the chat's pending delta (chat closed). */
export function flushChat(id: string): void {
	flushDelta(id);
}

/** Write all pending deltas (shutdown). */
export function flushAll(): void {
	for (const id of [...deltaBuf.keys()]) flushDelta(id);
}
