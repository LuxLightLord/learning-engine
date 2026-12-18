/**
 * give_feedback's judging (Archive/conversation-flow-plan.md 1.1 steps 3–5, D4): exercise parts judged or overridden,
 * an MCQ's key changed, and the ↻ lines for the feedback box. Pure (no database): unit-tested in rejudge.test.ts.
 */
import type { AttemptPart } from "./store.ts";
import { ToolError } from "../tools/util.ts";

export interface Judgement {
	part: number;
	correct: boolean;
	note: string;
}

const verdict = (correct: boolean) => (correct ? "Rätt" : "Fel");
const letter = (i: number) => String.fromCharCode(65 + i);

/** A part's name on a ↻ line: "b)" for a short label like "b" or "b)", else "<label>:"; single parts have none. */
function partName(label: string | null, multi: boolean, i: number): string {
	if (!multi) return "";
	const l = (label ?? `${i + 1}`).trim().replace(/\)$/, "");
	return /^[\p{L}\p{N}]{1,2}$/u.test(l) ? `${l}) ` : `${l}: `;
}

/**
 * Apply judgements to an exercise attempt's parts. Every undecided part must be judged; decided parts (SymPy or AI)
 * may be overridden; empty parts can't be judged. Returns the new parts and the ↻ lines (one per part whose
 * right/wrong changed, with its note).
 */
export function applyJudgements(parts: AttemptPart[], labels: (string | null)[], judgements: Judgement[]): { parts: AttemptPart[]; rejudge: string[] } {
	const out = parts.map((x) => ({ ...x }));
	const seen = new Set<number>();
	for (const j of judgements) {
		if (!Number.isInteger(j.part) || j.part < 1 || j.part > out.length) {
			throw new ToolError(`Part ${j.part} doesn't exist (the exercise has ${out.length} part${out.length > 1 ? "s" : ""}).`);
		}
		if (seen.has(j.part)) throw new ToolError(`Part ${j.part} is listed twice.`);
		seen.add(j.part);
		if (out[j.part - 1]!.answer === null) throw new ToolError(`Part ${j.part} was left empty (vet inte); there is nothing to judge.`);
	}
	const missing = out.map((x, i) => (x.answer !== null && x.checked_by === null && !seen.has(i + 1) ? i + 1 : 0)).filter((n) => n > 0);
	if (missing.length) throw new ToolError(`Judge all undecided parts in one call; missing: part ${missing.join(", ")}.`);
	const multi = out.length > 1;
	const rejudge: string[] = [];
	for (const j of [...judgements].sort((a, b) => a.part - b.part)) {
		const i = j.part - 1;
		const before = out[i]!;
		const note = j.note.trim() || null;
		if (before.checked_by !== null && before.correct !== null && before.correct !== j.correct) {
			rejudge.push(`Bedömningen ändrad: ${partName(labels[i] ?? null, multi, i)}${verdict(before.correct)} → ${verdict(j.correct)}${note ? ` (${note})` : ""}`);
		}
		out[i] = { ...before, correct: j.correct, checked_by: "ai", note };
	}
	return { parts: out, rejudge };
}

/** The shown letter (A–E) of an MCQ key as an index into the shown options. */
export function mcqKeyIndex(key: string, options: number): number {
	const k = key.trim().replace(/\)$/, "").toUpperCase();
	const i = k.length === 1 ? k.charCodeAt(0) - 65 : -1;
	if (i < 0 || i >= options) throw new ToolError(`mcq_key must be the shown letter of an option (A–${letter(options - 1)}).`);
	return i;
}

/**
 * Change an MCQ attempt's key. correct follows (answer_index === correct_index; a Vet inte stays null). ↻ line: the
 * user's verdict flips → "Bedömningen ändrad: Fel → Rätt (rätt svar: C)"; only the key moves → "Facit ändrat: B → C".
 */
export function applyMcqKey(
	a: { answer_index: number | null; correct_index: number },
	newKey: number,
): { correct_index: number; correct: boolean | null; changed: boolean; rejudge: string[] } {
	const correct = a.answer_index === null ? null : a.answer_index === newKey;
	if (newKey === a.correct_index) return { correct_index: newKey, correct, changed: false, rejudge: [] };
	const before = a.answer_index === null ? null : a.answer_index === a.correct_index;
	const line =
		before !== null && correct !== null && before !== correct
			? `Bedömningen ändrad: ${verdict(before)} → ${verdict(correct)} (rätt svar: ${letter(newKey)})`
			: `Facit ändrat: ${letter(a.correct_index)} → ${letter(newKey)}`;
	return { correct_index: newKey, correct, changed: true, rejudge: [line] };
}
