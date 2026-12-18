/**
 * The worked-example player (Plans/worked-examples-plan.md, a React port of the prototype in
 * E:\Learning\Sandbox\proto\worked-example\gen.mjs): subgoal steps in a list (chips when narrow), a board that fills up
 * step by step (earlier steps dimmed), colour pulses on \hl / \hlb, a Varför? box per step, Föregående / Nästa steg /
 * Spela upp / Visa allt, and ←/→ while the focus is in the block. The lines of the current step appear one by one
 * (CSS delays, ~0.9 s each), the Varför? box after them.
 */
import katex from "katex";
import { type CSSProperties, type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ExampleLine } from "../../server/src/protocol.ts";
import { EXAMPLE_MACROS, exampleTrust } from "../../server/src/teaching/exampleTex.ts";
import { Markdown } from "./Markdown.tsx";
import { katexMacros } from "./mathMacros.ts";
import type { ExamplePart } from "./useEngine.ts";

/** Spela upp: per line, before the next step, and the Varför? box's own time (as in the prototype). */
const LINE_MS = 900;
const STEP_PAUSE_MS = 2500;
const WHY_MS = 1500;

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

export function ExamplePlayer({ part: { view: part }, animateFirst = false }: { part: ExamplePart; animateFirst?: boolean }) {
	const steps = part.steps;
	const last = steps.length - 1;
	const [cur, setCur] = useState(0);
	/** Animate the current step's lines (Nästa steg, Spela upp); Visa allt / Föregående / a click show it at once. */
	const [animate, setAnimate] = useState(animateFirst);
	/** Bumped on every move: the current step remounts, so its CSS animations start again. */
	const [moves, setMoves] = useState(0);
	const [playing, setPlaying] = useState(false);
	const playTimer = useRef<number | undefined>(undefined);

	const go = useCallback(
		(i: number, anim: boolean) => {
			if (i < 0 || i > last) return;
			setCur(i);
			setAnimate(anim);
			setMoves((m) => m + 1);
		},
		[last],
	);
	const stop = useCallback(() => {
		window.clearTimeout(playTimer.current);
		setPlaying(false);
	}, []);
	useEffect(() => () => window.clearTimeout(playTimer.current), []);

	// Spela upp: the next step once the current one has had its time (lines + Varför? + a pause); stops at the end.
	useEffect(() => {
		if (!playing) return;
		if (cur >= last) {
			setPlaying(false);
			return;
		}
		const wait = WHY_MS + steps[cur]!.lines.length * LINE_MS + STEP_PAUSE_MS;
		playTimer.current = window.setTimeout(() => go(cur + 1, true), wait);
		return () => window.clearTimeout(playTimer.current);
	}, [playing, cur, last, steps, go]);

	const play = () => {
		if (playing) return stop();
		if (cur >= last) go(0, true);
		else go(cur + 1, true);
		setPlaying(true);
	};
	const next = () => {
		stop();
		go(cur + 1, true);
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
								className={i < cur ? "done" : i === cur ? "cur" : ""}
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
									<div className="ex-why">
										<b>Varför?</b> <Markdown text={s.why} example inline />
									</div>
								</div>
							);
						})}
					</div>
				</div>
				<div className="ex-ctl">
					<button onClick={prev} disabled={cur <= 0}>
						◀ Föregående
					</button>
					<button className="send" onClick={next} disabled={cur >= last}>
						Nästa steg ▶
					</button>
					<button onClick={play}>{playing ? "⏸ Pausa" : "⏵ Spela upp"}</button>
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
