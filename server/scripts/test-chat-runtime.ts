/**
 * Check of the chat runtime (Plans/chat-runtime-plan.md, phase 1) against the running sandbox Engine: two (or more)
 * WebSocket clients act like tabs, and this script answers the puppet itself through the puppet HTTP endpoints.
 *
 *   npm run dev:sandbox                                   (in Engine/, first)
 *   cd server && npx tsx scripts/test-chat-runtime.ts     (KEEP=1 keeps the test chat in Chattar)
 *
 * Don't run `npm run puppet -- wait` at the same time: it would take the requests. It writes to the sandbox DB (a drill
 * run with two MCQ attempts); `npm run sandbox:reset` clears that. The test chat is deleted at the end.
 */
import WebSocket from "ws";
import type { ClientMessage, ServerMessage } from "../src/protocol.ts";
import { sandboxEnv } from "../src/sandbox/env.ts";

const PORT = sandboxEnv().PORT?.trim() || "5184";
const BASE = `http://127.0.0.1:${PORT}`;
const TIMEOUT_MS = 20_000;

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

		// ---- 5. An idle chat with no viewer is removed (reopening creates it again, with the resume's model).
		const c5 = C.mark();
		C.send({ type: "start", agent: "Extractor", model: "puppet" });
		await C.waitFor("started", () => true, c5);
		await sleep(300);
		const c5b = C.mark();
		C.send({ type: "resume", chat: chatId, agent: "Driller", model: "claude" });
		const cStarted = await C.waitFor("started", () => true, c5b);
		check(!cStarted.model.startsWith("puppet/"), "5. an idle chat with no tab is removed from memory (reopened fresh with the new model)", `model=${cStarted.model}`);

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
