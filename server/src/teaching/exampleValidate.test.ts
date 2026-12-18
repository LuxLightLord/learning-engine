/**
 * Tests of show_example's validation and the highlight macros (Archive/worked-examples-plan.md, Phase 1 step 7):
 * `npx tsx src/teaching/exampleValidate.test.ts` (from server/).
 */
import assert from "node:assert/strict";
import katex from "katex";
import { EXAMPLE_MACROS, exampleTrust, proseMath } from "./exampleTex.ts";
import { validateExample } from "./exampleValidate.ts";

let passed = 0;
let failed = 0;
function test(name: string, fn: () => void) {
	try {
		fn();
		passed++;
		console.log(`✓ ${name}`);
	} catch (err) {
		failed++;
		console.error(`✗ ${name}\n  ${(err as Error).message}`);
	}
}
/** validateExample throws a message matching re. */
function rejects(args: unknown, re: RegExp) {
	assert.throws(() => validateExample(args), (err: Error) => {
		assert.match(err.message, re);
		return true;
	});
}

const choice = (correct: number[], n = 3) => ({
	kind: "choice",
	prompt: "Varför?",
	options: Array.from({ length: n }, (_, i) => ({ text: `Alt $${i}$`, correct: correct.includes(i), explanation: "För att." })),
});
const base = () => ({
	title: "Exempel: kvotkriteriet",
	task: "Bestäm konvergensradien för $\\sum x^k/(k\\,3^k)$.",
	kind: "method",
	steps: [
		{ label: "Bilda kvoten", lines: ["\\left|\\frac{a_{k+1}}{a_k}\\right| = \\hl{\\frac{k}{k+1}}\\cdot\\hlb{\\frac13}|x|"], why: "Kvoten ger $|x|/3$ i gränsen." },
		{ label: "Gränsvärde", lines: [{ note: "När $k\\to\\infty$:" }, "\\to \\frac{|x|}{3}"], why: "Konvergens om $<1$." },
	],
});

test("a good method example passes and is normalized", () => {
	const out = validateExample({ ...base(), run_id: "x", item: "y", extra: 1 });
	assert.equal(out.steps.length, 2);
	assert.equal((out as unknown as Record<string, unknown>).run_id, undefined);
	assert.deepEqual(out.steps[1]!.lines[0], { note: "När $k\\to\\infty$:" });
});

test("a definition with columns, cols lines and a prose cell passes", () => {
	validateExample({
		...base(),
		kind: "definition",
		columns: ["Exempel: $x/n$", "Icke-exempel: $x^n$"],
		steps: [{ label: "Gränsfunktion", lines: [{ cols: ["\\frac xn\\to\\hl{0}", "!Hoppar i $x=1$"] }], why: "Punktvis först." }],
	});
});

test("a theorem with a section and pauses passes", () => {
	const a = base();
	a.kind = "theorem";
	Object.assign(a.steps[0]!, { pause: { kind: "explain", prompt: "Vad gör steget?" } });
	Object.assign(a.steps[1]!, { section: "Varför behövs villkoren?", pause: choice([1], 4) });
	validateExample(a);
});

test("bad display LaTeX names the step and line", () => {
	const a = base();
	a.steps[1]!.lines[1] = "\\frac{1}{";
	rejects(a, /^Step 2, line 2: LaTeX error/);
});

test("bad math in prose names the field", () => {
	const a = base();
	a.steps[0]!.why = "Se $\\undefinedcmd x$.";
	rejects(a, /^Step 1 why: LaTeX error in \$\\undefinedcmd x\$/);
	const b = base();
	b.task = "Fel: $\\frac{1}{$ här";
	rejects(b, /^task: LaTeX error/);
});

test("\\htmlClass written directly is refused", () => {
	const a = base();
	a.steps[0]!.lines[0] = "\\htmlClass{hl-a}{x}";
	rejects(a, /Step 1, line 1: .*htmlClass is not allowed/);
});

test("a bad line shape and a bad cols length are refused", () => {
	const a = base();
	(a.steps[0]!.lines as unknown[])[0] = { tex: "x" };
	rejects(a, /Step 1, line 1: a line is/);
	const b = base();
	(b.steps[0]!.lines as unknown[])[0] = { cols: ["x"] };
	rejects(b, /cols must have exactly 2 cells/);
});

test("step count: 0 and 13 are refused", () => {
	rejects({ ...base(), steps: [] }, /^steps: must have 1–12 steps/);
	rejects({ ...base(), steps: Array(13).fill(base().steps[0]) }, /^steps: must have 1–12 steps/);
});

test("at most 2 explain pauses", () => {
	const s = { ...base().steps[0]!, pause: { kind: "explain", prompt: "Förklara." } };
	rejects({ ...base(), steps: [s, s, s] }, /at most 2 explain pauses/);
	validateExample({ ...base(), steps: [s, s] });
});

test("choice: 3–4 options, exactly one correct, explanations required", () => {
	const s = (pause: unknown) => ({ ...base(), steps: [{ ...base().steps[0]!, pause }] });
	rejects(s(choice([0], 2)), /needs 3–4 options/);
	rejects(s(choice([0], 5)), /needs 3–4 options/);
	rejects(s(choice([], 3)), /exactly one option must be correct \(got 0\)/);
	rejects(s(choice([0, 1], 3)), /exactly one option must be correct \(got 2\)/);
	const noExpl = choice([0], 3);
	noExpl.options[2]!.explanation = " ";
	rejects(s(noExpl), /Step 1 pause option C explanation: must be a non-empty string/);
});

test("unknown kind and bad columns are refused", () => {
	rejects({ ...base(), kind: "proof" }, /^kind: must be one of/);
	rejects({ ...base(), columns: ["a"] }, /^columns: must have exactly 2 headings/);
});

test("macros: \\hl / \\hlb become the two trusted classes", () => {
	const html = katex.renderToString("\\hl{a}+\\hlb{b}", { strict: false, trust: exampleTrust, macros: { ...EXAMPLE_MACROS }, throwOnError: true });
	assert.match(html, /class="enclosing hl-a"|class="hl-a/);
	assert.match(html, /hl-b/);
	assert.equal(exampleTrust({ command: "\\htmlClass", class: "evil" }), false);
	assert.equal(exampleTrust({ command: "\\href" }), false);
});

test("proseMath finds $…$ and $$…$$ and skips \\$", () => {
	assert.deepEqual(proseMath("Kostar \\$5, men $x^2$ och $$\\int f$$."), [
		{ tex: "x^2", display: false },
		{ tex: "\\int f", display: true },
	]);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
