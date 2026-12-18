/**
 * The worked-example player (Archive/worked-examples-plan.md, a React port of the prototype in
 * E:\Learning\Sandbox\proto\worked-example\gen.mjs): subgoal steps in a list (chips when narrow), a board that fills up
 * step by step (earlier steps dimmed), colour pulses on \hl / \hlb, a Varför? box per step, Föregående / Nästa steg /
 * Spela upp / Visa allt, and ←/→ while the focus is in the block. The lines of the current step appear one by one
 * (CSS delays, ~0.9 s each), the Varför? box after them.
 * Pauses (Phase 2): a step with a pause locks Nästa steg (and the Varför? box) until it's answered or skipped. Förklara:
 * free text judged by the Teacher (feedback under the step); quick choice: marked at once, every option explained.
 */
import katex from "katex";
import { type CSSProperties, type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ExampleLine, ExamplePause, ExampleStepState } from "../../server/src/protocol.ts";
import { EXAMPLE_MACROS, exampleTrust } from "../../server/src/teaching/exampleTex.ts";
import { getDraft, useDraft } from "./drafts.ts";
import { Markdown } from "./Markdown.tsx";
import { MathEditor } from "./MathEditor.tsx";
import { katexMacros } from "./mathMacros.ts";
import type { ExamplePart } from "./useEngine.ts";

/** Spela upp: per line, before the next step, and the Varför? box's own time (as in the prototype). */
const LINE_MS = 900;
const STEP_PAUSE_MS = 2500;
const WHY_MS = 1500;
/** A sent pause answer keeps its buttons locked this long while waiting for the server's update (a refusal never sends one). */
const SENDING_MS = 5000;

const VERDICT: Record<NonNullable<ExampleStepState["verdict"]>, string> = { rätt: "Rätt.", delvis: "Delvis rätt.", fel: "Inte riktigt." };
const letter = (i: number) => String.fromCharCode(65 + i);

/** Display LaTeX of a board line (the app's macros + \hl / \hlb; errors as red text). */
function tex(latex: string): string {
	return katex.renderToString(latex, {
		displayMode: true,
		throwOnError: false,
		strict: false,
		trust: exampleTrust,
		macros: { ...katexMacros(), ...EXAMPLE_MACROS },
	});
}

function Tex({ latex }: { latex: string }) {
	const html = useMemo(() => tex(latex), [latex]);
	return <div className="ex-tex" dangerouslySetInnerHTML={{ __html: html }} />;
}

function Line({ line }: { line: ExampleLine }) {
	if (typeof line === "string") return <Tex latex={line} />;
	if ("note" in line)
		return (
			<div className="ex-note">
				<Markdown text={line.note} example />
			</div>
		);
	return (
		<div className="ex-cols">
			{line.cols.map((c, i) => (
				<div key={i}>{c.startsWith("!") ? <div className="ex-note"><Markdown text={c.slice(1)} example /></div> : <Tex latex={c} />}</div>
			))}
		</div>
	);
}

/** Typing in a field inside the block doesn't move the player. */
const inField = (t: EventTarget | null) => t instanceof HTMLElement && !!t.closest("input, textarea, select, [contenteditable='true'], .math-editor-content");

/** The pause is done (judged, skipped or chosen); closed: an earlier session's example (can't be answered). */
const isResolved = (s: ExampleStepState | undefined) => !!s && (s.verdict !== undefined || !!s.skipped || s.choice !== undefined);

/** A step's pause box. */
function PauseBox({
	exampleId,
	step,
	pause,
	state,
	closed,
	onExplain,
	onEvent,
}: {
	exampleId: string;
	step: number;
	pause: ExamplePause;
	state: ExampleStepState;
	closed: boolean;
	onExplain?: (id: string, step: number, text: string) => void;
	onEvent?: (id: string, step: number, choice: number | undefined) => void;
}) {
	const done = isResolved(state);
	const open = !done && !state.pending && !closed;
	const draftKey = `${exampleId}#${step}`;
	/** The explanation survives leaving the chat (drafts.ts); a reopened pause starts from the sent text. */
	const [text, setText] = useState(() => {
		const d = getDraft<{ text: string }>(draftKey);
		return typeof d?.text === "string" ? d.text : (state.pause_answer ?? "");
	});
	useDraft(draftKey, open && pause.kind === "explain", { text }, !text.trim());
	const [sending, setSending] = useState(false);
	// The server's update (or the timeout after a refusal) unlocks.
	useEffect(() => setSending(false), [state]);
	useEffect(() => {
		if (!sending) return;
		const t = window.setTimeout(() => setSending(false), SENDING_MS);
		return () => window.clearTimeout(t);
	}, [sending]);
	const act = (fn: () => void) => {
		if (sending) return;
		setSending(true);
		fn();
	};
	const send = () => {
		const t = text.trim();
		if (!t || !onExplain) return;
		act(() => onExplain(exampleId, step, t));
	};

	return (
		<div className="ex-pause">
			<div className="ex-pause-head">⏸ Paus</div>
			<Markdown text={pause.prompt} example />
			{pause.kind === "choice" ? (
				<>
					<div className="ex-opts">
						{pause.options.map((o, j) => {
							const cls = state.choice === undefined ? "" : o.correct ? "ok" : state.choice === j ? "bad" : "";
							return (
								<button key={j} className={`ex-opt ${cls}`} disabled={!open || sending || !onEvent} onClick={() => act(() => onEvent?.(exampleId, step, j))}>
									{letter(j)}. <Markdown text={o.text} example inline />
								</button>
							);
						})}
					</div>
					{state.choice !== undefined && (
						<>
							<div className={`ex-fb ${pause.options[state.choice]?.correct ? "ok" : "wrong"}`}>
								<b>{pause.options[state.choice]?.correct ? "Rätt!" : "Inte riktigt."}</b>
							</div>
							<div className="ex-all">
								{pause.options.map((o, j) => (
									<div key={j} className={`${o.correct ? "ok" : "bad"}${j === state.choice ? " mine" : ""}`}>
										<b>
											{letter(j)} {o.correct ? "✓" : "✗"}
										</b>{" "}
										<Markdown text={o.explanation} example inline />
									</div>
								))}
							</div>
						</>
					)}
				</>
			) : open ? (
				<>
					<div className="ex-editor">
						<MathEditor value={text} setValue={setText} onEnter={send} placeholder="Vad gör steget, och varför? ($ för matte)" minRows={2} disabled={sending} />
					</div>
					<div className="ex-pause-row">
						<button className="send" disabled={sending || !text.trim() || !onExplain} onClick={send}>
							Skicka förklaring
						</button>
					</div>
				</>
			) : (
				state.pause_answer !== undefined && (
					<>
						<div className="ex-mine">
							<span className="muted small">Du: </span>
							<Markdown text={state.pause_answer} example inline />
						</div>
						{state.pending === "queued" && <div className="ex-fb pending">Väntar på att Teachern blir klar…</div>}
						{state.pending === "reading" && <div className="ex-fb pending">Teachern läser din förklaring…</div>}
						{state.verdict && (
							<div className={`ex-fb ${state.verdict === "rätt" ? "ok" : state.verdict === "delvis" ? "partial" : "wrong"}`}>
								<b>{VERDICT[state.verdict]}</b> <Markdown text={state.feedback ?? ""} example inline />
							</div>
						)}
					</>
				)
			)}
			{open && (
				<div className="ex-pause-row">
					<button className="ex-skip" disabled={sending || !onEvent} onClick={() => act(() => onEvent?.(exampleId, step, undefined))}>
						Hoppa över
					</button>
				</div>
			)}
			{state.skipped && <div className="ex-fb">Överhoppad.</div>}
			{closed && !done && <div className="ex-fb">Inte besvarad.</div>}
		</div>
	);
}

/** Fråga om steget: the Q&A under the step and the question box (Phase 3). busy: a question of this example is being answered. */
function StepQuestions({
	exampleId,
	step,
	state,
	closed,
	busy,
	onQuestion,
}: {
	exampleId: string;
	step: number;
	state: ExampleStepState;
	closed: boolean;
	busy: boolean;
	onQuestion?: (id: string, step: number, text: string) => void;
}) {
	const draftKey = `${exampleId}#q${step}`;
	const [text, setText] = useState(() => {
		const d = getDraft<{ text: string }>(draftKey);
		return typeof d?.text === "string" ? d.text : "";
	});
	const [open, setOpen] = useState(() => !!text);
	useDraft(draftKey, open, { text }, !text.trim());
	const [sending, setSending] = useState(false);
	const count = state.questions.length;
	// The server's update (the pending question) or the timeout after a refusal unlocks.
	useEffect(() => setSending(false), [count]);
	useEffect(() => {
		if (!sending) return;
		const t = window.setTimeout(() => setSending(false), SENDING_MS);
		return () => window.clearTimeout(t);
	}, [sending]);
	const send = () => {
		const t = text.trim();
		if (!t || busy || sending || !onQuestion) return;
		setSending(true);
		onQuestion(exampleId, step, t);
		setText("");
		setOpen(false);
	};
	return (
		<>
			{count > 0 && (
				<div className="ex-qa">
					{state.questions.map((x, i) => (
						<div key={i}>
							<div className="ex-q">
								<span className="muted small">Du: </span>
								<Markdown text={x.q} example inline />
							</div>
							{x.pending ? <div className="ex-a pending">Svarar…</div> : <div className="ex-a"><Markdown text={x.a} example /></div>}
						</div>
					))}
				</div>
			)}
			{!closed && onQuestion && (
				<div className="ex-ask">
					{open ? (
						<>
							<div className="ex-editor">
								<MathEditor value={text} setValue={setText} onEnter={send} placeholder="Vad undrar du om det här steget? ($ för matte)" autoFocus />
							</div>
							<div className="ex-pause-row">
								<button className="send" disabled={!text.trim() || busy || sending} onClick={send} title={busy ? "Väntar på svaret på din förra fråga" : undefined}>
									Skicka
								</button>
								<button className="ex-skip" onClick={() => setOpen(false)}>
									Avbryt
								</button>
							</div>
						</>
					) : (
						<button className="ex-ask-open" onClick={() => setOpen(true)}>
							💬 Fråga om steget
						</button>
					)}
				</div>
			)}
		</>
	);
}

export function ExamplePlayer({
	part: { view: part },
	animateFirst = false,
	closed = false,
	onExplain,
	onEvent,
	onQuestion,
}: {
	part: ExamplePart;
	animateFirst?: boolean;
	/** An earlier session's example: open pauses show "Inte besvarad" and don't lock. */
	closed?: boolean;
	onExplain?: (id: string, step: number, text: string) => void;
	onEvent?: (id: string, step: number, choice: number | undefined) => void;
	onQuestion?: (id: string, step: number, text: string) => void;
}) {
	const steps = part.steps;
	/** One question at a time per example. */
	const asking = part.state.some((s) => s.questions.some((q) => q.pending));
	const last = steps.length - 1;
	const stateOf = (i: number): ExampleStepState => part.state[i] ?? { questions: [] };
	/** Per step: free to pass (no pause, answered, skipped, or closed). */
	const passable = steps.map((s, i) => !s.pause || closed || isResolved(part.state[i]));
	/** The furthest step that can be shown: the first unanswered pause. */
	const firstLocked = passable.indexOf(false);
	const maxReach = firstLocked < 0 ? last : firstLocked;
	const [cur, setCur] = useState(0);
	/** Animate the current step's lines (Nästa steg, Spela upp); Visa allt / Föregående / a click show it at once. */
	const [animate, setAnimate] = useState(animateFirst);
	/** Bumped on every move: the current step remounts, so its CSS animations start again. */
	const [moves, setMoves] = useState(0);
	const [playing, setPlaying] = useState(false);
	const playTimer = useRef<number | undefined>(undefined);

	const go = useCallback(
		(i: number, anim: boolean) => {
			const to = Math.min(i, maxReach);
			if (to < 0 || to > last) return;
			setCur(to);
			setAnimate(anim);
			setMoves((m) => m + 1);
		},
		[last, maxReach],
	);
	const stop = useCallback(() => {
		window.clearTimeout(playTimer.current);
		setPlaying(false);
	}, []);
	useEffect(() => () => window.clearTimeout(playTimer.current), []);

	// Spela upp: the next step once the current one has had its time (lines + Varför? + a pause); stops at the end and
	// at an unanswered pause.
	const curPassable = passable[cur];
	useEffect(() => {
		if (!playing) return;
		if (cur >= last || !curPassable) {
			setPlaying(false);
			return;
		}
		const wait = WHY_MS + steps[cur]!.lines.length * LINE_MS + STEP_PAUSE_MS;
		playTimer.current = window.setTimeout(() => go(cur + 1, true), wait);
		return () => window.clearTimeout(playTimer.current);
	}, [playing, cur, last, steps, go, curPassable]);

	const play = () => {
		if (playing) return stop();
		if (cur >= last) go(0, true);
		else if (!curPassable) return;
		else go(cur + 1, true);
		setPlaying(true);
	};
	const next = () => {
		stop();
		if (curPassable) go(cur + 1, true);
	};
	const prev = () => {
		stop();
		go(cur - 1, false);
	};
	const onKey = (ev: KeyboardEvent) => {
		if (inField(ev.target)) return;
		if (ev.key === "ArrowRight") {
			ev.preventDefault();
			next();
		} else if (ev.key === "ArrowLeft") {
			ev.preventDefault();
			prev();
		}
	};

	return (
		<div className="example-wrap" data-example-id={part.id}>
			<div className="example" tabIndex={0} onKeyDown={onKey}>
				<div className="ex-title">
					<Markdown text={part.title} example inline />
				</div>
				<div className="ex-task">
					<Markdown text={part.task} example />
				</div>
				{part.columns && (
					<div className="ex-colh">
						{part.columns.map((c, i) => (
							<div key={i}>
								<Markdown text={c} example inline />
							</div>
						))}
					</div>
				)}
				<div className="ex-grid">
					<ol className="ex-goals">
						{steps.map((s, i) => (
							<li
								key={i}
								className={`${i < cur ? "done" : i === cur ? "cur" : ""}${i > maxReach ? " locked" : ""}`}
								onClick={() => {
									stop();
									go(i, false);
								}}
							>
								{i + 1}
								<span className="ex-goal-label">
									. <Markdown text={s.label} example inline />
								</span>
							</li>
						))}
					</ol>
					<div className="ex-board">
						{steps.slice(0, cur + 1).map((s, k) => {
							const current = k === cur;
							const anim = current && animate;
							return (
								<div
									key={current ? `cur-${moves}` : k}
									className={`ex-step ${current ? "cur" : "past"}${anim ? " anim" : ""}`}
									style={{ "--n": s.lines.length } as CSSProperties}
								>
									{s.section && (
										<div className="ex-sec">
											<Markdown text={s.section} example inline />
										</div>
									)}
									<div className="ex-lab">
										{k + 1}. <Markdown text={s.label} example inline />
									</div>
									{s.lines.map((l, j) => (
										<div key={j} className="ex-line" style={{ "--i": j } as CSSProperties}>
											<Line line={l} />
										</div>
									))}
									{s.pause && (
										<PauseBox exampleId={part.id} step={k + 1} pause={s.pause} state={stateOf(k)} closed={closed} onExplain={onExplain} onEvent={onEvent} />
									)}
									{passable[k] && (
										<div className="ex-why">
											<b>Varför?</b> <Markdown text={s.why} example inline />
										</div>
									)}
									{current && <StepQuestions exampleId={part.id} step={k + 1} state={stateOf(k)} closed={closed} busy={asking} onQuestion={onQuestion} />}
								</div>
							);
						})}
					</div>
				</div>
				<div className="ex-ctl">
					<button onClick={prev} disabled={cur <= 0}>
						◀ Föregående
					</button>
					<button className="send" onClick={next} disabled={cur >= last || !curPassable} title={curPassable ? undefined : "Svara på pausen eller tryck Hoppa över"}>
						Nästa steg ▶
					</button>
					<button onClick={play} disabled={!playing && cur < last && !curPassable}>
						{playing ? "⏸ Pausa" : "⏵ Spela upp"}
					</button>
					<button
						onClick={() => {
							stop();
							go(last, false);
						}}
					>
						Visa allt
					</button>
					<span className="ex-sp" />
					<span className="ex-cnt">
						Steg {cur + 1} / {steps.length}
					</span>
				</div>
			</div>
		</div>
	);
}
