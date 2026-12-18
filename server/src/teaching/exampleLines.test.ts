/**
 * Tests of the worked examples' hidden lines, the bundled-lines queue and the pause / feedback rules
 * (Archive/worked-examples-plan.md, Phase 2): `npx tsx src/teaching/exampleLines.test.ts` (from server/).
 */
import assert from "node:assert/strict";
import type { ChatEvent, ExampleContent, ExampleStepState } from "../protocol.ts";
import { bundle, choiceLine, completeMessages, explainPrompt, feedbackError, pauseRefusal, questionPrompt, queueFromEvents, resolved, skipLine, traceLine } from "./exampleLines.ts";
import { onlyTool } from "../tools/util.ts";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

let passed = 0;
let failed = 0;
const tests: [string, () => void | Promise<void>][] = [];
const test = (name: string, fn: () => void | Promise<void>) => tests.push([name, fn]);

const content: ExampleContent = {
	title: "T",
	task: "U",
	kind: "method",
	steps: [
		{ label: "A", lines: ["x"], why: "w" },
		{ label: "Bilda kvoten", lines: ["x"], why: "w", pause: { kind: "explain", prompt: "Varför?" } },
		{
			label: "C",
			lines: ["x"],
			why: "w",
			pause: { kind: "choice", prompt: "?", options: [{ text: "a", correct: true, explanation: "e" }, { text: "b", correct: false, explanation: "e" }, { text: "c", correct: false, explanation: "e" }] },
		},
	],
};
const fresh = (): ExampleStepState[] => content.steps.map(() => ({ questions: [] }));

test("line formats", () => {
	assert.equal(choiceLine("E1", 4, 1, 0), "[Exempel E1] Snabbval steg 4: valde B (fel; rätt: A).");
	assert.equal(choiceLine("E1", 4, 0, 0), "[Exempel E1] Snabbval steg 4: valde A (rätt).");
	assert.equal(skipLine("E1", 3), "[Exempel E1] Hoppade över pausen i steg 3.");
	assert.equal(explainPrompt("E1", 2, "Bilda kvoten", "den delar"), '[Exempel E1] Förklaring av steg 2 (Bilda kvoten): "den delar"');
});

test("bundle prepends the lines in order before the prompt; no lines = the prompt", () => {
	assert.equal(bundle(["a", "b"], "Fortsätt"), "a\nb\n\nFortsätt");
	assert.equal(bundle([], "Fortsätt"), "Fortsätt");
});

test("the queue after a restart: lines after the last sent marker, in order", () => {
	const ev = (x: ChatEvent) => x;
	const events: ChatEvent[] = [
		ev({ kind: "example_line", text: "1" }),
		ev({ kind: "user", text: "hej", images: [], files: [] }),
		ev({ kind: "example_lines_sent" }),
		ev({ kind: "example_line", text: "2" }),
		ev({ kind: "example_line", text: "3" }),
	];
	assert.deepEqual(queueFromEvents(events), ["2", "3"]);
	assert.deepEqual(queueFromEvents([...events, ev({ kind: "example_lines_sent" })]), []);
});

test("pause rules: no pause, wrong kind, answered, pending", () => {
	const s = fresh();
	assert.equal(pauseRefusal(content, s, 1, "skip"), "Steget har ingen paus.");
	assert.equal(pauseRefusal(content, s, 2, "choice"), "Fel sorts paus.");
	assert.equal(pauseRefusal(content, s, 2, "explain"), undefined);
	assert.equal(pauseRefusal(content, s, 3, "skip"), undefined);
	s[2] = { questions: [], choice: 1 };
	assert.equal(pauseRefusal(content, s, 3, "choice"), "Pausen är redan besvarad.");
	s[1] = { questions: [], pause_answer: "x", pending: "queued" };
	assert.equal(pauseRefusal(content, s, 2, "skip"), "Förklaringen är redan skickad.");
	assert.equal(resolved({ questions: [], skipped: true }), true);
	assert.equal(resolved({ questions: [], pause_answer: "x" }), false);
});

test("give_example_feedback rules", () => {
	const s = fresh();
	assert.match(feedbackError(content, s, 9, "f")!, /doesn't exist/);
	assert.match(feedbackError(content, s, 3, "f")!, /no explain pause/);
	assert.match(feedbackError(content, s, 2, "f")!, /hasn't explained/);
	s[1] = { questions: [], pause_answer: "x", pending: "reading" };
	assert.match(feedbackError(content, s, 2, " ")!, /must not be empty/);
	assert.equal(feedbackError(content, s, 2, "Bra."), undefined);
	s[1] = { ...s[1]!, verdict: "rätt", feedback: "Bra." };
	assert.match(feedbackError(content, s, 2, "f")!, /already judged/);
});

test("step questions: prompt and trace formats", () => {
	assert.equal(questionPrompt("E1", 1, "Bilda kvoten", "Varför?"), '[Fråga om steg 1 (Bilda kvoten) i exempel E1] "Varför?". Answer only with answer_step_question.');
	assert.equal(traceLine("E1", 1, "Bilda kvoten", "Varför?", "Frågade om kvoten."), '[Exempel E1] Fråga om steg 1 (Bilda kvoten): "Varför?" → Frågade om kvoten.');
});

test("completeMessages drops a turn whose tool calls have no results yet", () => {
	const u = { role: "user" };
	const done = { role: "assistant", content: [{ type: "toolCall", id: "a" }] };
	const res = { role: "toolResult", toolCallId: "a" };
	const open = { role: "assistant", content: [{ type: "text" }, { type: "toolCall", id: "b" }] };
	assert.deepEqual(completeMessages([u, done, res]), [u, done, res]);
	assert.deepEqual(completeMessages([u, done, res, open]), [u, done, res]);
	assert.deepEqual(completeMessages([u, done]), [u]);
	assert.equal(completeMessages([u, { role: "assistant", content: [{ type: "text" }] }]).length, 2);
});

test("the side session's tools: same definitions, only answer_step_question runs", async () => {
	const mk = (name: string) => ({ name, label: name, description: `d ${name}`, parameters: {}, execute: async () => ({ content: [], details: name }) }) as unknown as ToolDefinition;
	const tools = onlyTool([mk("show_example"), mk("answer_step_question")], "answer_step_question");
	const run = (t: ToolDefinition) => (t.execute as unknown as (...a: unknown[]) => Promise<{ details: string }>)("id", {});
	assert.equal(tools[0]!.description, "d show_example");
	assert.deepEqual(tools[0]!.parameters, {});
	await assert.rejects(() => run(tools[0]!), /Only answer_step_question works/);
	assert.equal((await run(tools[1]!)).details, "answer_step_question");
});

for (const [name, fn] of tests) {
	try {
		await fn();
		passed++;
		console.log(`✓ ${name}`);
	} catch (err) {
		failed++;
		console.error(`✗ ${name}\n  ${(err as Error).message}`);
	}
}
console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
