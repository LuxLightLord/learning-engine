/**
 * Regression check for card restore (Archive/card-restore.md, step 0): a pi session file that ends with an open
 * card tool call can be reopened and continued with `session.agent.prompt(toolResult)`. Run again after a pi update.
 *
 *   cd server && npx tsx scripts/test-card-continue.ts
 *
 * Makes one real model request (Quizzer's model) on a temporary copy of a saved session.
 */
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { createSessionForAgent } from "../src/agentSession.ts";
import { config } from "../src/config.ts";
import type { ToolUi } from "../src/tools/registry.ts";
import { loadAgent } from "../src/vault/agents.ts";

const SOURCE = "2026-11-12T08-00-39-495Z_01a1cec5-ea47-7095-9b51-071aeac95d6b.jsonl";
const AGENT = "Quizzer";

let failed = 0;
function check(ok: boolean, what: string): void {
	console.log(`${ok ? "PASS" : "FAIL"}  ${what}`);
	if (!ok) failed++;
}

// biome-ignore lint: loose message shapes
type Msg = any;

/** Open tool calls of the last message (assistant, stopReason toolUse, no result after it). */
function openCalls(messages: Msg[]): { id: string; name: string }[] {
	const last = messages.at(-1);
	if (!last || last.role !== "assistant" || last.stopReason !== "toolUse") return [];
	return last.content.filter((c: Msg) => c.type === "toolCall").map((c: Msg) => ({ id: c.id, name: c.name }));
}

/** A UI that refuses every card, so a new card call in the continued turn can't hang the script. */
const noCards: ToolUi = {
	askMcq: () => Promise.reject(new Error("test script: no cards")),
	showResult: () => undefined,
	askExercise: () => Promise.reject(new Error("test script: no cards")),
	showExerciseResult: () => undefined,
	askWritten: () => Promise.reject(new Error("test script: no cards")),
};

async function main(): Promise<void> {
	const dir = mkdtempSync(path.join(tmpdir(), "card-continue-"));
	const file = path.join(dir, SOURCE);
	copyFileSync(path.join(config.sessionsDir, SOURCE), file);
	const linesBefore = readFileSync(file, "utf8").trim().split("\n").length;
	console.log(`Copy: ${file}`);

	const def = loadAgent(AGENT);
	let session: AgentSession | undefined = await createSessionForAgent(def, { sessionFile: file, toolContext: { ui: noCards } });
	try {
		check(session.sessionManager.getSessionFile() === file, "the session uses the copied file");
		// 3. The transcript ends with the open call.
		const open = openCalls(session.messages as Msg[]);
		check(open.length === 1 && open[0]!.name === "ask_mcq", `session.messages ends with an open ask_mcq call (${JSON.stringify(open)})`);
		if (open.length !== 1) throw new Error("no open call to continue");
		const call = open[0]!;

		// 4.–5. Continue with a tool result.
		let deltas = 0;
		let assistantEnds = 0;
		let settled = false;
		const unsub = session.subscribe((e) => {
			if (e.type === "message_update" && e.assistantMessageEvent.type === "text_delta") deltas++;
			if (e.type === "message_end" && e.message.role === "assistant") {
				assistantEnds++;
				if (assistantEnds >= 3) void session?.abort();
			}
			if (e.type === "agent_settled") settled = true;
		});
		const result = {
			role: "toolResult" as const,
			toolCallId: call.id,
			toolName: call.name,
			content: [
				{
					type: "text" as const,
					text: 'TEST (step 0 of card restore): the user answered "vet inte". Reply with one short Swedish sentence and do not call any tools.',
				},
			],
			details: undefined,
			isError: false,
			timestamp: Date.now(),
		};
		await session.agent.prompt(result);
		unsub();
		check(deltas > 0, `a reply streamed via session.subscribe (${deltas} text deltas, ${assistantEnds} assistant messages)`);
		check(!settled, "agent_settled was not emitted (as the plan assumes)");
		check(!session.isStreaming, "session.isStreaming is false afterwards");
		const lastMsg = (session.messages as Msg[]).at(-1);
		console.log(`      last stopReason: ${lastMsg?.stopReason}; reply: ${JSON.stringify(lastMsg?.content?.filter((c: Msg) => c.type === "text").map((c: Msg) => c.text).join(" ").slice(0, 200))}`);

		const entries = readFileSync(file, "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l));
		const added = entries.slice(linesBefore);
		const prevLast = entries[linesBefore - 1];
		check(added.length >= 2, `the file got new entries (${added.length})`);
		for (const a of added) console.log(`      new entry: ${a.type} ${a.message?.role ?? ""} id=${a.id} parent=${a.parentId}`);
		// pi may put a `system` message (tool loadout / prompt update, declareToolChanges in agent-loop.js) before the
		// tool result when the tool definitions changed since the call; pi-ai moves it after the tool results on the wire.
		check(
			added.every((a, i) => a.type === "message" && a.parentId === (i === 0 ? prevLast.id : added[i - 1].id)),
			"the new entries form an unbroken parent chain from the open call's message",
		);
		const nonSystem = added.filter((a) => a.message?.role !== "system");
		const [tr, reply] = nonSystem;
		check(
			tr?.message.role === "toolResult" && tr.message.toolCallId === call.id && added.indexOf(tr) === added.findIndex((a) => a.message?.role !== "system"),
			"the tool result is the first new non-system entry (only pi's system updates before it)",
		);
		check(reply?.message.role === "assistant" && reply.parentId === tr?.id, "the next entry is the new assistant message, parent = the tool result");
		session.dispose();
		session = undefined;

		// 6. Reopen: no open call left.
		const again = await createSessionForAgent(def, { sessionFile: file, toolContext: { ui: noCards } });
		const msgs = again.messages as Msg[];
		const results = new Set(msgs.filter((m) => m.role === "toolResult").map((m) => m.toolCallId));
		const calls = msgs.filter((m) => m.role === "assistant").flatMap((m) => m.content.filter((c: Msg) => c.type === "toolCall").map((c: Msg) => c.id));
		const unanswered = calls.filter((id: string) => !results.has(id));
		check(unanswered.length === 0, `reopened session has no open call (${unanswered.length} unanswered)`);
		again.dispose();
	} finally {
		session?.dispose();
		if (process.env.KEEP) console.log(`kept ${dir}`); else rmSync(dir, { recursive: true, force: true });
	}
	console.log(failed ? `\n${failed} check(s) FAILED` : "\nAll checks passed");
	process.exit(failed ? 1 : 0);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
