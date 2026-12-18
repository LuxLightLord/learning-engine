/**
 * Tests of heldCards (the key waits for the feedback): `npx tsx src/heldCards.test.ts` (from web/). No Node types in the
 * web tsconfig, so failures throw at the end instead of setting an exit code.
 */
import { heldCards } from "./heldCards.ts";
import type { ChatItem, FeedbackPart, McqPart, Part } from "./useEngine.ts";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
	try {
		fn();
		passed++;
		console.log(`✓ ${name}`);
	} catch (err) {
		failures.push(name);
		console.error(`✗ ${name}\n  ${(err as Error).message}`);
	}
}
function eq<T>(got: T, want: T) {
	const g = JSON.stringify(got);
	const w = JSON.stringify(want);
	if (g !== w) throw new Error(`got ${g}, want ${w}`);
}
const held = (items: ChatItem[], running = true) => Object.fromEntries(heldCards(items, running));

const card = (id: string, attempt: string, status: McqPart["status"] = "done"): McqPart => ({
	kind: "mcq",
	id,
	question: "?",
	options: ["a", "b", "c"],
	confidence: false,
	points: 1,
	status,
	attempt_id: attempt,
	result: { correct_index: 0, explanation: "", item: "x", level: 1 },
});
const fb = (id: string, attempt: string, follow?: "waiting" | "answered" | "skipped"): FeedbackPart => ({
	kind: "feedback",
	id,
	attempt_id: attempt,
	comment: "c",
	rejudge: null,
	follow_up: follow ? { question: "q", state: follow } : null,
	continue_button: false,
});
const turn = (...parts: Part[]): ChatItem => ({ role: "assistant", parts });
const sys = (text: string): ChatItem => ({ role: "system", text });

test("a card is held from its result until the feedback", () => {
	eq(held([sys("Nästa uppgift"), turn(card("c1", "a1"))]), { 1: "c1" });
	eq(held([sys("Nästa uppgift"), turn(card("c1", "a1"), fb("f1", "a1"))]), {});
});

test("an open (unanswered) card isn't held", () => {
	eq(held([turn(card("c1", "a1", "open"))]), {});
});

test("a waiting follow-up holds the card; closing it shows the key", () => {
	eq(held([turn(card("c1", "a1"), fb("f1", "a1", "waiting"))]), { 0: "c1" });
	eq(held([turn(card("c1", "a1"), fb("f1", "a1", "answered"))]), {});
	eq(held([turn(card("c1", "a1"), fb("f1", "a1", "answered"), fb("f2", "a1", "waiting"))]), { 0: "c1" });
	eq(held([turn(card("c1", "a1"), fb("f1", "a1", "skipped"))]), {});
});

test("nothing is held when the turn has ended", () => {
	eq(held([turn(card("c1", "a1"))], false), {});
	eq(held([turn(card("c1", "a1"), fb("f1", "a1", "waiting"))], false), {});
});

test("a new card or a new turn shows the earlier key (Quizzer, no feedback)", () => {
	eq(held([turn(card("c1", "a1"), card("c2", "a2"))]), { 0: "c2" });
	eq(held([turn(card("c1", "a1")), { role: "user", text: "hej", images: [], files: [] }, turn()]), {});
});

test("an objection's waiting follow-up holds the old card again", () => {
	eq(held([turn(card("c1", "a1"), fb("f1", "a1")), { role: "user", text: "facit är fel", images: [], files: [] }, turn(fb("f2", "a1", "waiting"))]), { 0: "c1" });
});

console.log(`\n${passed} passed${failures.length ? `, FAILED: ${failures.join("; ")}` : ""}`);
if (failures.length) throw new Error(`${failures.length} failed`);
