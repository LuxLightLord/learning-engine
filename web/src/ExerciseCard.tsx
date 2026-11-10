import katex from "katex";
import { useEffect, useRef, useState } from "react";
import type { ExerciseAnswer, ExerciseAnswerType } from "../../server/src/protocol.ts";
import { isRecordingInto, stop, useDictation } from "./dictation.ts";
import { Markdown } from "./Markdown.tsx";
import { typingInField } from "./McqCard.tsx";
import { Thoughtbox, thoughtsOf, useThoughtbox } from "./Thoughtbox.tsx";
import type { ExercisePart } from "./useEngine.ts";

const SLIDER_STEP = 10;
const PREVIEW_DEBOUNCE_MS = 300;
const DNE = "dne";

type Preview = { text: string; latex: string | null; error?: string };

function Tex({ latex }: { latex: string }) {
	const html = katex.renderToString(latex, { throwOnError: false, displayMode: false });
	return <span className="tex" dangerouslySetInnerHTML={{ __html: html }} />;
}

const PLACEHOLDER: Record<ExerciseAnswerType, string> = {
	expression: "t.ex. x^2/2 + sqrt(x)",
	ode: "t.ex. C1 e^x + C2 e^(-x)",
	tuple: "t.ex. (1, -2)",
	set: "t.ex. {-1, 3}",
	limit: "t.ex. 1/2, oo eller -oo",
	interval: "t.ex. [-1, 1) U (2, oo)",
	text: "Ditt svar",
};

/**
 * Teacher exercise card. Open: problem, calculator-style answer with a live (SymPy) preview, Thoughtbox,
 * Ledtråd (one hint at a time), Vet inte, confidence slider (no default), Svara. Keys: Enter = Svara,
 * ←/→ = slider (outside the answer field). After answering: right/wrong (or "Rättas…" until the
 * Teacher judges), the answer, how it was checked, and "Visa lösning".
 */
export function ExerciseCard({
	part,
	onAnswer,
	requestPreview,
}: {
	part: ExercisePart;
	onAnswer: (id: string, answer: ExerciseAnswer) => void;
	requestPreview: (type: ExerciseAnswerType, text: string) => Promise<{ latex: string | null; error?: string }>;
}) {
	const [text, setText] = useState("");
	const [preview, setPreview] = useState<Preview | undefined>();
	const [confidence, setConfidence] = useState<number | null>(null);
	const [hintsShown, setHintsShown] = useState(0);
	const [showSolution, setShowSolution] = useState(false);
	const [showThoughts, setShowThoughts] = useState(false);
	const [finishing, setFinishing] = useState(false);
	const tb = useThoughtbox(part.id);
	const d = useDictation();
	const statusRef = useRef(part.status);
	statusRef.current = part.status;
	const busy = finishing || (d.status === "stopping" && d.targetId === tb.target.id);
	const open = part.status === "open";
	const isText = part.answer_type === "text";
	const latestText = useRef(text);
	latestText.current = text;

	// Debounced live preview.
	useEffect(() => {
		if (!open || isText) return;
		const t = text.trim();
		if (!t) {
			setPreview(undefined);
			return;
		}
		const timer = window.setTimeout(() => {
			void requestPreview(part.answer_type, t).then((r) => {
				if (latestText.current.trim() === t) setPreview({ text: t, latex: r.latex, error: r.error });
			});
		}, PREVIEW_DEBOUNCE_MS);
		return () => window.clearTimeout(timer);
	}, [text, open, isText, part.answer_type, requestPreview]);

	const trimmed = text.trim();
	const parses = isText ? trimmed.length > 0 : !!preview && preview.text === trimmed && !preview.error;
	const canSubmit = open && !busy && parses && confidence !== null;

	/** P1: a running Thoughtbox recording is stopped (last final text awaited) before sending. */
	const answer = async (a: Omit<ExerciseAnswer, "thoughts">) => {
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
		void answer({ answer: trimmed, confidence, hints_used: hintsShown });
	};
	const dontKnow = () => open && !busy && void answer({ answer: null, confidence: null, hints_used: hintsShown });

	useEffect(() => {
		if (!open) return;
		const onKey = (ev: KeyboardEvent) => {
			if (ev.isComposing || ev.ctrlKey || ev.metaKey || ev.altKey || typingInField()) return;
			if (ev.key === "ArrowLeft" || ev.key === "ArrowRight") {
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
	let verdict: { text: string; cls: string } | undefined;
	if (r) {
		if (r.status === "correct") verdict = { text: "Rätt", cls: "right" };
		else if (r.status === "incorrect") verdict = { text: "Fel", cls: "wrong" };
		else if (r.status === "dontknow") verdict = { text: "Vet inte", cls: "dontknow" };
		else verdict = { text: "Rättas…", cls: "pending" };
	}
	const shownHints = open ? hintsShown : (a?.hints_used ?? hintsShown);

	return (
		<div className={`mcq exercise exercise-${part.status}`}>
			<div className="exercise-label muted small">Uppgift</div>
			<div className="mcq-question">
				<Markdown text={part.problem} />
			</div>

			{shownHints > 0 && (
				<ol className="exercise-hints">
					{part.hints.slice(0, shownHints).map((h, i) => (
						<li key={i}>
							<Markdown text={h} />
						</li>
					))}
				</ol>
			)}

			{open && (
				<>
					<div className="exercise-input">
						{isText ? (
							<textarea value={text} onChange={(ev) => setText(ev.target.value)} placeholder={PLACEHOLDER.text} rows={2} autoFocus />
						) : (
							<input
								type="text"
								value={text}
								onChange={(ev) => setText(ev.target.value)}
								onKeyDown={(ev) => {
									if (ev.key === "Enter" && !ev.nativeEvent.isComposing) {
										ev.preventDefault();
										submit();
									}
								}}
								placeholder={PLACEHOLDER[part.answer_type]}
								spellCheck={false}
								autoFocus
							/>
						)}
						{part.answer_type === "limit" && (
							<button className={`chip ${trimmed === DNE ? "active" : ""}`} onClick={() => setText(DNE)}>
								Existerar ej
							</button>
						)}
					</div>
					{!isText && (
						<div className="exercise-preview">
							{!trimmed ? (
								<span className="muted small">Förhandsvisning</span>
							) : preview && preview.text === trimmed ? (
								preview.error ? (
									<span className="preview-error small">{preview.error}</span>
								) : preview.latex ? (
									<Tex latex={preview.latex} />
								) : null
							) : (
								<span className="muted small">…</span>
							)}
						</div>
					)}
					<Thoughtbox tb={tb} disabled={busy} />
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
							{busy ? "…" : "Svara"}
						</button>
						<button onClick={dontKnow} disabled={busy}>
							{busy ? "…" : "Vet inte"}
						</button>
						<button className="exercise-hint" disabled={hintsShown >= part.hints.length} onClick={() => setHintsShown((n) => Math.min(n + 1, part.hints.length))}>
							Ledtråd{part.hints.length ? ` (${hintsShown}/${part.hints.length})` : ""}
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
						{a && a.hints_used > 0 && <span className="muted"> · {a.hints_used} ledtråd{a.hints_used === 1 ? "" : "ar"}</span>}
						<span className="muted"> · {r.item}</span>
						{r.checked_by && <span className="muted"> · rättad av {r.checked_by === "sympy" ? "SymPy" : "AI"}</span>}
					</div>
					{a?.answer && (
						<div className="exercise-given">
							<span className="muted">Ditt svar: </span>
							<code>{a.answer}</code>
						</div>
					)}
					{r.note && r.status !== "pending" && <div className="muted small">{r.note}</div>}
					<div className="exercise-key">
						<span className="muted">Svar: </span>
						<Markdown text={r.answer_display} />
					</div>
					<button className="mcq-why-toggle" onClick={() => setShowSolution((s) => !s)}>
						{showSolution ? "Dölj lösning" : "Visa lösning"}
					</button>
					{showSolution && (
						<div className="mcq-why">
							<Markdown text={r.solution} />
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
