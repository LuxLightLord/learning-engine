/**
 * The puppet's side (Plans/sandbox-plan.md step 3), run from the Engine root against the running sandbox Engine:
 *
 *   npm run puppet -- wait                  blocks until the next model request of a puppet chat and prints it
 *   npm run puppet -- reply <file.json>     answers it: {request_id, text?, tool_calls?: [{name, args}], prototypes?}
 *   npm run puppet -- reply -               the same JSON from stdin
 *
 * Tool calls run for real in the Engine; their results come with the next wait.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { CliError, sandboxEnv } from "./env.ts";

type NewItem = { role: "user"; text: string } | { role: "tool_result"; tool: string; tool_call_id: string; is_error: boolean; text: string };
type RequestView = { request_id: string; chat_id: string | null; agent: string; new: NewItem[]; full_path: string; tools: string[] };

function base(): string {
	const port = sandboxEnv().PORT?.trim() || "5184";
	return `http://127.0.0.1:${port}/api/puppet`;
}

async function call(path: string, init?: RequestInit): Promise<Response> {
	try {
		return await fetch(`${base()}${path}`, init);
	} catch {
		throw new CliError("The sandbox Engine isn't running (npm run dev:sandbox).");
	}
}

function print(r: RequestView): void {
	const out: string[] = [`=== Request ${r.request_id} · ${r.agent} · chat ${r.chat_id ?? "(not saved yet)"} ===`, ""];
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

async function reply(file: string | undefined): Promise<void> {
	if (!file) throw new CliError("Usage: npm run puppet -- reply <file.json | ->");
	// npm runs this in server/; a relative path is relative to where the command was typed (INIT_CWD).
	const raw = file === "-" ? readFileSync(0, "utf8") : readFileSync(path.resolve(process.env.INIT_CWD ?? process.cwd(), file), "utf8");
	let json: unknown;
	try {
		json = JSON.parse(raw);
	} catch (err) {
		throw new CliError(`Invalid JSON: ${(err as Error).message}`);
	}
	const res = await call("/reply", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(json) });
	const body = (await res.json().catch(() => ({}))) as { error?: string };
	if (!res.ok) throw new CliError(body.error ?? `HTTP ${res.status}`);
	console.log("✓ Reply sent.");
}

const [cmd, arg] = process.argv.slice(2);
try {
	if (cmd === "wait") await wait();
	else if (cmd === "reply") await reply(arg);
	else throw new CliError('Usage: npm run puppet -- wait | npm run puppet -- reply <file.json | ->');
} catch (err) {
	console.error(`✗ ${(err as Error).message}`);
	process.exit(1);
}
