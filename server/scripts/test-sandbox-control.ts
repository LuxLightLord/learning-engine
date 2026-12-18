/**
 * Check of the sandbox remote control (Archive/sandbox-fixes-plan.md Phase 2: start / push / model / state and the chat's
 * stored model, X6) against the running sandbox Engine, through the HTTP routes the CLI uses, one WebSocket "tab", and
 * the puppet endpoints (this script answers the puppet itself).
 *
 *   npm run dev:sandbox                                      (in Engine/, first)
 *   cd server && npx tsx scripts/test-sandbox-control.ts     (KEEP=1 keeps the test chats in Chattar)
 *
 * Don't run `npm run puppet -- wait` at the same time: it would take the requests. The test chats are deleted at the end.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import type { ChatEvent, ClientMessage, ServerMessage } from "../src/protocol.ts";
import { sandboxEnv } from "../src/sandbox/env.ts";

const PORT = sandboxEnv().PORT?.trim() || "5184";
const BASE = `http://127.0.0.1:${PORT}`;
const TIMEOUT_MS = 20_000;
const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CHATS_DIR = path.join(SERVER_DIR, "..", ".sessions-sandbox", "chats");

let failed = 0;
function check(ok: boolean, what: string, detail = ""): void {
	console.log(`${ok ? "PASS" : "FAIL"}  ${what}${detail ? `  (${detail})` : ""}`);
	if (!ok) failed++;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A tab: a socket that records every server message. */
class Tab {
	readonly msgs: ServerMessage[] = [];
	private readonly ws: WebSocket;
	private waiters: (() => void)[] = [];
	readonly open: Promise<void>;

	constructor(readonly name: string) {
		this.ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
		this.open = new Promise((resolve, reject) => {
			this.ws.once("open", () => resolve());
			this.ws.once("error", reject);
		});
		this.ws.on("message", (raw) => {
			this.msgs.push(JSON.parse(raw.toString()) as ServerMessage);
			for (const w of this.waiters.splice(0)) w();
		});
	}

	send(msg: ClientMessage): void {
		this.ws.send(JSON.stringify(msg));
	}

	mark(): number {
		return this.msgs.length;
	}

	async waitFor<T extends ServerMessage["type"]>(type: T, pred: (m: Extract<ServerMessage, { type: T }>) => boolean = () => true, from = 0): Promise<Extract<ServerMessage, { type: T }>> {
		const end = Date.now() + TIMEOUT_MS;
		for (;;) {
			const hit = this.msgs.slice(from).find((m): m is Extract<ServerMessage, { type: T }> => m.type === type && pred(m as Extract<ServerMessage, { type: T }>));
			if (hit) return hit;
			const left = end - Date.now();
			if (left <= 0) throw new Error(`${this.name}: no ${type} within ${TIMEOUT_MS} ms`);
			await new Promise<void>((resolve) => {
				const t = setTimeout(resolve, left);
				this.waiters.push(() => {
					clearTimeout(t);
					resolve();
				});
			});
		}
	}

	close(): void {
		this.ws.close();
	}
}

async function connect(name: string): Promise<Tab> {
	const t = new Tab(name);
	await t.open;
	return t;
}

// ---------- HTTP ----------

type PuppetRequest = { request_id: string; chat_id: string | null; agent: string; new: { role: string; text: string; tool?: string }[]; tools: string[] };
type ChatRef = { chat_id: string; title: string; agent: string; model: string };
type ChatState = { title: string; agent: string; model?: string; state: string; viewers: number; cards: unknown[]; requests: string[]; listening: boolean };

async function post(route: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
	const r = await fetch(`${BASE}/api/puppet/${route}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
	return { status: r.status, body: (await r.json().catch(() => ({}))) as Record<string, unknown> };
}

async function state(chat: string): Promise<ChatState> {
	const r = await fetch(`${BASE}/api/puppet/state?chat=${chat}`);
	if (!r.ok) throw new Error(`state: HTTP ${r.status}`);
	return (await r.json()) as ChatState;
}

/** Poll the chat's state until pred holds (or the timeout). */
async function stateUntil(chat: string, pred: (s: ChatState) => boolean, ms = 8000): Promise<ChatState> {
	const end = Date.now() + ms;
	let s = await state(chat);
	while (!pred(s) && Date.now() < end) {
		await sleep(200);
		s = await state(chat);
	}
	return s;
}

async function puppetWait(ms = TIMEOUT_MS): Promise<PuppetRequest | undefined> {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		const ctl = new AbortController();
		const t = setTimeout(() => ctl.abort(), end - Date.now());
		try {
			const r = await fetch(`${BASE}/api/puppet/wait`, { signal: ctl.signal });
			if (r.status === 200) return (await r.json()) as PuppetRequest;
		} catch {
			return undefined;
		} finally {
			clearTimeout(t);
		}
	}
	return undefined;
}

async function puppetReply(body: { request_id: string; text?: string }): Promise<void> {
	const r = await post("reply", body);
	if (r.status !== 200) throw new Error(`puppet reply: ${String(r.body.error ?? r.status)}`);
}

/** Answer every further request of the turn with text, until none comes for `quiet` ms. */
async function finishTurn(first: PuppetRequest | undefined, text: string, quiet = 2500): Promise<void> {
	let req = first;
	while (req) {
		await puppetReply({ request_id: req.request_id, text });
		req = await puppetWait(quiet);
	}
}

/** The chat's saved transcript. */
function events(chat: string): ChatEvent[] {
	return readFileSync(path.join(CHATS_DIR, `${chat}.events.jsonl`), "utf8")
		.split("\n")
		.filter((l) => l.trim())
		.map((l) => JSON.parse(l) as ChatEvent);
}
const serverMsgs = (evs: ChatEvent[]) => evs.flatMap((e) => (e.kind === "server" ? [e.msg] : []));
const transcriptText = (evs: ChatEvent[]) => serverMsgs(evs).map((m) => (m.type === "text_delta" ? m.delta : "")).join("");
const autoPrompts = (evs: ChatEvent[]) => serverMsgs(evs).flatMap((m) => (m.type === "auto_prompt" ? [m.text] : []));

async function main(): Promise<void> {
	const health = (await fetch(`${BASE}/api/health`).then((r) => r.json()).catch(() => undefined)) as { sandbox?: boolean } | undefined;
	if (!health?.sandbox) throw new Error(`No sandbox Engine on ${BASE} (npm run dev:sandbox).`);
	const stale = await puppetWait(500);
	if (stale) throw new Error(`A puppet request is already waiting (${stale.request_id}, chat ${stale.chat_id}). Answer or stop it first.`);

	const subject = ((await fetch(`${BASE}/api/subjects`).then((r) => r.json())) as { subjects: { code: string }[] }).subjects[0]?.code;
	if (!subject) throw new Error("No subject in the sandbox DB.");
	const graph = (await fetch(`${BASE}/api/course-graph?subject=${encodeURIComponent(subject)}`).then((r) => r.json())) as { nodes: { items: { id: string; name: string }[] }[] };
	const item = graph.nodes.flatMap((n) => n.items)[0];
	if (!item) throw new Error(`No items in ${subject}.`);
	console.log(`Sandbox ${BASE} · ${subject} · item ${item.name}\n`);

	const chatsMade: string[] = [];
	const tabs: Tab[] = [];
	try {
		// ---- 1. start --drill by name (case-insensitive): a saved chat, a puppet request with its id; a tab sees the seed.
		const s1 = await post("start", { drill: `${subject.toLowerCase()}/${item.name.toUpperCase()}`, level: "latt" });
		const chat1 = String(s1.body.chat_id ?? "");
		if (chat1) chatsMade.push(chat1);
		check(s1.status === 200 && !!chat1 && s1.body.agent === "Driller" && s1.body.model === "puppet", "1a. start --drill (names) → a saved Driller puppet chat", `${s1.status} ${JSON.stringify(s1.body)}`);
		const req1 = await puppetWait();
		check(!!req1 && req1.chat_id === chat1 && req1.new.some((n) => n.role === "user" && n.text.startsWith("Drilla")), "1b. a puppet request with that chat id and the seeded prompt", req1?.chat_id ?? "no request");
		const A = await connect("A");
		tabs.push(A);
		A.send({ type: "resume", chat: chat1, agent: "Driller", model: "puppet" });
		const h1 = await A.waitFor("history");
		const seeded = h1.events.some((e) => e.kind === "server" && e.msg.type === "started" && !!e.msg.auto_prompt?.startsWith("Drilla"));
		check(seeded && h1.running === true, "1c. a tab resuming the chat sees the seeded prompt (turn running)");
		const st1 = await state(chat1);
		check(
			st1.state === "working" && st1.viewers === 1 && st1.model === "puppet" && st1.agent === "Driller" && !!req1 && st1.requests.includes(req1.request_id),
			"1d. state: working, 1 tab, puppet, the waiting request",
			JSON.stringify(st1),
		);
		await finishTurn(req1, "Klart.");

		// ---- 2. An unknown topic → 400 with candidates.
		const s2 = await post("start", { teach: `${subject}/finns-inte-xyz` });
		check(s2.status === 400 && String(s2.body.error).includes("Candidates:"), "2. an unknown topic → 400 with candidates", `${s2.status} ${String(s2.body.error)}`);

		// ---- 3. push on an idle chat with no tab: the grey line + the reply's text, no request in wait.
		A.close();
		const idle = await stateUntil(chat1, (s) => s.state === "not_loaded");
		check(idle.state === "not_loaded", "3a. the tab left, the idle chat left memory (R4)", idle.state);
		const p3 = await post("push", { chat: chat1, reply: { text: "Hej från push." }, note: "testpush" });
		check(p3.status === 200 && p3.body.chat_id === chat1, "3b. push on a chat with no runtime → 200", `${p3.status} ${String(p3.body.error ?? "")}`);
		const leak = await puppetWait(2000);
		check(!leak, "3c. the pushed turn never shows up in wait", leak?.request_id ?? "");
		if (leak) await finishTurn(leak, "x");
		await stateUntil(chat1, (s) => s.state === "not_loaded");
		const ev3 = events(chat1);
		check(autoPrompts(ev3).includes("Puppet: testpush") && transcriptText(ev3).includes("Hej från push."), "3d. the 'Puppet: testpush' line and the reply's text are in the transcript");

		// ---- 4. A push with a tool call: the next request comes to wait. Busy → 409 (push and model).
		const p4 = await post("push", { chat: chat1, reply: { text: "Kollar.", tool_calls: [{ name: "get_item", args: { item: item.id } }] } });
		check(p4.status === 200, "4a. push with a tool call → 200", `${p4.status} ${String(p4.body.error ?? "")}`);
		const req4 = await puppetWait();
		check(!!req4 && req4.chat_id === chat1 && req4.new.some((n) => n.role === "tool_result" && n.tool === "get_item"), "4b. the request after the tool call comes to wait (with its result)");
		const busyPush = await post("push", { chat: chat1, reply: { text: "x" } });
		check(busyPush.status === 409 && String(busyPush.body.error).startsWith("Chatten är upptagen"), "4c. push while busy → 409", `${busyPush.status} ${String(busyPush.body.error)}`);
		const busyModel = await post("model", { chat: chat1, model: "claude" });
		check(busyModel.status === 409, "4d. model while busy → 409", `${busyModel.status}`);
		await finishTurn(req4, "Klart.");
		await stateUntil(chat1, (s) => s.state !== "working");

		// ---- 5. model claude on the idle chat → push 409 (no Claude request); back to puppet.
		const m5 = await post("model", { chat: chat1, model: "claude" });
		const st5 = await state(chat1);
		check(m5.status === 200 && m5.body.model === "claude" && st5.model === "claude", "5a. model claude on the idle chat → stored", `${m5.status} ${String(m5.body.error ?? "")} state=${st5.model}`);
		const p5 = await post("push", { chat: chat1, reply: { text: "x" } });
		check(p5.status === 409 && String(p5.body.error).startsWith("Chatten använder Claude"), "5b. push on a Claude chat → 409", `${p5.status} ${String(p5.body.error)}`);
		const m5b = await post("model", { chat: chat1, model: "puppet" });
		check(m5b.status === 200 && m5b.body.model === "puppet", "5c. model puppet again → 200");
		const bad5 = await post("push", { chat: chat1, reply: { tool_calls: [{ name: "finns_inte" }] } });
		check(bad5.status === 400 && String(bad5.body.error).includes('unknown tool "finns_inte"'), "5d. a push with an unknown tool → 400 (reply's text)", `${bad5.status} ${String(bad5.body.error)}`);

		// ---- 6. start --agent Teacher --push: the chat's first turn is the push.
		const s6 = await post("start", { agent: "Teacher", push: { text: "Första turen.", prototypes: [{ title: "T", html: "<b>x</b>" }] }, note: "agentpush" });
		const chat6 = String(s6.body.chat_id ?? "");
		if (chat6) chatsMade.push(chat6);
		check(s6.status === 200 && s6.body.agent === "Teacher" && s6.body.title === "agentpush", "6a. start --agent Teacher --push → a saved chat titled by the note", `${s6.status} ${JSON.stringify(s6.body)}`);
		const leak6 = await puppetWait(2000);
		if (leak6) await finishTurn(leak6, "x");
		const st6 = await stateUntil(chat6, (s) => s.state === "not_loaded");
		const ev6 = events(chat6);
		check(
			!leak6 && st6.state === "not_loaded" && autoPrompts(ev6)[0] === "Puppet: agentpush" && serverMsgs(ev6).some((m) => m.type === "prototype") && transcriptText(ev6).includes("Första turen."),
			"6b. its first turn is the push (line, text, prototype), then it leaves memory",
		);

		// ---- 7. model claude on a chat with no runtime → reopening it (asking for puppet) gives Claude (X6); back to puppet.
		const m7 = await post("model", { chat: chat6, model: "claude" });
		const st7 = await stateUntil(chat6, (s) => s.state === "not_loaded");
		check(m7.status === 200 && st7.model === "claude" && st7.state === "not_loaded", "7a. model claude on a chat with no runtime → stored, out of memory again", `${m7.status} ${st7.model} ${st7.state}`);
		const B = await connect("B");
		tabs.push(B);
		B.send({ type: "resume", chat: chat6, agent: "Teacher", model: "puppet" });
		const started7 = await B.waitFor("started", (m) => m.resumed === true);
		check(!started7.model.startsWith("puppet/"), "7b. resume with model puppet → the chat's stored Claude (X6)", started7.model);
		const st7b = await state(chat6);
		check(st7b.viewers === 1 && st7b.state === "idle" && st7b.model === "claude", "7c. state: idle, 1 tab, claude", JSON.stringify(st7b));
		const b7 = B.mark();
		const m7b = await post("model", { chat: chat6, model: "puppet" });
		const set7 = await B.waitFor("model_set", () => true, b7);
		check(m7b.status === 200 && set7.model.startsWith("puppet/"), "7d. model puppet → the open tab gets model_set");
	} finally {
		for (const t of tabs) t.close();
		await sleep(300);
		for (const id of chatsMade) {
			if (!process.env.KEEP) await fetch(`${BASE}/api/chats/${id}`, { method: "DELETE" }).catch(() => undefined);
			else console.log(`kept chat ${id}`);
		}
	}
	console.log(failed ? `\n${failed} check(s) FAILED` : "\nAll checks passed");
	process.exit(failed ? 1 : 0);
}

main().catch((err) => {
	console.error(`✗ ${(err as Error).message ?? err}`);
	process.exit(1);
});
