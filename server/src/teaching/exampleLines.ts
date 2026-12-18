/**
 * Worked examples (Plans/worked-examples-plan.md, Phase 2): the hidden texts the Teacher gets about the user's work in
 * an example, the queue of bundled lines (prepended to the next prompt) and the pause rules. Pure (tested by
 * exampleLines.test.ts).
 */
import type { ChatEvent, ExampleContent, ExampleStepState } from "../protocol.ts";

const letter = (i: number) => String.fromCharCode(65 + i);

/** The hidden prompt of a Förklara turn. */
export const explainPrompt = (id: string, step: number, label: string, text: string) => `[Exempel ${id}] Förklaring av steg ${step} (${label}): "${text}"`;

/** A quick choice: `[Exempel <id>] Snabbval steg 4: valde B (fel; rätt: A).` */
export function choiceLine(id: string, step: number, chosen: number, correct: number): string {
	return `[Exempel ${id}] Snabbval steg ${step}: valde ${letter(chosen)} (${chosen === correct ? "rätt" : `fel; rätt: ${letter(correct)}`}).`;
}

export const skipLine = (id: string, step: number) => `[Exempel ${id}] Hoppade över pausen i steg ${step}.`;

/** The engine's reminder when a Förklara turn ended without give_example_feedback (once, like D7). */
export const explainGuardText = (id: string, step: number) =>
	`[Engine] No give_example_feedback for example ${id} step ${step}. The user sees "Teachern läser…" under the step: call give_example_feedback now.`;

/** The prompt with the queued lines before it (hidden; the user's bubble shows only their text). */
export function bundle(lines: string[], text: string): string {
	return lines.length ? `${lines.join("\n")}\n\n${text}` : text;
}

/** The queue after a restart: the example_line events after the last example_lines_sent, in order. */
export function queueFromEvents(events: ChatEvent[]): string[] {
	let out: string[] = [];
	for (const ev of events) {
		if (ev.kind === "example_line") out.push(ev.text);
		else if (ev.kind === "example_lines_sent") out = [];
	}
	return out;
}

/** The pause is done: judged, skipped or chosen. */
export const resolved = (s: ExampleStepState | undefined) => !!s && (s.verdict !== undefined || !!s.skipped || s.choice !== undefined);

/** Why the user can't act on this pause now (Swedish, the refusal toast), or undefined. */
export function pauseRefusal(c: ExampleContent, state: ExampleStepState[], step: number, kind: "explain" | "choice" | "skip"): string | undefined {
	const s = c.steps[step - 1];
	if (!s?.pause) return "Steget har ingen paus.";
	if (resolved(state[step - 1])) return "Pausen är redan besvarad.";
	if (state[step - 1]?.pending) return "Förklaringen är redan skickad.";
	if (kind !== "skip" && s.pause.kind !== kind) return "Fel sorts paus.";
	return undefined;
}

/** give_example_feedback's rules (agent-facing English): the step's explain pause has an answer and no verdict. */
export function feedbackError(c: ExampleContent, state: ExampleStepState[], step: number, feedback: string): string | undefined {
	const s = c.steps[step - 1];
	if (!s) return `Step ${step} doesn't exist (the example has ${c.steps.length} steps).`;
	if (s.pause?.kind !== "explain") return `Step ${step} has no explain pause.`;
	const st = state[step - 1];
	if (!st?.pause_answer) return `The user hasn't explained step ${step}.`;
	if (st.verdict) return `Step ${step} is already judged.`;
	if (!feedback.trim()) return "The feedback must not be empty.";
	return undefined;
}
