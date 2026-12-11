/**
 * Tests of the MathLive macro handling: `npx tsx src/mathMacros.test.ts` (from web/). No Node types in the web tsconfig,
 * so failures throw at the end instead of setting an exit code.
 */
import katex from "katex";
import { katexMacros, normalizeMathLive } from "./mathMacros.ts";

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
	if (got !== want) throw new Error(`got ${JSON.stringify(got)}\n  want ${JSON.stringify(want)}`);
}

test("integral dx", () => {
	eq(normalizeMathLive(String.raw`\int_1^m\frac{1}{\sqrt{x}}\differentialD x`), String.raw`\int_1^m\frac{1}{\sqrt{x}}\mathrm{d} x`);
});
test("all macros", () => {
	eq(
		normalizeMathLive(String.raw`\exponentialE^{\imaginaryI x}+\imaginaryJ+\capitalDifferentialD+\frac{\differentialD y}{\differentialD x}`),
		String.raw`\mathrm{e}^{\mathrm{i} x}+\mathrm{j}+\mathrm{D}+\frac{\mathrm{d} y}{\mathrm{d} x}`,
	);
});
test("longer command names are left alone", () => {
	eq(normalizeMathLive(String.raw`\differentialDx`), String.raw`\differentialDx`);
});
test("KaTeX renders the macros", () => {
	for (const s of [String.raw`\int x\differentialD x`, String.raw`\exponentialE^{\imaginaryI\pi}`, String.raw`\capitalDifferentialD\imaginaryJ`]) {
		katex.renderToString(s, { throwOnError: true, macros: katexMacros() });
	}
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) throw new Error(`Failed: ${failures.join(", ")}`);
