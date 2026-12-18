/**
 * Unit tests of give_feedback's judging (Archive/conversation-flow-plan.md 1.6): `npx tsx src/teaching/rejudge.test.ts`
 * (from server/). Exercise parts judged / overridden, the MCQ key changed, and the ↻ lines.
 */
import assert from "node:assert/strict";
import { applyJudgements, applyMcqKey, mcqKeyIndex } from "./rejudge.ts";
import type { AttemptPart } from "./store.ts";

let passed = 0;
function test(name: string, fn: () => void) {
	try {
		fn();
		passed++;
		console.log(`✓ ${name}`);
	} catch (err) {
		console.error(`✗ ${name}\n  ${(err as Error).message}`);
		process.exitCode = 1;
	}
}

const part = (answer: string | null, correct: boolean | null, checked_by: AttemptPart["checked_by"], note: string | null = null): AttemptPart => ({
	answer,
	correct,
	checked_by,
	note,
});

test("an undecided part is judged without a ↻ line", () => {
	const r = applyJudgements([part("x", null, null)], [null], [{ part: 1, correct: true, note: "Ekvivalent." }]);
	assert.deepEqual(r.parts[0], part("x", true, "ai", "Ekvivalent."));
	assert.deepEqual(r.rejudge, []);
});

test("every undecided part must be judged", () => {
	assert.throws(() => applyJudgements([part("x", true, "sympy"), part("y", null, null)], ["a", "b"], []), /missing: part 2/);
});

test("a SymPy part is overridden: ↻ line with the label and the note", () => {
	const r = applyJudgements([part("3", true, "sympy"), part("y=e^x", false, "sympy")], ["a", "b"], [{ part: 2, correct: true, note: "facit var fel" }]);
	assert.equal(r.parts[1]!.correct, true);
	assert.equal(r.parts[1]!.checked_by, "ai");
	assert.equal(r.parts[0]!.checked_by, "sympy");
	assert.deepEqual(r.rejudge, ["Bedömningen ändrad: b) Fel → Rätt (facit var fel)"]);
});

test("a single part has no label; a long label gets a colon", () => {
	assert.deepEqual(applyJudgements([part("1", true, "sympy")], [null], [{ part: 1, correct: false, note: "" }]).rejudge, ["Bedömningen ändrad: Rätt → Fel"]);
	const r = applyJudgements([part("1", true, "ai"), part("2", true, "sympy")], ["Intervall", "b)"], [
		{ part: 1, correct: false, note: "fel ände" },
		{ part: 2, correct: false, note: "" },
	]);
	assert.deepEqual(r.rejudge, ["Bedömningen ändrad: Intervall: Rätt → Fel (fel ände)", "Bedömningen ändrad: b) Rätt → Fel"]);
});

test("the same verdict again gives no ↻ line (the note is updated)", () => {
	const r = applyJudgements([part("1", true, "sympy", "ok")], [null], [{ part: 1, correct: true, note: "Rätt form." }]);
	assert.deepEqual(r.rejudge, []);
	assert.equal(r.parts[0]!.note, "Rätt form.");
});

test("empty parts and unknown / duplicate parts are rejected", () => {
	assert.throws(() => applyJudgements([part(null, null, null)], [null], [{ part: 1, correct: true, note: "" }]), /left empty/);
	assert.throws(() => applyJudgements([part("1", true, "sympy")], [null], [{ part: 2, correct: true, note: "" }]), /doesn't exist/);
	assert.throws(
		() =>
			applyJudgements([part("1", null, null)], [null], [
				{ part: 1, correct: true, note: "" },
				{ part: 1, correct: false, note: "" },
			]),
		/twice/,
	);
});

test("MCQ key letter → index", () => {
	assert.equal(mcqKeyIndex("c", 4), 2);
	assert.equal(mcqKeyIndex("B)", 4), 1);
	assert.throws(() => mcqKeyIndex("E", 4), /A–D/);
	assert.throws(() => mcqKeyIndex("AB", 4));
});

test("MCQ: the user's answer flips → Bedömningen ändrad", () => {
	const r = applyMcqKey({ answer_index: 2, correct_index: 0 }, 2);
	assert.deepEqual(r, { correct_index: 2, correct: true, changed: true, rejudge: ["Bedömningen ändrad: Fel → Rätt (rätt svar: C)"] });
	assert.deepEqual(applyMcqKey({ answer_index: 0, correct_index: 0 }, 1).rejudge, ["Bedömningen ändrad: Rätt → Fel (rätt svar: B)"]);
});

test("MCQ: only the key moves → Facit ändrat; Vet inte stays null", () => {
	assert.deepEqual(applyMcqKey({ answer_index: 3, correct_index: 0 }, 1), { correct_index: 1, correct: false, changed: true, rejudge: ["Facit ändrat: A → B"] });
	assert.deepEqual(applyMcqKey({ answer_index: null, correct_index: 0 }, 2), { correct_index: 2, correct: null, changed: true, rejudge: ["Facit ändrat: A → C"] });
});

test("MCQ: the same key is no change", () => {
	assert.deepEqual(applyMcqKey({ answer_index: 1, correct_index: 1 }, 1), { correct_index: 1, correct: true, changed: false, rejudge: [] });
});

console.log(`\n${passed} passed${process.exitCode ? ", some FAILED" : ""}`);
