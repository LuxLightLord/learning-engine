import { useEffect, useRef, useState } from "react";
import type { McqAnswer } from "../../server/src/protocol.ts";
import { DifficultyChip } from "./DrillPicker.tsx";
import { getDraft, useDraft } from "./drafts.ts";
import { Markdown } from "./Markdown.tsx";
import { Thoughtbox, thoughtsOf, useThoughtbox } from "./Thoughtbox.tsx";
import type { McqPart } from "./useEngine.ts";

const LEVEL_SV: Record<number, string> = { 1: "känner till", 2: "förstår", 3: "kan tillämpa" };
const letter = (i: number) => String.fromCharCode(65 + i);
const SLIDER_STEP = 10;

/** An MCQ card's unsent input (drafts.ts). */
type McqDraft = { selected: number | null; confidence: number | null; thoughts: string };

/** Points with a Swedish decimal comma: 2 → "2 p", 0.5 → "0,5 p". */
export const fmtPoints = (n: number) => `${String(n).replace(".", ",")} p`;

/** Is the keyboard focus in a text field (keys then belong to it, not the card)? */
export function typingInField(): boolean {
	let el = document.activeElement as HTMLElement | null;
	// Into open shadow roots (sandbox prototype blocks), not into a math field's own.
	while (el && el.tagName !== "MATH-FIELD" && el.shadowRoot?.activeElement) el = el.shadowRoot.activeElement as HTMLElement;
	if (!el) return false;
	if (el.tagName === "TEXTAREA" || el.tagName === "MATH-FIELD" || el.isContentEditable) return true;
	return el.tagName === "INPUT" && (el as HTMLInputElement).type !== "range";
}

/**
 * Quizzer/Teacher multiple-choice card. Open: options, Thoughtbox, confidence slider (Quizzer only; no default),
 * Svara, Vet inte. Keys while open: 1–5 pick, ←/→ slider ±10 (only with a slider), Enter = Svara. After answering: right/wrong, key,
 * item · level, "Varför?" for the explanation and "Dina tankar".
 */
/** keyHidden: the key highlight and Varför? wait for the feedback (Archive/conversation-flow-plan.md); the verdict shows. */
export function McqCard({ part, onAnswer, keyHidden }: { part: McqPart; onAnswer: (id: string, answer: McqAnswer) => void; keyHidden?: boolean }) {
	const open = part.status === "open";
	/** Unsent input from before (drafts.ts), read once while the card is open. */
	const [draft] = useState(() => (open ? getDraft<McqDraft>(part.id) : undefined));
	const [selected, setSelected] = useState<number | null>(() => (typeof draft?.selected === "number" && draft.selected < part.options.length ? draft.selected : null));
	const [confidence, setConfidence] = useState<number | null>(() => (typeof draft?.confidence === "number" ? draft.confidence : null));
	const [showWhy, setShowWhy] = useState(false);
	const [showThoughts, setShowThoughts] = useState(false);
	const tb = useThoughtbox(part.id, typeof draft?.thoughts === "string" ? draft.thoughts : "");
	const statusRef = useRef(part.status);
	statusRef.current = part.status;
	useDraft(part.id, open, { selected, confidence, thoughts: tb.value } satisfies McqDraft, selected === null && confidence === null && !tb.value.trim());
	const canSubmit = open && selected !== null && (!part.confidence || confidence !== null);

	const answer = (a: Omit<McqAnswer, "thoughts">) => {
		if (statusRef.current !== "open") return;
		onAnswer(part.id, { ...a, thoughts: thoughtsOf(tb) });
	};
	const submit = () => {
		if (!canSubmit) return;
		answer({ answer_index: selected, confidence: part.confidence ? confidence : null });
	};
	const dontKnow = () => open && answer({ answer_index: null, confidence: null });

	useEffect(() => {
		if (!open) return;
		const onKey = (ev: KeyboardEvent) => {
			if (ev.isComposing || ev.ctrlKey || ev.metaKey || ev.altKey || typingInField()) return;
			const n = Number(ev.key);
			if (Number.isInteger(n) && n >= 1 && n <= part.options.length) {
				ev.preventDefault();
				setSelected(n - 1);
			} else if (part.confidence && (ev.key === "ArrowLeft" || ev.key === "ArrowRight")) {
				ev.preventDefault();
				const d = ev.key === "ArrowRight" ? SLIDER_STEP : -SLIDER_STEP;
				setConfidence((c) => Math.min(100, Math.max(0, (c ?? 50) + d)));
			} else if (ev.key === "Enter") {
				ev.preventDefault();
				submit();
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	});

	const r = part.result;
	const a = part.answer;
	const optionClass = (i: number) => {
		const cls = ["mcq-option"];
		if (open && selected === i) cls.push("selected");
		if (r) {
			if (i === r.correct_index && !keyHidden) cls.push("key");
			if (a?.answer_index === i && i !== r.correct_index) cls.push("wrong");
			if (a?.answer_index === i) cls.push("chosen");
		} else if (!open && a?.answer_index === i) cls.push("chosen");
		return cls.join(" ");
	};

	let verdict: { text: string; cls: string } | undefined;
	if (r) {
		if (a?.answer_index === null || a?.answer_index === undefined) verdict = { text: "Vet inte", cls: "dontknow" };
		else if (a.answer_index === r.correct_index) verdict = { text: "Rätt", cls: "right" };
		else verdict = { text: "Fel", cls: "wrong" };
	}

	return (
		<div className={`mcq mcq-${part.status}`}>
			<div className={`card-points${part.difficulty ? " with-difficulty" : ""}`} title="Poäng (som på tentan)">
				{part.difficulty && <DifficultyChip difficulty={part.difficulty} />}
				{fmtPoints(part.points)}
			</div>
			<div className="mcq-question">
				<Markdown text={part.question} />
			</div>
			<div className="mcq-options">
				{part.options.map((o, i) => (
					<button key={i} className={optionClass(i)} disabled={!open} onClick={() => setSelected(i)}>
						<span className="mcq-letter">{letter(i)}</span>
						<Markdown text={o} />
					</button>
				))}
			</div>

			{open && (
				<>
					<Thoughtbox tb={tb} />
					{part.confidence && (
						<div className="mcq-confidence">
							<span>Säkerhet</span>
							<input
								type="range"
								min={0}
								max={100}
								step={SLIDER_STEP}
								value={confidence ?? 50}
								className={confidence === null ? "unset" : ""}
								onChange={(ev) => setConfidence(Number(ev.target.value))}
								onClick={(ev) => setConfidence(Number((ev.target as HTMLInputElement).value))}
							/>
							<span className="mcq-conf-value">{confidence === null ? "—" : `${confidence} %`}</span>
						</div>
					)}
					<div className="mcq-actions">
						<button className="send" disabled={!canSubmit} onClick={submit}>
							Svara
						</button>
						<button onClick={dontKnow}>Vet inte</button>
					</div>
				</>
			)}

			{part.status === "sent" && <div className="mcq-meta muted">…</div>}
			{part.status === "aborted" && <div className="mcq-meta muted">Avbruten (inget svar sparat)</div>}

			{r && verdict && (
				<div className="mcq-result">
					<div className="mcq-meta">
						<span className={`mcq-verdict ${verdict.cls}`}>{verdict.text}</span>
						{a?.confidence !== null && a?.confidence !== undefined && <span className="muted"> · säkerhet {a.confidence} %</span>}
						<span className="muted">
							{" "}
							· {r.item} · {LEVEL_SV[r.level] ?? r.level}
						</span>
					</div>
					{keyHidden ? (
						<div className="muted small key-waits">Facit visas efter återkopplingen.</div>
					) : (
						<button className="mcq-why-toggle" onClick={() => setShowWhy((s) => !s)}>
							{showWhy ? "Dölj" : "Varför?"}
						</button>
					)}
					{showWhy && !keyHidden && (
						<div className="mcq-why">
							<Markdown text={r.explanation} />
						</div>
					)}
					{a?.thoughts && (
						<>
							{" "}
							<button className="mcq-why-toggle" onClick={() => setShowThoughts((s) => !s)}>
								{showThoughts ? "Dölj tankar" : "Dina tankar"}
							</button>
							{showThoughts && (
								<div className="mcq-why thoughts-text">
									<Markdown text={a.thoughts} />
								</div>
							)}
						</>
					)}
				</div>
			)}
		</div>
	);
}
