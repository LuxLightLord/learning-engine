import katex from "katex";
import { useEffect, useRef, useState } from "react";
import type { ExerciseAnswer, ExerciseAnswerType, ExerciseResultPart } from "../../server/src/protocol.ts";
import { DifficultyChip } from "./DrillPicker.tsx";
import { getDraft, useDraft } from "./drafts.ts";
import { Markdown } from "./Markdown.tsx";
import { katexMacros } from "./mathMacros.ts";
import { MathEditor } from "./MathEditor.tsx";
import { MathField } from "./MathField.tsx";
import { fmtPoints, typingInField } from "./McqCard.tsx";
import { Thoughtbox, thoughtsOf, useThoughtbox } from "./Thoughtbox.tsx";
import type { ExercisePart } from "./useEngine.ts";

const PREVIEW_DEBOUNCE_MS = 300;

/** An exercise card's unsent input (drafts.ts): the answer fields' texts (LaTeX / Markdown) and the thoughts. */
type ExerciseDraft = { texts: string[]; thoughts: string };
const DNE = "dne";
const DNE_LATEX = String.raw`\text{existerar ej}`;

export type Preview = { text: string; latex: string | null; error?: string };
/** vars: the expression spec's variable names (read as plain symbols, as in the check). */
export type RequestPreview = (type: ExerciseAnswerType, text: string, vars?: string[]) => Promise<{ latex: string | null; error?: string }>;

function Tex({ latex }: { latex: string }) {
	const html = katex.renderToString(latex, { throwOnError: false, displayMode: false, macros: katexMacros() });
	return <span className="tex" dangerouslySetInnerHTML={{ __html: html }} />;
}

/** A given answer after answering (L8): LaTeX via KaTeX ("dne" = existerar ej), text parts as Markdown. */
export function GivenAnswer({ type, answer }: { type: ExerciseAnswerType | undefined; answer: string }) {
	if (type === "text") return <Markdown text={answer} />;
	return <Tex latex={answer.trim() === DNE ? DNE_LATEX : answer} />;
}

/** Placeholders: LaTeX for the math fields, plain text for the text field (a MathEditor). */
const PLACEHOLDER: Record<ExerciseAnswerType, string> = {
	expression: String.raw`\text{t.ex. }\frac{x^2}{2}+\sqrt{x}`,
	ode: String.raw`\text{t.ex. }C_1e^x+C_2e^{-x}`,
	tuple: String.raw`\text{t.ex. }(1,-2)`,
	set: String.raw`\text{t.ex. }\lbrace-1,3\rbrace`,
	limit: String.raw`\text{t.ex. }\frac{1}{2}\text{, }\infty\text{ eller }-\infty`,
	interval: String.raw`\text{t.ex. }[-1,1)\cup(2,\infty)`,
	text: "Ditt svar",
};

/** A part's field is ready to send: empty (= vet inte for that part), text, or a successful preview. */
export function partReady(type: ExerciseAnswerType, text: string, preview: Preview | undefined): boolean {
	const t = text.trim();
	if (!t || type === "text") return true;
	return !!preview && preview.text === t && !preview.error;
}

/**
 * One answer field: optional label, MathLive field (LaTeX; a MathEditor with `$…$` math for text), "Existerar ej" for limit (L6: the
 * value "dne", shown as \text{existerar ej}), debounced live preview of SymPy's interpretation ("Tolkat som:").
 */
export function AnswerField({
	label,
	type,
	vars,
	text,
	onText,
	preview,
	onPreview,
	onEnter,
	inputRef,
	autoFocus,
	requestPreview,
}: {
	label: string | null;
	type: ExerciseAnswerType;
	vars: string[] | undefined;
	text: string;
	onText: (t: string) => void;
	preview: Preview | undefined;
	onPreview: (p: Preview | undefined) => void;
	onEnter: () => void;
	inputRef: (el: { focus(): void } | null) => void;
	autoFocus: boolean;
	requestPreview: RequestPreview;
}) {
	const isText = type === "text";
	const latestText = useRef(text);
	latestText.current = text;
	const setPreview = useRef(onPreview);
	setPreview.current = onPreview;
	const trimmed = text.trim();
	/** A string key so a new array with the same names doesn't re-request the preview. */
	const varsKey = vars?.join(",") ?? "";

	// Debounced live preview.
	useEffect(() => {
		if (isText) return;
		const t = text.trim();
		if (!t) {
			setPreview.current(undefined);
			return;
		}
		const timer = window.setTimeout(() => {
			void requestPreview(type, t, varsKey ? varsKey.split(",") : undefined).then((r) => {
				if (latestText.current.trim() === t) setPreview.current({ text: t, latex: r.latex, error: r.error });
			});
		}, PREVIEW_DEBOUNCE_MS);
		return () => window.clearTimeout(timer);
	}, [text, isText, type, varsKey, requestPreview]);

	return (
		<div className="exercise-part">
			{label !== null && (
				<div className="exercise-part-label">
					<Markdown text={label} />
				</div>
			)}
			<div className="exercise-input">
				{isText ? (
					<MathEditor editorRef={inputRef} value={text} setValue={onText} placeholder={PLACEHOLDER.text} minRows={2} maxRows={10} autoFocus={autoFocus} />
				) : (
					<MathField
						fieldRef={inputRef}
						value={trimmed === DNE ? DNE_LATEX : text}
						onChange={onText}
						onEnter={onEnter}
						placeholder={PLACEHOLDER[type]}
						autoFocus={autoFocus}
						replaceOnType={trimmed === DNE}
					/>
				)}
				{type === "limit" && (
					<button className={`chip ${trimmed === DNE ? "active" : ""}`} onClick={() => onText(DNE)}>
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
							<>
								<span className="muted small">Tolkat som: </span>
								<Tex latex={preview.latex} />
							</>
						) : null
					) : (
						<span className="muted small">…</span>
					)}
				</div>
			)}
		</div>
	);
}

const checkedBy = (c: ExerciseResultPart["checked_by"]) => (c === "sympy" ? "SymPy" : "AI");

/** One part's row after answering (multi-part cards): label, answer, ✓/✗/Rättas…, who checked, key, note. */
function PartResult({ p, type, keyHidden }: { p: ExerciseResultPart; type: ExerciseAnswerType | undefined; keyHidden?: boolean }) {
	const mark =
		p.status === "correct"
			? { text: "✓", cls: "right" }
			: p.status === "incorrect"
				? { text: "✗", cls: "wrong" }
				: p.status === "pending"
					? { text: "Rättas…", cls: "pending" }
					: undefined;
	return (
		<div className="exercise-part-result">
			<div className="exercise-part-head">
				{p.label !== null && (
					<div className="exercise-part-label">
						<Markdown text={p.label} />
					</div>
				)}
				{p.answer !== null ? <GivenAnswer type={type} answer={p.answer} /> : <span className="muted">vet inte</span>}
				{mark && <span className={`mcq-verdict ${mark.cls}`}>{mark.text}</span>}
				{p.checked_by && <span className="muted small">rättad av {checkedBy(p.checked_by)}</span>}
			</div>
			{!keyHidden && (
				<div className="exercise-key">
					<span className="muted">Svar: </span>
					<Markdown text={p.answer_display} />
				</div>
			)}
			{p.note && <div className="muted small">{p.note}</div>}
		</div>
	);
}

/**
 * Teacher exercise card. Open: problem, 1+ calculator-style answer fields (each with a live SymPy
 * preview), Thoughtbox, Svara, Vet inte. Empty fields = "vet inte" for that part. Keys: Enter in a field
 * = next field, in the last field (or outside a field) = Svara. After answering: Rätt / Delvis rätt / Fel
 * (or "Rättas…" until the Teacher judges), each part's answer and key, and "Visa lösning". keyHidden: the keys and
 * the solution wait for the feedback (Archive/conversation-flow-plan.md); the verdict and the answers show.
 */
export function ExerciseCard({
	part,
	onAnswer,
	requestPreview,
	keyHidden,
}: {
	part: ExercisePart;
	onAnswer: (id: string, answer: ExerciseAnswer) => void;
	requestPreview: RequestPreview;
	keyHidden?: boolean;
}) {
	const n = part.parts.length;
	const open = part.status === "open";
	/** Unsent input from before (drafts.ts), read once while the card is open. */
	const [draft] = useState(() => (open ? getDraft<ExerciseDraft>(part.id) : undefined));
	const [texts, setTexts] = useState<string[]>(() =>
		part.parts.map((_, i) => (Array.isArray(draft?.texts) && typeof draft.texts[i] === "string" ? draft.texts[i] : "")),
	);
	const [previews, setPreviews] = useState<(Preview | undefined)[]>(() => part.parts.map(() => undefined));
	const [showSolution, setShowSolution] = useState(false);
	const [showThoughts, setShowThoughts] = useState(false);
	const fields = useRef<({ focus(): void } | null)[]>([]);
	const tb = useThoughtbox(part.id, typeof draft?.thoughts === "string" ? draft.thoughts : "");
	const statusRef = useRef(part.status);
	statusRef.current = part.status;
	useDraft(part.id, open, { texts, thoughts: tb.value } satisfies ExerciseDraft, texts.every((t) => !t.trim()) && !tb.value.trim());

	const setText = (i: number, t: string) => setTexts((xs) => xs.map((x, j) => (j === i ? t : x)));
	const setPreview = (i: number, p: Preview | undefined) => setPreviews((xs) => xs.map((x, j) => (j === i ? p : x)));

	const anyFilled = texts.some((t) => t.trim().length > 0);
	const allReady = part.parts.every((p, i) => partReady(p.answer_type, texts[i] ?? "", previews[i]));
	const canSubmit = open && anyFilled && allReady;

	const answer = (a: Omit<ExerciseAnswer, "thoughts">) => {
		if (statusRef.current !== "open") return;
		onAnswer(part.id, { ...a, thoughts: thoughtsOf(tb) });
	};
	const submit = () => {
		if (!canSubmit) return;
		answer({ answers: texts.map((t) => t.trim() || null) });
	};
	const dontKnow = () => open && answer({ answers: null });
	const enterIn = (i: number) => {
		if (i < n - 1) fields.current[i + 1]?.focus();
		else submit();
	};

	useEffect(() => {
		if (!open) return;
		const onKey = (ev: KeyboardEvent) => {
			if (ev.isComposing || ev.ctrlKey || ev.metaKey || ev.altKey || typingInField()) return;
			if (ev.key === "Enter") {
				ev.preventDefault();
				submit();
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	});

	const r = part.result;
	const a = part.answer;
	const single = r && r.parts.length === 1 ? r.parts[0] : undefined;
	let verdict: { text: string; cls: string } | undefined;
	if (r) {
		if (r.status === "correct") verdict = { text: "Rätt", cls: "right" };
		else if (r.status === "partial") verdict = { text: "Delvis rätt", cls: "partial" };
		else if (r.status === "incorrect") verdict = { text: "Fel", cls: "wrong" };
		else if (r.status === "dontknow") verdict = { text: "Vet inte", cls: "dontknow" };
		else verdict = { text: "Rättas…", cls: "pending" };
	}

	return (
		<div className={`mcq exercise exercise-${part.status}`}>
			<div className={`card-points${part.difficulty ? " with-difficulty" : ""}`} title="Poäng (som på tentan)">
				{part.difficulty && <DifficultyChip difficulty={part.difficulty} />}
				{fmtPoints(part.points)}
			</div>
			<div className="exercise-label muted small">Uppgift</div>
			<div className="mcq-question">
				<Markdown text={part.problem} />
			</div>

			{open && (
				<>
					{part.parts.map((p, i) => (
						<AnswerField
							key={i}
							label={p.label}
							type={p.answer_type}
							vars={p.vars}
							text={texts[i] ?? ""}
							onText={(t) => setText(i, t)}
							preview={previews[i]}
							onPreview={(pv) => setPreview(i, pv)}
							onEnter={() => enterIn(i)}
							inputRef={(el) => {
								fields.current[i] = el;
							}}
							autoFocus={i === 0}
							requestPreview={requestPreview}
						/>
					))}
					<Thoughtbox tb={tb} />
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
						<span className="muted"> · {r.item}</span>
						{single?.checked_by && <span className="muted"> · rättad av {checkedBy(single.checked_by)}</span>}
					</div>
					{single ? (
						<>
							{single.answer !== null && (
								<div className="exercise-given">
									<span className="muted">Ditt svar: </span>
									<GivenAnswer type={part.parts[0]?.answer_type} answer={single.answer} />
								</div>
							)}
							{single.note && <div className="muted small">{single.note}</div>}
							{!keyHidden && (
								<div className="exercise-key">
									<span className="muted">Svar: </span>
									<Markdown text={single.answer_display} />
								</div>
							)}
						</>
					) : (
						r.parts.map((p, i) => <PartResult key={i} p={p} type={part.parts[i]?.answer_type} keyHidden={keyHidden} />)
					)}
					{keyHidden ? (
						<div className="muted small key-waits">Facit visas efter återkopplingen.</div>
					) : (
						<button className="mcq-why-toggle" onClick={() => setShowSolution((s) => !s)}>
							{showSolution ? "Dölj lösning" : "Visa lösning"}
						</button>
					)}
					{showSolution && !keyHidden && (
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
