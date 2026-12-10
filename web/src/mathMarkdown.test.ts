/**
 * Tests of the MathEditor serialization (L3): `npx tsx src/mathMarkdown.test.ts` (from web/). No Node types in the
 * web tsconfig, so failures throw at the end instead of setting an exit code.
 */
import { type DocJSON, parseMarkdown, serializeDoc } from "./mathMarkdown.ts";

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
	if (g !== w) throw new Error(`got ${g}\n  want ${w}`);
}
const p = (...content: DocJSON["content"][number]["content"] & object) => ({ type: "paragraph" as const, content });
const text = (t: string) => ({ type: "text" as const, text: t });
const math = (latex: string) => ({ type: "inlineMath" as const, attrs: { latex } });

test("text and math", () => {
	const doc: DocJSON = { type: "doc", content: [p(text("Derivatan av "), math("x^2"), text(" är "), math("2x"))] };
	eq(serializeDoc(doc), "Derivatan av $x^2$ är $2x$");
	eq(parseMarkdown("Derivatan av $x^2$ är $2x$"), doc);
});

test("paragraphs and hard breaks are newlines", () => {
	eq(serializeDoc({ type: "doc", content: [p(text("a"), { type: "hardBreak" }, text("b")), { type: "paragraph" }, p(text("c"))] }), "a\nb\n\nc");
	eq(parseMarkdown("a\n\nc"), { type: "doc", content: [p(text("a")), { type: "paragraph" }, p(text("c"))] });
});

test("literal dollar is escaped and parsed back", () => {
	const doc: DocJSON = { type: "doc", content: [p(text("kostar 5$ och "), math("\\frac{1}{2}"))] };
	eq(serializeDoc(doc), "kostar 5\\$ och $\\frac{1}{2}$");
	eq(parseMarkdown("kostar 5\\$ och $\\frac{1}{2}$"), doc);
});

test("empty math boxes are dropped", () => {
	eq(serializeDoc({ type: "doc", content: [p(text("a "), math("  "), text("b"))] }), "a b");
});

test("unclosed dollar stays text", () => {
	eq(parseMarkdown("pris $5"), { type: "doc", content: [p(text("pris $5"))] });
});

test("empty string", () => {
	eq(parseMarkdown(""), { type: "doc", content: [{ type: "paragraph" }] });
	eq(serializeDoc(parseMarkdown("")), "");
});

console.log(`\n${passed}/${passed + failures.length} passed`);
if (failures.length) throw new Error(`${failures.length} failed`);
