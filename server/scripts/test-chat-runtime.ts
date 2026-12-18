/**
 * Check of the chat runtime (Archive/chat-runtime-plan.md, phases 1–2) against the running sandbox Engine: two (or more)
 * WebSocket clients act like tabs, and this script answers the puppet itself through the puppet HTTP endpoints.
 * Checks 8–9 restart the sandbox Engine (they touch a src file; dev.mjs restarts the server, like any code edit).
 *
 *   npm run dev:sandbox                                   (in Engine/, first)
 *   cd server && npx tsx scripts/test-chat-runtime.ts     (KEEP=1 keeps the test chat in Chattar)
 *
 * Don't run `npm run puppet -- wait` at the same time: it would take the requests. It writes to the sandbox DB (a drill
 * run with two MCQ attempts); `npm run sandbox:reset` clears that. The test chat is deleted at the end.
 */
import { existsSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import type { ClientMessage, ServerMessage } from "../src/protocol.ts";
import { sandboxEnv } from "../src/sandbox/env.ts";

const PORT = sandboxEnv().PORT?.trim() || "5184";
const BASE = `http://127.0.0.1:${PORT}`;
const TIMEOUT_MS = 20_000;
const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CHATS_DIR = path.join(SERVER_DIR, "..", ".sessions-sandbox", "chats");

/** Restart the sandbox Engine (dev.mjs restarts on a src change) and wait until it is ready again. */
async function restartEngine(): Promise<void> {
	const before = ((await fetch(`${BASE}/api/health`).then((r) => r.json())) as { pid: number }).pid;
	const f = path.join(SERVER_DIR, "src", "chats", "registry.ts");
	const now = new Date();
	utimesSync(f, now, now);
	const end = Date.now() + 60_000;
	while (Date.now() < end) {
		await sleep(500);
		const h = (await fetch(`${BASE}/api/health`).then((r) => r.json()).catch(() => undefined)) as { pid?: number; ready?: boolean } | undefined;
		if (h?.ready && h.pid !== before) return;
	}
	throw new Error("The sandbox Engine did not come back after the restart.");
}

/** The chat's state in the latest chats_status from index `from` (undefined: not listed or no status yet). */
const statusOf = (msgs: ServerMessage[], from: number, id: string) => {
	const last = msgs.slice(from).filter((m): m is Extract<ServerMessage, { type: "chats_status" }> => m.type === "chats_status").at(-1);
	return last?.chats.find((c) => c.id === id)?.state;
};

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

	/** Index to search from (messages after now). */
	mark(): number {
		return this.msgs.length;
	}

	/** The first message from index `from` matching pred (waits up to TIMEOUT_MS). */
	async waitFor<T extends ServerMessage["type"]>(
		type: T,
		pred: (m: Extract<ServerMessage, { type: T }>) => boolean = () => true,
		from = 0,
		timeout = TIMEOUT_MS,
	): Promise<Extract<ServerMessage, { type: T }>> {
		const end = Date.now() + timeout;
		for (;;) {
			const hit = this.msgs.slice(from).find((m): m is Extract<ServerMessage, { type: T }> => m.type === type && pred(m as Extract<ServerMessage, { type: T }>));
			if (hit) return hit;
			const left = end - Date.now();
			if (left <= 0) throw new Error(`${this.name}: no ${type} within ${timeout} ms`);
			await new Promise<void>((resolve) => {
				const t = setTimeout(resolve, left);
				this.waiters.push(() => {
					clearTimeout(t);
					resolve();
				});
			});
		}
	}

	/** Like waitFor, but undefined instead of throwing. */
	async maybe<T extends ServerMessage["type"]>(type: T, pred: (m: Extract<ServerMessage, { type: T }>) => boolean = () => true, from = 0, timeout = 1500) {
		return this.waitFor(type, pred, from, timeout).catch(() => undefined);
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

// ---------- puppet ----------

type PuppetRequest = {
	request_id: string;
	chat_id: string | null;
	agent: string;
	new: ({ role: "user"; text: string } | { role: "tool_result"; tool: string; tool_call_id: string; is_error: boolean; text: string })[];
};

/** The next puppet request (long poll; undefined after `ms`). */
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

async function puppetReply(body: { request_id: string; text?: string; tool_calls?: { name: string; args: Record<string, unknown> }[] }): Promise<void> {
	const r = await fetch(`${BASE}/api/puppet/reply`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
	if (!r.ok) throw new Error(`puppet reply: ${((await r.json().catch(() => ({}))) as { error?: string }).error ?? r.status}`);
}

/** Answer every further request of the turn with text (the guard may ask once more), until none comes for `quiet` ms. */
async function finishTurn(first: PuppetRequest | undefined, text: string, quiet = 2500): Promise<void> {
	let req = first;
	while (req) {
		await puppetReply({ request_id: req.request_id, text });
		req = await puppetWait(quiet);
	}
}

const mcqArgs = (runId: string, item: string, q: string) => ({
	run_id: runId,
	item,
	difficulty: "Lätt",
	level: 1,
	question: q,
	options: ["Alfa", "Beta", "Gamma"],
	correct_index: 0,
	explanation: "Testkort.",
	points: 1,
});

async function main(): Promise<void> {
	const health = (await fetch(`${BASE}/api/health`).then((r) => r.json()).catch(() => undefined)) as { sandbox?: boolean } | undefined;
	if (!health?.sandbox) throw new Error(`No sandbox Engine on ${BASE} (npm run dev:sandbox).`);
	// Nothing queued from before.
	const stale = await puppetWait(500);
	if (stale) throw new Error(`A puppet request is already waiting (${stale.request_id}, chat ${stale.chat_id}). Answer or stop it first.`);

	const subject = ((await fetch(`${BASE}/api/subjects`).then((r) => r.json())) as { subjects: { code: string }[] }).subjects[0]?.code;
	if (!subject) throw new Error("No subject in the sandbox DB.");
	const graph = (await fetch(`${BASE}/api/course-graph?subject=${encodeURIComponent(subject)}`).then((r) => r.json())) as { nodes: { items: { id: string; name: string }[] }[] };
	const item = graph.nodes.flatMap((n) => n.items)[0];
	if (!item) throw new Error(`No items in ${subject}.`);
	console.log(`Sandbox ${BASE} · ${subject} · item ${item.name}\n`);

	const tabs: Tab[] = [];
	let chatId: string | undefined;
	try {
		// ---- 1. B joins A's chat mid-turn: history + running, then the same live stream.
		const A = await connect("A");
		tabs.push(A);
		A.send({ type: "start", agent: "Driller", seed: { kind: "drill", subject, items: [item.id], difficulty: "easy" }, model: "puppet" });
		chatId = (await A.waitFor("chat_saved")).chat_id;
		const req1 = await puppetWait();
		if (!req1) throw new Error("No puppet request for the drill's first prompt.");

		const B = await connect("B");
		tabs.push(B);
		B.send({ type: "resume", chat: chatId, agent: "Driller", model: "puppet" });
		const bHist = await B.waitFor("history");
		check(bHist.running === true, "1a. B joins mid-turn: history.running is true", `running=${String(bHist.running)}`);
		check(
			bHist.events.some((e) => e.kind === "server" && e.msg.type === "started" && !!e.msg.auto_prompt),
			"1b. B's history has A's first prompt",
		);
		const aFrom = A.mark();
		const bFrom = B.mark();
		await puppetReply({ request_id: req1.request_id, tool_calls: [{ name: "start_drill", args: { subject, items: [item.id], difficulty: "Lätt" } }] });
		const [aTool, bTool] = await Promise.all([
			A.waitFor("tool_end", (m) => m.name === "start_drill", aFrom),
			B.waitFor("tool_end", (m) => m.name === "start_drill", bFrom),
		]);
		check(aTool.id === bTool.id && !aTool.isError, "1c. A and B get the same live stream (start_drill's tool_end)", aTool.isError ? aTool.result : "");
		const runId = (aTool.details as { run_id?: string } | undefined)?.run_id;
		if (!runId) throw new Error("start_drill gave no run id.");

		// ---- 2. A answers a card → B gets the chat_event; B answering the same card → refused.
		const req2 = await puppetWait();
		if (!req2) throw new Error("No puppet request after start_drill.");
		await puppetReply({ request_id: req2.request_id, tool_calls: [{ name: "ask_mcq", args: mcqArgs(runId, item.id, "Testkort 1?") }] });
		const card1 = await A.waitFor("mcq", () => true, aFrom);
		await B.waitFor("mcq", (m) => m.id === card1.id, bFrom);
		const a2 = A.mark();
		const b2 = B.mark();
		A.send({ type: "mcq_answer", id: card1.id, answer_index: 0, confidence: null, thoughts: null });
		const echo = await B.waitFor("chat_event", (m) => m.event.kind === "mcq_answer" && m.event.id === card1.id, b2);
		check(echo.event.kind === "mcq_answer" && echo.event.answer.answer_index === 0, "2a. A answers the card → B gets the chat_event with A's answer");
		B.send({ type: "mcq_answer", id: card1.id, answer_index: 2, confidence: null, thoughts: null });
		const refused = await B.maybe("refused", () => true, b2, 5000);
		check(refused?.text === "Kortet besvarades redan i en annan flik.", "2b. B answers the same card → refused (toast only in B)", refused?.text ?? "no refused");
		check(!(await A.maybe("refused", () => true, a2, 300)), "2c. A gets no refused");
		const bErr = B.msgs.slice(b2).find((m) => m.type === "error");
		check(!bErr, "2d. the refusal is not an error message", bErr && bErr.type === "error" ? bErr.message : "");
		await finishTurn(await puppetWait(), "Bra.");
		await A.waitFor("done", () => true, a2);
		await B.waitFor("done", () => true, b2);

		// ---- 3. A starts a new chat while the old one waits on a card → the old runtime stays (the card is still live).
		const a3 = A.mark();
		A.send({ type: "drill_next", difficulty: "easy" });
		const req3 = await puppetWait();
		if (!req3) throw new Error("No puppet request for Nästa uppgift.");
		await puppetReply({ request_id: req3.request_id, tool_calls: [{ name: "ask_mcq", args: mcqArgs(runId, item.id, "Testkort 2?") }] });
		const card2 = await A.waitFor("mcq", () => true, a3);
		const b3 = B.mark();
		B.send({ type: "start", agent: "Extractor", model: "puppet" });
		await B.waitFor("started", () => true, b3);
		const a3b = A.mark();
		A.send({ type: "start", agent: "Extractor", model: "puppet" });
		const toast = await A.maybe("toast", (m) => m.text.endsWith("fortsätter i bakgrunden"), a3b, 5000);
		check(!!toast, "3a. A leaves a chat that waits on a card → toast '<titel>' fortsätter i bakgrunden", toast?.text ?? "no toast");
		await A.waitFor("started", () => true, a3b);
		await sleep(300);
		const a3c = A.mark();
		// model claude: only used if the runtime were created again; the open one keeps the puppet.
		A.send({ type: "resume", chat: chatId, agent: "Driller", model: "claude" });
		const aStarted = await A.waitFor("started", () => true, a3c);
		const aHist = await A.waitFor("history", () => true, a3c);
		check(
			aStarted.model.startsWith("puppet/") && aHist.running === true && !!aHist.restored?.includes(card2.id),
			"3b. reopening it: the same runtime (puppet model kept), running, the card still open",
			`model=${aStarted.model} running=${String(aHist.running)} open=${JSON.stringify(aHist.restored)}`,
		);
		A.send({ type: "mcq_answer", id: card2.id, answer_index: 1, confidence: null, thoughts: null });
		const req4 = await puppetWait();
		check(
			!!req4?.new.some((n) => n.role === "tool_result" && n.tool_call_id === card2.id && !n.is_error),
			"3c. answering it continues the live turn (the model gets the card's result)",
		);

		// ---- 4. A turn keeps running with no viewer; its done lands in the transcript.
		A.close();
		await sleep(300);
		await finishTurn(req4, "Klart utan flik.");
		await sleep(300);
		const C = await connect("C");
		tabs.push(C);
		C.send({ type: "resume", chat: chatId, agent: "Driller", model: "puppet" });
		const cHist = await C.waitFor("history");
		const lastText = cHist.events.map((e, i) => ({ e, i })).filter(({ e }) => e.kind === "server" && e.msg.type === "text_delta" && e.msg.delta.includes("Klart utan flik.")).at(-1)?.i ?? -1;
		const lastDone = cHist.events.map((e, i) => ({ e, i })).filter(({ e }) => e.kind === "server" && e.msg.type === "done").at(-1)?.i ?? -1;
		check(lastText >= 0 && lastDone > lastText && !cHist.running && !cHist.interrupted, "4. the turn ran with no tab open: its reply and done are in the transcript", `text@${lastText} done@${lastDone} running=${String(cHist.running)}`);

		// ---- 5. An idle chat with no viewer is removed (GET /api/puppet/state: not in memory); reopening it keeps the chat's
		// stored model, not the resume's (Archive/sandbox-fixes-plan.md X6).
		const c5 = C.mark();
		C.send({ type: "start", agent: "Extractor", model: "puppet" });
		await C.waitFor("started", () => true, c5);
		await sleep(300);
		const st5 = ((await fetch(`${BASE}/api/puppet/state?chat=${chatId}`).then((r) => r.json())) as { state?: string }).state;
		const c5b = C.mark();
		C.send({ type: "resume", chat: chatId, agent: "Driller", model: "claude" });
		const cStarted = await C.waitFor("started", () => true, c5b);
		check(
			st5 === "not_loaded" && cStarted.model.startsWith("puppet/"),
			"5. an idle chat with no tab is removed from memory; reopened with its stored model (X6)",
			`state=${st5} model=${cStarted.model}`,
		);

		// ---- 6. Stop from one viewer ends the turn for both.
		const c6 = C.mark();
		C.send({ type: "start", agent: "Extractor", model: "puppet" });
		await C.waitFor("started", () => true, c6);
		await sleep(300);
		const D = await connect("D");
		const E = await connect("E");
		tabs.push(D, E);
		D.send({ type: "resume", chat: chatId, agent: "Driller", model: "puppet" });
		await D.waitFor("history");
		E.send({ type: "resume", chat: chatId, agent: "Driller", model: "puppet" });
		await E.waitFor("history");
		const d6 = D.mark();
		const e6 = E.mark();
		D.send({ type: "drill_next", difficulty: "easy" });
		const req6 = await puppetWait();
		check(!!req6, "6a. D starts a turn (the puppet gets the request)");
		E.send({ type: "abort" });
		const [dDone, eDone] = await Promise.all([D.maybe("done", () => true, d6, 5000), E.maybe("done", () => true, e6, 5000)]);
		check(dDone?.aborted === true && eDone?.aborted === true, "6b. E presses Stop → the turn ends (aborted) in D and E", `D=${JSON.stringify(dDone)} E=${JSON.stringify(eDone)}`);

		// ======== Phase 2: status, Stop from Chattar, saved cards after a restart ========
		// ---- 7. chats_status: working → waiting → Stop (REST) → gone. C watches from another chat.
		const c7 = C.mark();
		D.send({ type: "drill_next", difficulty: "easy" });
		const req7 = await puppetWait();
		if (!req7) throw new Error("No puppet request for check 7.");
		await C.maybe("chats_status", (m) => m.chats.some((c) => c.id === chatId && c.state === "working"), c7, 3000);
		check(statusOf(C.msgs, c7, chatId) === "working", "7a. another tab's chats_status: the chat is 'working' while the puppet thinks", String(statusOf(C.msgs, c7, chatId)));
		const c7b = C.mark();
		const d7 = D.mark();
		await puppetReply({ request_id: req7.request_id, tool_calls: [{ name: "ask_mcq", args: mcqArgs(runId, item.id, "Testkort 3?") }] });
		const card3 = await D.waitFor("mcq", () => true, d7);
		await C.maybe("chats_status", (m) => m.chats.some((c) => c.id === chatId && c.state === "waiting"), c7b, 3000);
		check(statusOf(C.msgs, c7b, chatId) === "waiting", "7b. … 'waiting' while the card is open", String(statusOf(C.msgs, c7b, chatId)));
		const c7c = C.mark();
		const stopRes = await fetch(`${BASE}/api/chats/${chatId}/stop`, { method: "POST" });
		const d7Done = await D.maybe("done", () => true, d7, 5000);
		const d7End = D.msgs.slice(d7).find((m) => m.type === "tool_end" && m.id === card3.id);
		check(stopRes.status === 204 && d7Done?.aborted === true && !!d7End, "7c. POST /api/chats/:id/stop ends the turn (done aborted, the card's tool_end)", `HTTP ${stopRes.status}`);
		await C.maybe("chats_status", (m) => !m.chats.some((c) => c.id === chatId), c7c, 3000);
		check(statusOf(C.msgs, c7c, chatId) === undefined && C.msgs.slice(c7c).some((m) => m.type === "chats_status"), "7d. … and the chat leaves chats_status");
		const s404 = await fetch(`${BASE}/api/chats/00000000-0000-4000-8000-000000000000/stop`, { method: "POST" });
		const sIdle = await fetch(`${BASE}/api/chats/${chatId}/stop`, { method: "POST" });
		check(s404.status === 404 && sIdle.status === 204, "7e. Stop: 404 for an unknown chat, a no-op (204) when idle", `${s404.status} / ${sIdle.status}`);

		// ---- 8. A card open at an Engine restart: 'waiting' from disk, restored when opened, Stop from Chattar.
		const d8 = D.mark();
		D.send({ type: "drill_next", difficulty: "easy" });
		const req8 = await puppetWait();
		if (!req8) throw new Error("No puppet request for check 8.");
		await puppetReply({ request_id: req8.request_id, tool_calls: [{ name: "ask_mcq", args: mcqArgs(runId, item.id, "Testkort 4?") }] });
		const card4 = await D.waitFor("mcq", () => true, d8);
		for (const t of tabs) t.close();
		tabs.length = 0;
		await restartEngine();
		const G = await connect("G");
		tabs.push(G);
		await G.waitFor("chats_status");
		check(statusOf(G.msgs, 0, chatId) === "waiting", "8a. after a restart, a chat with a saved card counts as 'waiting' (from disk)", String(statusOf(G.msgs, 0, chatId)));
		const g8 = G.mark();
		G.send({ type: "resume", chat: chatId, agent: "Driller", model: "puppet" });
		const gHist = await G.waitFor("history", () => true, g8);
		check(!!gHist.restored?.includes(card4.id), "8b. opening it restores the card (card-restore as before)", JSON.stringify(gHist.restored));
		const g8b = G.mark();
		G.send({ type: "start", agent: "Extractor", model: "puppet" });
		await G.waitFor("started", () => true, g8b);
		const stop8 = await fetch(`${BASE}/api/chats/${chatId}/stop`, { method: "POST" });
		await G.maybe("chats_status", (m) => !m.chats.some((c) => c.id === chatId), g8b, 3000);
		check(stop8.status === 204 && statusOf(G.msgs, g8b, chatId) === undefined, "8c. Stop from Chattar on the restored card in the background → no longer counted");
		const g8c = G.mark();
		G.send({ type: "resume", chat: chatId, agent: "Driller", model: "puppet" });
		const gHist2 = await G.waitFor("history", () => true, g8c);
		const end4 = gHist2.events.some((e) => e.kind === "server" && e.msg.type === "tool_end" && e.msg.id === card4.id && e.msg.isError);
		const lastEv = gHist2.events.at(-1);
		check(end4 && lastEv?.kind === "server" && lastEv.msg.type === "done" && lastEv.msg.aborted, "8d. … and the card shows as Avbruten (error tool_end + done aborted in the transcript)");

		// Stop from Chattar on a chat that only has a saved card on disk (no runtime).
		const g8d = G.mark();
		G.send({ type: "drill_next", difficulty: "easy" });
		const req8b = await puppetWait();
		if (!req8b) throw new Error("No puppet request for check 8e.");
		await puppetReply({ request_id: req8b.request_id, tool_calls: [{ name: "ask_mcq", args: mcqArgs(runId, item.id, "Testkort 5?") }] });
		const card5 = await G.waitFor("mcq", () => true, g8d);
		for (const t of tabs) t.close();
		tabs.length = 0;
		await restartEngine();
		const stop8e = await fetch(`${BASE}/api/chats/${chatId}/stop`, { method: "POST" });
		const H = await connect("H");
		tabs.push(H);
		await H.waitFor("chats_status");
		const h8 = H.mark();
		H.send({ type: "resume", chat: chatId, agent: "Driller", model: "puppet" });
		const hHist = await H.waitFor("history", () => true, h8);
		const end5 = hHist.events.some((e) => e.kind === "server" && e.msg.type === "tool_end" && e.msg.id === card5.id && e.msg.isError);
		check(
			stop8e.status === 204 && statusOf(H.msgs, 0, chatId) === undefined && end5 && !hHist.restored?.length,
			"8e. Stop from Chattar on a chat with only a saved card (after a restart): not counted, the card is Avbruten",
			`HTTP ${stop8e.status} counted=${String(statusOf(H.msgs, 0, chatId))} aborted=${end5}`,
		);

		// ---- 9. Saved cards that can't be restored (the session has no open call) are removed when the chat is opened.
		const h9 = H.mark();
		H.send({ type: "start", agent: "Extractor", model: "puppet" });
		await H.waitFor("started", () => true, h9);
		await sleep(300);
		const cardsFile = path.join(CHATS_DIR, `${chatId}.cards.json`);
		writeFileSync(
			cardsFile,
			JSON.stringify({ "tool:stale": { id: "tool:stale", tool: "ask_mcq", kind: "mcq", session_file: "x", state: { run_id: runId }, asked_at: new Date().toISOString() } }),
		);
		const I = await connect("I");
		tabs.push(I);
		await I.waitFor("chats_status");
		const staleCounted = statusOf(I.msgs, 0, chatId) === "waiting";
		const i9 = I.mark();
		I.send({ type: "resume", chat: chatId, agent: "Driller", model: "puppet" });
		await I.waitFor("history", () => true, i9);
		await I.maybe("chats_status", (m) => !m.chats.some((c) => c.id === chatId), i9, 3000);
		check(
			staleCounted && !existsSync(cardsFile) && I.msgs.slice(i9).some((m) => m.type === "chats_status") && statusOf(I.msgs, i9, chatId) === undefined,
			"9. a stale saved card counts as 'waiting' until the chat is opened; then it is removed",
			`counted=${staleCounted} file=${existsSync(cardsFile)}`,
		);
	} finally {
		for (const t of tabs) t.close();
		await sleep(300);
		if (chatId && !process.env.KEEP) await fetch(`${BASE}/api/chats/${chatId}`, { method: "DELETE" }).catch(() => undefined);
		else if (chatId) console.log(`\nkept chat ${chatId}`);
	}
	console.log(failed ? `\n${failed} check(s) FAILED` : "\nAll checks passed");
	process.exit(failed ? 1 : 0);
}

main().catch((err) => {
	console.error(`✗ ${(err as Error).message ?? err}`);
	process.exit(1);
});
