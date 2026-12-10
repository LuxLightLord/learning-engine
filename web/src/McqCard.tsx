import { useEffect, useRef, useState } from "react";
import type { McqAnswer } from "../../server/src/protocol.ts";
import { isRecordingInto, stop, useDictation } from "./dictation.ts";
import { Markdown } from "./Markdown.tsx";
import { Thoughtbox, thoughtsOf, useThoughtbox } from "./Thoughtbox.tsx";
import type { McqPart } from "./useEngine.ts";

const LEVEL_SV: Record<number, string> = { 1: "känner till", 2: "förstår", 3: "kan tillämpa" };
const letter = (i: number) => String.fromCharCode(65 + i);
const SLIDER_STEP = 10;

/** Points with a Swedish decimal comma: 2 → "2 p", 0.5 → "0,5 p". */
export const fmtPoints = (n: number) => `${String(n).replace(".", ",")} p`;

/** Is the keyboard focus in a text field (keys then belong to it, not the card)? */
export function typingInField(): boolean {
	const el = document.activeElement as HTMLElement | null;
	if (!el) return false;
	if (el.tagName === "TEXTAREA" || el.tagName === "MATH-FIELD" || el.isContentEditable) return true;
	return el.tagName === "INPUT" && (el as HTMLInputElement).type !== "range";
}

/**
 * Quizzer/Teacher multiple-choice card. Open: options, Thoughtbox, confidence slider (Quizzer only; no default),
 * Svara, Vet inte. Keys while open: 1–5 pick, ←/→ slider ±10 (only with a slider), Enter = Svara. After answering: right/wrong, key,
 * item · level, "Varför?" for the explanation and "Dina tankar".
 */
export function McqCard({ part, onAnswer }: { part: McqPart; onAnswer: (id: string, answer: McqAnswer) => void }) {
	const [selected, setSelected] = useState<number | null>(null);
	const [confidence, setConfidence] = useState<number | null>(null);
	const [showWhy, setShowWhy] = useState(false);
	const [showThoughts, setShowThoughts] = useState(false);
	const [finishing, setFinishing] = useState(false);
	const tb = useThoughtbox(part.id);
	const d = useDictation();
	const statusRef = useRef(part.status);
	statusRef.current = part.status;
	const open = part.status === "open";
	const busy = finishing || (d.status === "stopping" && d.targetId === tb.target.id);
	const canSubmit = open && !busy && selected !== null && (!part.confidence || confidence !== null);

	/** P1: a running Thoughtbox recording is stopped (last final text awaited) before sending. */
	const answer = async (a: Omit<McqAnswer, "thoughts">) => {
		if (finishing) return;
		if (isRecordingInto(tb.target.id)) {
			setFinishing(true);
			await stop();
			setFinishing(false);
		}
		if (statusRef.current !== "open") return;
		onAnswer(part.id, { ...a, thoughts: thoughtsOf(tb) });
	};
	const submit = () => {
		if (!canSubmit) return;
		void answer({ answer_index: selected, confidence: part.confidence ? confidence : null });
	};
	const dontKnow = () => open && !busy && void answer({ answer_index: null, confidence: null });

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
			if (i === r.correct_index) cls.push("key");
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
			<div className="card-points" title="Poäng (som på tentan)">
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
					<Thoughtbox tb={tb} disabled={busy} />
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
							{busy ? "…" : "Svara"}
						</button>
						<button onClick={dontKnow} disabled={busy}>
							{busy ? "…" : "Vet inte"}
						</button>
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
					<button className="mcq-why-toggle" onClick={() => setShowWhy((s) => !s)}>
						{showWhy ? "Dölj" : "Varför?"}
					</button>
					{showWhy && (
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
							{showThoughts && <div className="mcq-why thoughts-text">{a.thoughts}</div>}
						</>
					)}
				</div>
			)}
		</div>
	);
}
