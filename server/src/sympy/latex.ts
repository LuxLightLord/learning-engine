/**
 * LaTeX from the MathLive answer fields → calculator-style text for checker.py (Archive/live-math-typing.md, M5/L7).
 * MathLive's own converter (`convertLatexToAsciiMath` from mathlive/ssr) does the bulk; the fix-ups below turn
 * the AsciiMath forms SymPy's parser reads differently into the calculator style it expects:
 * - `\operatorname{arccot}` / `\mathrm{arccot}` / `\arccot` keep their name (MathLive spells them out or drops them);
 * - `root(n)(x)` → `(x)^(1/(n))`;
 * - `|x|` → `abs(x)` (nested bars too);
 * - functions without parentheses get them: `sin x cos x` → `sin(x) cos(x)`, `sin 2x` → `sin(2x)`;
 *   powers `sin ^2x` → `(sin(x))^(2)`, `sin ^(-1)x` → `arcsin(x)`; `log _2x` → `log(x, 2)`;
 * - a space after a subscript (`C_1e^x` → `C_1 e^x`, otherwise SymPy reads `C_{1e}`), `C_(12)` → `C_12`;
 * - `RR` → `R`, `O/` → `∅` (intervals).
 * Never throws: whatever doesn't parse surfaces as the usual checker.py error in the preview.
 */
import { convertLatexToAsciiMath } from "mathlive/ssr";
import type { AnswerType } from "./checker.ts";

/** Functions that get parentheses around a bare argument (longest names first for the regex). */
const FUNCTIONS = [
	"arcsin", "arccos", "arctan", "arccot", "arsinh", "arcosh", "artanh",
	"sinh", "cosh", "tanh", "coth", "sin", "cos", "tan", "cot", "sec", "csc", "ln", "log", "exp",
];
const FN_RE = new RegExp(`(?<![A-Za-z])(${FUNCTIONS.join("|")})(?![A-Za-z])`, "g");
const FN_SET = new Set(FUNCTIONS);
/** `f^(-1)` = the inverse function (checker.py's names). */
const INVERSE: Record<string, string> = { sin: "arcsin", cos: "arccos", tan: "arctan", cot: "arccot", sinh: "arsinh", cosh: "arcosh", tanh: "artanh" };

/** Index after the parenthesis group starting at s[i] === "(" (s.length if unbalanced). */
function groupEnd(s: string, i: number): number {
	let depth = 0;
	for (let j = i; j < s.length; j++) {
		if (s[j] === "(") depth++;
		else if (s[j] === ")" && --depth === 0) return j + 1;
	}
	return s.length;
}

const skipSpaces = (s: string, i: number) => {
	while (s[i] === " ") i++;
	return i;
};

/** A token after ^ or _: a group "(…)" or one character. Returns [text without parens, end]. */
function readToken(s: string, i: number): [string, number] | null {
	if (i >= s.length) return null;
	if (s[i] === "(") {
		const end = groupEnd(s, i);
		return [s.slice(i + 1, end - 1), end];
	}
	return [s[i]!, i + 1];
}

/**
 * One factor of a bare function argument: a group, or a name/number run with an optional subscript, call group
 * (sqrt(x), ln(x)) and power. Null at an operator or the end. `fn` = the factor is one of FUNCTIONS.
 */
function readFactor(s: string, i: number): { end: number; fn: boolean } | null {
	i = skipSpaces(s, i);
	let j = i;
	let fn = false;
	if (s[j] === "(") j = groupEnd(s, j);
	else {
		const m = /^[A-Za-z0-9.]+/.exec(s.slice(j));
		if (!m) return null;
		fn = FN_SET.has(m[0]);
		j += m[0].length;
		if (s[j] === "_") j = readToken(s, j + 1)?.[1] ?? j + 1;
		if (s[j] === "(") j = groupEnd(s, j);
	}
	if (s[j] === "^") j = readToken(s, j + 1)?.[1] ?? j + 1;
	return { end: j, fn };
}

/** Parentheses, powers and log bases of the functions, rightmost first (so inner calls are done first). */
function fixFunctions(s: string): string {
	const hits = [...s.matchAll(FN_RE)].reverse();
	for (const m of hits) {
		const name = m[1]!;
		const start = m.index!;
		let j = skipSpaces(s, start + name.length);
		let power: string | undefined;
		let base: string | undefined;
		if (s[j] === "^") {
			const t = readToken(s, j + 1);
			if (!t) continue;
			[power, j] = t;
			j = skipSpaces(s, j);
		}
		if (name === "log" && s[j] === "_") {
			const t = readToken(s, j + 1);
			if (!t) continue;
			[base, j] = t;
			j = skipSpaces(s, j);
		}
		if (power === undefined && base === undefined && s[j] === "(") continue; // already f(x)
		let arg: string;
		let end: number;
		if (s[j] === "(") {
			end = groupEnd(s, j);
			arg = s.slice(j + 1, end - 1);
		} else {
			const first = readFactor(s, j);
			if (!first) continue;
			end = first.end;
			for (;;) {
				const next = readFactor(s, end);
				if (!next || next.fn) break;
				end = next.end;
			}
			arg = s.slice(j, end).trim();
		}
		const call = base !== undefined ? `log(${arg}, ${base})` : `${name}(${arg})`;
		const out =
			power === undefined ? call : power.replace(/\s/g, "") === "-1" && INVERSE[name] ? `${INVERSE[name]}(${arg})` : `(${call})^(${power})`;
		s = s.slice(0, start) + out + s.slice(end);
	}
	return s;
}

/** root(n)(x) → (x)^(1/(n)), rightmost first (nested roots). */
function fixRoots(s: string): string {
	const starts = [...s.matchAll(/(?<![A-Za-z])root\(/g)].map((m) => m.index!).reverse();
	for (const i of starts) {
		const nEnd = groupEnd(s, i + 4);
		if (s[nEnd] !== "(") continue;
		const xEnd = groupEnd(s, nEnd);
		s = `${s.slice(0, i)}(${s.slice(nEnd + 1, xEnd - 1)})^(1/(${s.slice(i + 5, nEnd - 1)}))${s.slice(xEnd)}`;
	}
	return s;
}

/** |x| → abs(x): a bar closes when an operand precedes it and a bar is open, else it opens. */
function fixAbs(s: string): string {
	let out = "";
	let depth = 0;
	let operand = false; // the last non-space character ends an operand (a closing bar does, an opening one doesn't)
	for (const ch of s) {
		if (ch === "|") {
			if (depth > 0 && operand) {
				out += ")";
				depth--;
				operand = true;
			} else {
				out += "abs(";
				depth++;
				operand = false;
			}
			continue;
		}
		out += ch;
		if (ch !== " ") operand = /[A-Za-z0-9.)'′]/.test(ch);
	}
	return out + ")".repeat(depth);
}

/** A space after each subscript; a group subscript loses its parentheses and spaces (C_(12) → C_12, x_(a b) → x_ab). */
function fixSubscripts(s: string): string {
	return s.replace(/_(\([^()]*\)|.)/g, (_m, t: string) => `_${t.startsWith("(") ? t.slice(1, -1).replace(/\s/g, "") : t} `);
}

/** The user's LaTeX answer as calculator-style text for checker.py (text answers and "dne" unchanged). */
export function latexToSympy(type: AnswerType, latex: string): string {
	if (type === "text" || latex.trim() === "dne") return latex;
	const named = latex
		.replace(/\\arccot(?![A-Za-z])/g, "\\operatorname{arccot}")
		.replace(/\\(?:operatorname|mathrm)\{([A-Za-z]{2,})\}/g, "\\text{$1}");
	let s = convertLatexToAsciiMath(named).replace(/"([A-Za-z]+)"\s*/g, "$1 ");
	s = fixRoots(s);
	s = fixAbs(s);
	s = fixFunctions(s);
	s = fixSubscripts(s);
	s = s.replace(/(?<![A-Za-z])RR(?![A-Za-z])/g, "R").replace(/O\//g, "∅");
	return s.replace(/\s+/g, " ").trim();
}
