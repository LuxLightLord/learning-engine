/**
 * The puppet's side (Archive/sandbox-plan.md step 3, Archive/sandbox-fixes-plan.md Phase 2), run from the Engine root
 * against the running sandbox Engine:
 *
 *   npm run puppet -- wait                  blocks until the next model request of a puppet chat and prints it
 *   npm run puppet -- reply <file.json | -> answers it: {request_id, text?, tool_calls?: [{name, args}], prototypes?}
 *
 * Remote control of chats (no tab needed; open the printed link):
 *
 *   npm run puppet -- start [--model puppet|claude] (--teach "<subject>/<topic>" | --calibrate "<subject>/<topic>"
 *                     | --drill "<subject>/<item>[,<item>…]" [--level latt|medium|svar|tenta]
 *                     | --agent <Role> --prompt "<text>" | --agent <Role> --push <reply.json | -> [--note "<text>"])
 *   npm run puppet -- push <reply.json | -> [--note "<text>"] [--chat <id>]
 *   npm run puppet -- model claude|puppet [--chat <id>]
 *   npm run puppet -- state [--chat <id>]
 *
 * push / model / state act on the last chat `start` created (E:\Learning\Sandbox\puppet\last-chat.txt), or --chat
 * (an id or a pasted link). Tool calls run for real in the Engine; their results come with the next wait.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { CliError, PUPPET_DIR, sandboxEnv } from "./env.ts";

type NewItem = { role: "user"; text: string } | { role: "tool_result"; tool: string; tool_call_id: string; is_error: boolean; text: string };
type RequestView = { request_id: string; chat_id: string | null; agent: string; new: NewItem[]; full_path: string; tools: string[]; side?: boolean };
type ChatRef = { chat_id: string; title: string; agent: string; model: string };
type ChatState = {
	id: string;
	title: string;
	agent: string;
	model?: string;
	state: "working" | "waiting" | "idle" | "not_loaded";
	viewers: number;
	cards: { id: string; kind: string }[];
	requests: string[];
	listening: boolean;
	others: { id: string; title: string; agent: string; state: "working" | "waiting" }[];
};

const LAST_CHAT = path.join(PUPPET_DIR, "last-chat.txt");
const USAGE = `Usage (in Engine/):
  npm run puppet -- wait
  npm run puppet -- reply <file.json | ->
  npm run puppet -- start [--model puppet|claude] (--teach "<subject>/<topic>" | --calibrate "<subject>/<topic>"
                    | --drill "<subject>/<item>[,<item>…]" [--level latt|medium|svar|tenta]
                    | --agent <Role> --prompt "<text>" | --agent <Role> --push <reply.json | -> [--note "<text>"])
  npm run puppet -- push <reply.json | -> [--note "<text>"] [--chat <id>]
  npm run puppet -- model claude|puppet [--chat <id>]
  npm run puppet -- state [--chat <id>]`;
const STATE_SV: Record<ChatState["state"], string> = { working: "arbetar", waiting: "väntar", idle: "idle", not_loaded: "inte i minnet" };

function base(): string {
	const port = sandboxEnv().PORT?.trim() || "5184";
	return `http://127.0.0.1:${port}/api/puppet`;
}

const link = (id: string) => `http://127.0.0.1:${sandboxEnv().WEB_PORT?.trim() || "5183"}/?chat=${id}`;

async function call(path: string, init?: RequestInit): Promise<Response> {
	try {
		return await fetch(`${base()}${path}`, init);
	} catch {
		throw new CliError("The sandbox Engine isn't running (npm run dev:sandbox).");
	}
}

/** A JSON request; an error answer becomes a CliError with the server's message (and problems). */
async function api<T>(path: string, body?: unknown): Promise<T> {
	const res = await call(path, body === undefined ? undefined : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
	const out = (await res.json().catch(() => ({}))) as T & { error?: string; problems?: string[] };
	if (!res.ok) throw new CliError([out.error ?? `HTTP ${res.status}`, ...(out.problems ?? []).map((p) => `  - ${p}`)].join("\n"));
	return out;
}

function print(r: RequestView): void {
	const chat = r.chat_id ? `chat ${r.chat_id} · ${link(r.chat_id)}` : "chat (not saved yet)";
	const out: string[] = [`=== Request ${r.request_id} · ${r.agent}${r.side ? " · SIDE (step question: answer with answer_step_question)" : ""} · ${chat} ===`, ""];
	if (r.new.length === 0) out.push("(nothing new since the last reply)");
	for (const n of r.new) {
		if (n.role === "user") out.push("--- user ---", n.text, "");
		else out.push(`--- tool result: ${n.tool} [${n.tool_call_id}]${n.is_error ? " (ERROR)" : ""} ---`, n.text, "");
	}
	out.push(`Full request: ${r.full_path}`, `Tools: ${r.tools.join(", ") || "(none)"}`);
	console.log(out.join("\n"));
}

async function wait(): Promise<void> {
	for (;;) {
		const res = await call("/wait");
		if (res.status === 204) continue;
		const body = (await res.json().catch(() => ({}))) as RequestView & { error?: string };
		if (!res.ok) throw new CliError(body.error ?? `HTTP ${res.status}`);
		print(body);
		return;
	}
}

/** A reply file (or stdin with "-"), relative to where the command was typed (npm runs this in server/; INIT_CWD). */
function readJson(file: string | undefined, usage: string): unknown {
	if (!file) throw new CliError(usage);
	const raw = file === "-" ? readFileSync(0, "utf8") : readFileSync(path.resolve(process.env.INIT_CWD ?? process.cwd(), file), "utf8");
	try {
		return JSON.parse(raw);
	} catch (err) {
		throw new CliError(`Invalid JSON: ${(err as Error).message}`);
	}
}

async function reply(file: string | undefined): Promise<void> {
	await api("/reply", readJson(file, "Usage: npm run puppet -- reply <file.json | ->"));
	console.log("✓ Reply sent.");
}

/** Positional arguments and --flag values (every flag takes a value). */
function parseArgs(args: string[], allowed: string[]): { pos: string[]; flags: Record<string, string> } {
	const pos: string[] = [];
	const flags: Record<string, string> = {};
	for (let i = 0; i < args.length; i++) {
		const a = args[i]!;
		if (!a.startsWith("--")) {
			pos.push(a);
			continue;
		}
		const name = a.slice(2);
		if (!allowed.includes(name)) throw new CliError(`Unknown option ${a}.\n\n${USAGE}`);
		const v = args[i + 1];
		if (v === undefined || (v.startsWith("--") && v !== "-")) throw new CliError(`${a} needs a value.`);
		if (name in flags) throw new CliError(`${a} given twice.`);
		flags[name] = v;
		i++;
	}
	return { pos, flags };
}

/** --chat (an id or a link with ?chat=<id>), else the last chat `start` created. */
function chatId(flag: string | undefined): string {
	if (flag !== undefined) {
		const m = /chat=([0-9a-f-]{36})/i.exec(flag);
		return (m ? m[1]! : flag).trim();
	}
	const last = existsSync(LAST_CHAT) ? readFileSync(LAST_CHAT, "utf8").trim() : "";
	if (!last) throw new CliError("Ingen chatt vald: kör `start` först eller ange --chat <id>.");
	return last;
}

const chatLine = (r: ChatRef) => `"${r.title}" · ${r.agent} · ${r.model}\n  ${link(r.chat_id)}`;

async function start(args: string[]): Promise<void> {
	const { pos, flags } = parseArgs(args, ["model", "teach", "calibrate", "drill", "level", "agent", "prompt", "push", "note"]);
	if (pos.length) throw new CliError(`Unexpected argument "${pos[0]}".\n\n${USAGE}`);
	const body: Record<string, unknown> = { ...flags };
	if (flags.push !== undefined) body.push = readJson(flags.push, USAGE);
	const r = await api<ChatRef>("/start", body);
	mkdirSync(PUPPET_DIR, { recursive: true });
	writeFileSync(LAST_CHAT, `${r.chat_id}\n`);
	console.log(`✓ Started ${chatLine(r)}`);
}

async function push(args: string[]): Promise<void> {
	const { pos, flags } = parseArgs(args, ["note", "chat"]);
	if (pos.length !== 1) throw new CliError('Usage: npm run puppet -- push <reply.json | -> [--note "<text>"] [--chat <id>]');
	const r = await api<ChatRef>("/push", { chat: chatId(flags.chat), reply: readJson(pos[0], USAGE), note: flags.note });
	console.log(`✓ Pushed to ${chatLine(r)}`);
}

async function model(args: string[]): Promise<void> {
	const { pos, flags } = parseArgs(args, ["chat"]);
	if (pos.length !== 1 || (pos[0] !== "claude" && pos[0] !== "puppet")) throw new CliError("Usage: npm run puppet -- model claude|puppet [--chat <id>]");
	const r = await api<ChatRef>("/model", { chat: chatId(flags.chat), model: pos[0] });
	console.log(`✓ Model ${r.model}: ${chatLine(r)}`);
}

async function state(args: string[]): Promise<void> {
	const { pos, flags } = parseArgs(args, ["chat"]);
	if (pos.length) throw new CliError("Usage: npm run puppet -- state [--chat <id>]");
	const s = await api<ChatState>(`/state?chat=${encodeURIComponent(chatId(flags.chat))}`);
	const out = [
		`"${s.title}" · ${s.agent} · ${s.model ?? "(no stored model)"}`,
		`  ${link(s.id)}`,
		`  State: ${STATE_SV[s.state]} · tabs: ${s.viewers}`,
		`  Open cards: ${s.cards.length ? s.cards.map((c) => `${c.kind} ${c.id}`).join(", ") : "none"}`,
		`  Waiting puppet requests: ${s.requests.length ? s.requests.join(", ") : "none"} · puppet wait listening: ${s.listening ? "yes" : "no"}`,
	];
	if (s.others.length) {
		out.push("", "Other busy chats:");
		for (const o of s.others) out.push(`  "${o.title}" · ${o.agent} · ${STATE_SV[o.state]} · ${link(o.id)}`);
	}
	console.log(out.join("\n"));
}

const [cmd, ...rest] = process.argv.slice(2);
try {
	if (cmd === "wait") await wait();
	else if (cmd === "reply") await reply(rest[0]);
	else if (cmd === "start") await start(rest);
	else if (cmd === "push") await push(rest);
	else if (cmd === "model") await model(rest);
	else if (cmd === "state") await state(rest);
	else throw new CliError(USAGE);
} catch (err) {
	console.error(`✗ ${(err as Error).message}`);
	process.exit(1);
}
