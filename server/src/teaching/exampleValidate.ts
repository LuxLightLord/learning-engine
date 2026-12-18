/**
 * show_example's validation (Archive/worked-examples-plan.md, Proposed details): the structure rules (steps, lines,
 * pauses) and every LaTeX string parsed with KaTeX (display LaTeX, LaTeX column cells, and the $…$ math in every prose
 * field). An error is a ToolError naming the step and line, so the model fixes it before the user sees anything.
 * Pure (no database): tested by exampleValidate.test.ts.
 */
import katex from "katex";
import type { ExampleContent, ExampleLine, ExamplePause, ExampleStep } from "../protocol.ts";
import { ToolError } from "../tools/util.ts";
import { EXAMPLE_MACROS, exampleTrust, FORBIDDEN_TEX, proseMath } from "./exampleTex.ts";

export const MAX_STEPS = 12;
export const MAX_EXPLAIN_PAUSES = 2;
export const CHOICE_OPTIONS = { min: 3, max: 4 } as const;
export const EXAMPLE_KINDS = ["method", "theorem", "definition"] as const;

/** Parse one LaTeX string; the error message (KaTeX's) or undefined. */
export function texError(tex: string, display: boolean): string | undefined {
	const bad = FORBIDDEN_TEX.exec(tex);
	if (bad) return `\\${bad[1]} is not allowed (mark with \\hl{…} / \\hlb{…})`;
	try {
		katex.renderToString(tex, { displayMode: display, throwOnError: true, strict: false, trust: exampleTrust, macros: { ...EXAMPLE_MACROS } });
		return undefined;
	} catch (err) {
		return (err as Error).message.replace(/^KaTeX parse error: /, "");
	}
}

const fail = (where: string, msg: string): never => {
	throw new ToolError(`${where}: ${msg}`);
};

/** Non-empty text. */
function text(x: unknown, where: string): string {
	if (typeof x !== "string" || !x.trim()) fail(where, "must be a non-empty string.");
	return x as string;
}

/** A prose field: non-empty, and every $…$ parses. */
function prose(x: unknown, where: string): string {
	const s = text(x, where);
	for (const m of proseMath(s)) {
		const e = texError(m.tex, m.display);
		if (e) fail(where, `LaTeX error in $${m.tex}$: ${e}`);
	}
	return s;
}

/** A display LaTeX string. */
function tex(x: unknown, where: string): string {
	const s = text(x, where);
	const e = texError(s, true);
	if (e) fail(where, `LaTeX error: ${e}`);
	return s;
}

function line(x: unknown, where: string): ExampleLine {
	if (typeof x === "string") return tex(x, where);
	const o = (x ?? {}) as { note?: unknown; cols?: unknown };
	if (o && typeof o === "object" && "note" in o && !("cols" in o)) return { note: prose(o.note, `${where} (note)`) };
	if (o && typeof o === "object" && "cols" in o && !("note" in o)) {
		if (!Array.isArray(o.cols) || o.cols.length !== 2) fail(where, "cols must have exactly 2 cells.");
		const cells = (o.cols as unknown[]).map((c, i) => {
			const w = `${where}, column ${i + 1}`;
			const s = text(c, w);
			return s.startsWith("!") ? `!${prose(s.slice(1), w)}` : tex(s, w);
		});
		return { cols: [cells[0]!, cells[1]!] };
	}
	return fail(where, 'a line is a LaTeX string, {"note": "…"} or {"cols": ["…", "…"]}.');
}

function pause(x: unknown, where: string): ExamplePause {
	const p = (x ?? {}) as { kind?: unknown; prompt?: unknown; options?: unknown };
	const prompt = prose(p.prompt, `${where} prompt`);
	if (p.kind === "explain") {
		if (p.options !== undefined) fail(where, "an explain pause has no options.");
		return { kind: "explain", prompt };
	}
	if (p.kind !== "choice") return fail(where, 'kind must be "explain" or "choice".');
	if (!Array.isArray(p.options) || p.options.length < CHOICE_OPTIONS.min || p.options.length > CHOICE_OPTIONS.max) {
		fail(where, `a choice pause needs ${CHOICE_OPTIONS.min}–${CHOICE_OPTIONS.max} options.`);
	}
	const options = (p.options as unknown[]).map((o, i) => {
		const w = `${where} option ${String.fromCharCode(65 + i)}`;
		const opt = (o ?? {}) as { text?: unknown; correct?: unknown; explanation?: unknown };
		if (typeof opt.correct !== "boolean") fail(w, "correct (true/false) is required.");
		return { text: prose(opt.text, `${w} text`), correct: opt.correct as boolean, explanation: prose(opt.explanation, `${w} explanation`) };
	});
	const right = options.filter((o) => o.correct).length;
	if (right !== 1) fail(where, `exactly one option must be correct (got ${right}).`);
	return { kind: "choice", prompt, options };
}

function step(x: unknown, i: number): ExampleStep {
	const where = `Step ${i + 1}`;
	const s = (x ?? {}) as { label?: unknown; lines?: unknown; why?: unknown; section?: unknown; pause?: unknown };
	const label = prose(s.label, `${where} label`);
	if (!Array.isArray(s.lines) || s.lines.length === 0) fail(where, "lines must have at least one line.");
	const lines = (s.lines as unknown[]).map((l, j) => line(l, `${where}, line ${j + 1}`));
	const why = prose(s.why, `${where} why`);
	const out: ExampleStep = { label, lines, why };
	if (s.section !== undefined) out.section = prose(s.section, `${where} section`);
	if (s.pause !== undefined) out.pause = pause(s.pause, `${where} pause`);
	return out;
}

/** Validate show_example's content (args without run_id and item); returns it normalized (only the known fields). */
export function validateExample(args: unknown): ExampleContent {
	const a = (args ?? {}) as { title?: unknown; task?: unknown; kind?: unknown; columns?: unknown; steps?: unknown };
	const title = prose(a.title, "title");
	const task = prose(a.task, "task");
	if (!(EXAMPLE_KINDS as readonly unknown[]).includes(a.kind)) fail("kind", `must be one of ${EXAMPLE_KINDS.join(", ")}.`);
	const out: ExampleContent = { title, task, kind: a.kind as ExampleContent["kind"], steps: [] };
	if (a.columns !== undefined) {
		if (!Array.isArray(a.columns) || a.columns.length !== 2) fail("columns", "must have exactly 2 headings.");
		const c = (a.columns as unknown[]).map((h, i) => prose(h, `columns ${i + 1}`));
		out.columns = [c[0]!, c[1]!];
	}
	if (!Array.isArray(a.steps) || a.steps.length < 1 || a.steps.length > MAX_STEPS) fail("steps", `must have 1–${MAX_STEPS} steps.`);
	out.steps = (a.steps as unknown[]).map(step);
	const explains = out.steps.filter((s) => s.pause?.kind === "explain").length;
	if (explains > MAX_EXPLAIN_PAUSES) fail("steps", `at most ${MAX_EXPLAIN_PAUSES} explain pauses per example (got ${explains}).`);
	return out;
}
