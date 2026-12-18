/**
 * Unit tests of the LaTeX → SymPy-text conversion (Archive/live-math-typing.md, M5/L7): `npx tsx src/sympy/latex.test.ts`
 * (from server/). Each case checks the converted text and that checker.py's preview accepts it (needs Python + SymPy).
 */
import assert from "node:assert/strict";
import { type AnswerType, previewAnswer } from "./checker.ts";
import { latexToSympy } from "./latex.ts";

let passed = 0;
async function test(name: string, fn: () => Promise<void> | void) {
	try {
		await fn();
		passed++;
		console.log(`✓ ${name}`);
	} catch (err) {
		console.error(`✗ ${name}\n  ${(err as Error).message}`);
		process.exitCode = 1;
	}
}

/** [name, type, LaTeX from MathLive, expected SymPy text] */
const cases: [string, AnswerType, string, string][] = [
	// one per answer type
	["expression", "expression", String.raw`\frac{x^2}{2}+\sqrt{x}`, "(x^2)/(2)+sqrt(x)"],
	["ode", "ode", String.raw`C_1e^x+C_2e^{-x}`, "C_1 e^x+C_2 e^(-x)"],
	["tuple", "tuple", String.raw`\left(1,-2\right)`, "(1,-2)"],
	["set", "set", String.raw`\left\lbrace-1,3\right\rbrace`, "{-1,3}"],
	["limit", "limit", String.raw`-\infty`, "-oo"],
	["limit dne (Existerar ej chip)", "limit", "dne", "dne"],
	["interval", "interval", String.raw`\left\lbrack-1,1\right)\cup\left(2,\infty\right)`, "[-1,1)∪(2,oo)"],
	["text is untouched", "text", String.raw`Därför att $x^2$ växer`, String.raw`Därför att $x^2$ växer`],
	// L7: space after a subscript
	["subscript before a letter", "ode", String.raw`C_1e^{x}+C_2xe^{x}`, "C_1 e^x+C_2 x e^x"],
	["group subscript", "expression", String.raw`C_{12}x`, "C_12 x"],
	["subscript before a function", "ode", String.raw`y=C_1\cos x+C_2\sin x`, "y=C_1 cos(x)+C_2 sin(x)"],
	// L7: n-th roots
	["cube root", "expression", String.raw`\sqrt[3]{x^2+1}`, "(x^2+1)^(1/(3))"],
	["nested roots", "expression", String.raw`\sqrt[3]{\sqrt[4]{x}}`, "((x)^(1/(4)))^(1/(3))"],
	// L7: absolute value
	["abs", "expression", String.raw`\left|x-1\right|+|y|`, "abs(x-1)+abs(y)"],
	["nested abs", "expression", String.raw`\left|\left|x\right|-1\right|`, "abs(abs(x)-1)"],
	["ln of abs", "expression", String.raw`\frac{1}{2}\ln\left|x\right|+C`, "(1)/(2)ln(abs(x))+C"],
	// found while testing: bare function arguments, powers, log bases, named operators, R and ∅
	["two bare functions", "expression", String.raw`\sin x\cos x`, "sin(x) cos(x)"],
	["bare argument with a coefficient", "expression", String.raw`\sin 2x`, "sin(2x)"],
	["bare argument with pi", "expression", String.raw`\sin\pi x`, "sin(pi x)"],
	["nested bare functions", "expression", String.raw`\ln\ln x`, "ln(ln(x))"],
	["function power, bare argument", "expression", String.raw`\sin^2x+1`, "(sin(x))^(2)+1"],
	["function power, parenthesized", "expression", String.raw`\sin^{10}\left(2x\right)`, "(sin(2x))^(10)"],
	["inverse function", "expression", String.raw`\tan^{-1}x`, "arctan(x)"],
	["log base", "expression", String.raw`\log_{10}\left(x+1\right)`, "log(x+1, 10)"],
	["log base, bare argument", "expression", String.raw`\log_2x`, "log(x, 2)"],
	["operatorname", "expression", String.raw`\operatorname{arccot}x`, "arccot(x)"],
	["arccot command", "expression", String.raw`\arccot x`, "arccot(x)"],
	["sqrt argument", "expression", String.raw`\sin\sqrt{x}`, "sin(sqrt(x))"],
	["already parenthesized", "expression", String.raw`e^{x}\sin\left(x\right)`, "e^x sin (x)"],
	["reals", "interval", String.raw`\mathbb{R}`, "R"],
	["empty set", "interval", String.raw`\emptyset`, "∅"],
];

for (const [name, type, latex, expected] of cases) {
	await test(name, async () => {
		const got = latexToSympy(type, latex);
		assert.equal(got, expected);
		if (type === "text") return;
		const r = await previewAnswer(type, got);
		assert.ok(!("error" in r), `previewAnswer rejected "${got}": ${"error" in r ? r.error : ""}`);
	});
}

console.log(`\n${passed}/${cases.length} passed`);
process.exit(process.exitCode ?? 0);
