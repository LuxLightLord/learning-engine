import { useEffect, useState } from "react";
import type { McqAnswer } from "../../server/src/protocol.ts";
import { Markdown } from "./Markdown.tsx";
import type { McqPart } from "./useEngine.ts";

const LEVEL_SV: Record<number, string> = { 1: "känner till", 2: "förstår", 3: "kan tillämpa" };
const letter = (i: number) => String.fromCharCode(65 + i);
const SLIDER_STEP = 10;

/** Is the keyboard focus in a text field (keys then belong to it, not the card)? */
function typingInField(): boolean {
	const el = document.activeElement as HTMLElement | null;
	if (!el) return false;
	if (el.tagName === "TEXTAREA" || el.isContentEditable) return true;
	return el.tagName === "INPUT" && (el as HTMLInputElement).type !== "range";
}

/**
 * Quizzer multiple-choice card. Open: options, confidence slider (no default), Svara, Vet inte, Fel i frågan.
 * Keys while open: 1–5 pick, ←/→ slider ±10, Enter = Svara. After answering: right/wrong, key,
 * item · level, and "Varför?" for the explanation.
 */
export function McqCard({ part, onAnswer }: { part: McqPart; onAnswer: (id: string, answer: McqAnswer) => void }) {
	const [selected, setSelected] = useState<number | null>(null);
	const [confidence, setConfidence] = useState<number | null>(null);
	const [flagOpen, setFlagOpen] = useState(false);
	const [flagComment, setFlagComment] = useState("");
	const [showWhy, setShowWhy] = useState(false);
	const open = part.status === "open";
	const canSubmit = open && selected !== null && confidence !== null;

	const submit = () => {
		if (!canSubmit) return;
		onAnswer(part.id, { answer_index: selected, confidence });
	};
	const dontKnow = () => open && onAnswer(part.id, { answer_index: null, confidence: null });
	const sendFlag = () => open && onAnswer(part.id, { answer_index: null, confidence: null, flag: { comment: flagComment.trim() } });

	useEffect(() => {
		if (!open) return;
		const onKey = (ev: KeyboardEvent) => {
			if (ev.isComposing || ev.ctrlKey || ev.metaKey || ev.altKey || typingInField()) return;
			const n = Number(ev.key);
			if (Number.isInteger(n) && n >= 1 && n <= part.options.length) {
				ev.preventDefault();
				setSelected(n - 1);
			} else if (ev.key === "ArrowLeft" || ev.key === "ArrowRight") {
				ev.preventDefault();
				const d = ev.key === "ArrowRight" ? SLIDER_STEP : -SLIDER_STEP;
				setConfidence((c) => Math.min(100, Math.max(0, (c ?? 50) + d)));
			} else if (ev.key === "Enter") {
				ev.preventDefault();
				if (selected !== null && confidence !== null) onAnswer(part.id, { answer_index: selected, confidence });
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [open, part.id, part.options.length, selected, confidence, onAnswer]);

	const r = part.result;
	const a = part.answer;
	const optionClass = (i: number) => {
		const cls = ["mcq-option"];
		if (open && selected === i) cls.push("selected");
		if (r) {
			if (i === r.correct_index) cls.push("key");
			if (!r.flagged && a?.answer_index === i && i !== r.correct_index) cls.push("wrong");
			if (!r.flagged && a?.answer_index === i) cls.push("chosen");
		} else if (!open && a?.answer_index === i) cls.push("chosen");
		return cls.join(" ");
	};

	let verdict: { text: string; cls: string } | undefined;
	if (r) {
		if (r.flagged) verdict = { text: "Flaggad", cls: "flagged" };
		else if (a?.answer_index === null || a?.answer_index === undefined) verdict = { text: "Vet inte", cls: "dontknow" };
		else if (a.answer_index === r.correct_index) verdict = { text: "Rätt", cls: "right" };
		else verdict = { text: "Fel", cls: "wrong" };
	}

	return (
		<div className={`mcq mcq-${part.status}`}>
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
					<div className="mcq-actions">
						<button className="send" disabled={!canSubmit} onClick={submit}>
							Svara
						</button>
						<button onClick={dontKnow}>Vet inte</button>
						<button className="mcq-flag" onClick={() => setFlagOpen((f) => !f)}>
							Fel i frågan
						</button>
					</div>
					{flagOpen && (
						<div className="mcq-flagbox">
							<textarea
								value={flagComment}
								onChange={(ev) => setFlagComment(ev.target.value)}
								placeholder="Vad är fel? (valfritt)"
								rows={2}
								autoFocus
							/>
							<button onClick={sendFlag}>Skicka</button>
						</div>
					)}
				</>
			)}

			{part.status === "sent" && <div className="mcq-meta muted">…</div>}
			{part.status === "aborted" && <div className="mcq-meta muted">Avbruten (inget svar sparat)</div>}

			{r && verdict && (
				<div className="mcq-result">
					<div className="mcq-meta">
						<span className={`mcq-verdict ${verdict.cls}`}>{verdict.text}</span>
						{!r.flagged && a?.confidence !== null && a?.confidence !== undefined && <span className="muted"> · säkerhet {a.confidence} %</span>}
						<span className="muted">
							{" "}
							· {r.item} · {LEVEL_SV[r.level] ?? r.level}
						</span>
					</div>
					{r.flagged && a?.flag?.comment && <div className="muted">Din kommentar: {a.flag.comment}</div>}
					{r.flagged ? (
						<div className="mcq-why">
							<div className="muted">Facit: {letter(r.correct_index)}</div>
							<Markdown text={r.explanation} />
						</div>
					) : (
						<>
							<button className="mcq-why-toggle" onClick={() => setShowWhy((s) => !s)}>
								{showWhy ? "Dölj" : "Varför?"}
							</button>
							{showWhy && (
								<div className="mcq-why">
									<Markdown text={r.explanation} />
								</div>
							)}
						</>
					)}
				</div>
			)}
		</div>
	);
}
