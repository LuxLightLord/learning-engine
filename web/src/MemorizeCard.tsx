import { useEffect, useRef, useState } from "react";
import type { ImageAttachment, MemorizeCardView, MemorizeCheckResult } from "../../server/src/protocol.ts";
import { AnswerField, GivenAnswer, partReady, type Preview, type RequestPreview } from "./ExerciseCard.tsx";
import { Markdown } from "./Markdown.tsx";
import { fmtPoints, typingInField } from "./McqCard.tsx";
import { PhotoDrop, type RequestPhoneToken, type SubscribePhone } from "./PhotoDrop.tsx";

/**
 * One Memorera card (Archive/memorera.md §2.2): three modes.
 * - self-graded: Visa svar (Space) → answer + Referens → Igen/Svårt/Bra/Lätt with the waits (keys 1–4);
 * - SymPy: answer field(s) with preview → Kontrollera (Enter) / Vet inte → Rätt! (Svårt/Bra/Lätt) or Fel (Igen +
 *   Jag hade rätt); undecided = all four;
 * - write: on paper; Visa svar, photos (file / paste / drop / 📱) and Lämna in för rättning (before or after Visa svar).
 *   While the Grader grades, the grade buttons are locked; its proposal is highlighted.
 */

export type Grade = 1 | 2 | 3 | 4;
export const GRADE_SV: Record<Grade, string> = { 1: "Igen", 2: "Svårt", 3: "Bra", 4: "Lätt" };

/** The Grader's hand-in of this card (from the chat's grade_card details). */
export type Grading =
	| { status: "none" }
	| { status: "grading" }
	| { status: "aborted" }
	| { status: "done"; proposal: Grade; verdict: string; points: number; max_points: number; graded_id: string };

export type ReviewExtra = { answer?: string | null; auto_result?: "correct" | "incorrect" | "undecided" | "overridden"; graded_problem_id?: string };

type Check = { result: MemorizeCheckResult["result"]; answers: (string | null)[]; overridden: boolean };

const pts = (n: number) => String(Math.round(n * 100) / 100).replace(".", ",");

export function MemorizeCard({
	card,
	grading,
	busy,
	onGrade,
	onSubmit,
	requestPreview,
	requestToken,
	subscribePhone,
}: {
	card: MemorizeCardView;
	grading: Grading;
	/** A review is being saved. */
	busy: boolean;
	onGrade: (rating: Grade, extra: ReviewExtra) => void;
	onSubmit: (images: ImageAttachment[]) => void;
	requestPreview: RequestPreview;
	requestToken: RequestPhoneToken;
	subscribePhone: SubscribePhone;
}) {
	const fields = card.check ?? [];
	const sympy = fields.length > 0;
	const [revealed, setRevealed] = useState(false);
	const [texts, setTexts] = useState<string[]>(() => fields.map(() => ""));
	const [previews, setPreviews] = useState<(Preview | undefined)[]>(() => fields.map(() => undefined));
	const [check, setCheck] = useState<Check | undefined>();
	const [checking, setChecking] = useState(false);
	const [checkError, setCheckError] = useState<string | undefined>();
	const [photos, setPhotos] = useState<ImageAttachment[]>([]);
	const [showRef, setShowRef] = useState(false);
	const inputs = useRef<({ focus(): void } | null)[]>([]);

	const handedIn = grading.status !== "none";
	const locked = grading.status === "grading";
	const showAnswer = sympy ? !!check : revealed || handedIn;

	/** Which grade buttons: SymPy result decides; else all four. */
	const grades: Grade[] = !showAnswer
		? []
		: sympy && check && !check.overridden && check.result === "incorrect"
			? [1]
			: sympy && check && (check.overridden || check.result === "correct")
				? [2, 3, 4]
				: [1, 2, 3, 4];
	const proposal = grading.status === "done" ? grading.proposal : undefined;

	const anyFilled = texts.some((t) => t.trim());
	const allReady = fields.every((f, i) => partReady(f.answer_type, texts[i] ?? "", previews[i]));

	const runCheck = async (dontKnow: boolean) => {
		if (checking || check) return;
		if (dontKnow) {
			setCheck({ result: "incorrect", answers: fields.map(() => null), overridden: false });
			return;
		}
		if (!anyFilled || !allReady) return;
		setChecking(true);
		setCheckError(undefined);
		const answers = texts.map((t) => t.trim() || null);
		try {
			const r = await fetch("/api/memorize/check", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ card_id: card.id, answers }),
			});
			const b = (await r.json()) as MemorizeCheckResult & { error?: string };
			if (!r.ok) throw new Error(b.error ?? `HTTP ${r.status}`);
			setCheck({ result: b.result, answers, overridden: false });
		} catch (err) {
			setCheckError((err as Error).message);
		} finally {
			setChecking(false);
		}
	};

	const grade = (g: Grade) => {
		if (busy || locked || !grades.includes(g)) return;
		const extra: ReviewExtra = {};
		if (sympy && check) {
			const typed = check.answers.filter((a): a is string => !!a);
			extra.answer = typed.length ? check.answers.map((a) => a ?? "–").join("; ") : null;
			extra.auto_result = check.overridden ? "overridden" : check.result;
		}
		if (grading.status === "done") extra.graded_problem_id = grading.graded_id;
		onGrade(g, extra);
	};

	// Keys: Space = Visa svar, 1–4 = grade, Enter (outside a field) = Kontrollera.
	useEffect(() => {
		const onKey = (ev: KeyboardEvent) => {
			if (ev.isComposing || ev.ctrlKey || ev.metaKey || ev.altKey || ev.repeat || typingInField()) return;
			if (ev.key === " " && !sympy && !showAnswer) {
				ev.preventDefault();
				setRevealed(true);
			} else if (/^[1-4]$/.test(ev.key) && showAnswer) {
				ev.preventDefault();
				grade(Number(ev.key) as Grade);
			} else if (ev.key === "Enter" && sympy && !check) {
				ev.preventDefault();
				void runCheck(false);
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	});

	const given = check?.answers.filter((a): a is string => !!a) ?? [];
	/** The typed answers rendered (L8), "; " between parts. */
	const givenView = (check?.answers ?? [])
		.flatMap((a, i) => (a ? [{ a, type: fields[i]?.answer_type }] : []))
		.map((x, k) => (
			<span key={k} className="given-answer">
				{k > 0 && "; "}
				<GivenAnswer type={x.type} answer={x.a} />
			</span>
		));

	return (
		<div className="mcq memorize-card">
			<div className="card-points" title="Poäng (som på tentan)">
				{fmtPoints(card.points)}
			</div>
			<div className="exercise-label muted small">{card.caption}</div>
			<div className="mcq-question memorize-prompt">
				<Markdown text={card.prompt} />
			</div>

			{card.write && !showAnswer && <div className="muted small">Skriv svaret för hand på papper som på tentan.</div>}

			{sympy && !check && (
				<>
					{fields.map((f, i) => (
						<AnswerField
							key={i}
							label={f.label}
							type={f.answer_type}
							vars={f.vars}
							text={texts[i] ?? ""}
							onText={(t) => setTexts((xs) => xs.map((x, j) => (j === i ? t : x)))}
							preview={previews[i]}
							onPreview={(p) => setPreviews((xs) => xs.map((x, j) => (j === i ? p : x)))}
							onEnter={() => (i < fields.length - 1 ? inputs.current[i + 1]?.focus() : void runCheck(false))}
							inputRef={(el) => {
								inputs.current[i] = el;
							}}
							autoFocus={i === 0}
							requestPreview={requestPreview}
						/>
					))}
					<div className="mcq-actions">
						<button className="send" disabled={checking || !anyFilled || !allReady} onClick={() => void runCheck(false)} title="Enter">
							{checking ? "…" : "Kontrollera"}
						</button>
						<button disabled={checking} onClick={() => void runCheck(true)}>
							Vet inte
						</button>
					</div>
					{checkError && <div className="preview-error small">{checkError}</div>}
				</>
			)}

			{!sympy && !showAnswer && (
				<div className="mcq-actions">
					<button className="send" onClick={() => setRevealed(true)} title="Mellanslag">
						Visa svar
					</button>
				</div>
			)}

			{sympy && check && (
				<div className="mcq-meta">
					{check.overridden ? (
						<span className="mcq-verdict right">Räknas som rätt</span>
					) : check.result === "correct" ? (
						<span className="mcq-verdict right">Rätt!</span>
					) : check.result === "incorrect" ? (
						<span className="mcq-verdict wrong">{given.length ? <>Fel — du skrev {givenView}</> : "Inget svar."}</span>
					) : (
						<span className="mcq-verdict dontknow">
							SymPy kunde inte avgöra {givenView}: bedöm själv.
						</span>
					)}
				</div>
			)}

			{showAnswer && (
				<div className="memorize-answer">
					<Markdown text={card.answer} />
					{card.reference && (
						<>
							<button className="mcq-why-toggle" onClick={() => setShowRef((s) => !s)}>
								{showRef ? "Dölj referens" : "Referens"}
							</button>
							{showRef && (
								<div className="mcq-why">
									<Markdown text={card.reference} />
								</div>
							)}
						</>
					)}
				</div>
			)}

			{card.write && grading.status === "none" && (
				<div className="memorize-handin">
					<PhotoDrop
						images={photos}
						onChange={(fn) => setPhotos(fn)}
						phone={{ kind: "memorize_card", card_id: card.id }}
						requestToken={requestToken}
						subscribePhone={subscribePhone}
					/>
					<button disabled={photos.length === 0} onClick={() => onSubmit(photos)} title="En ny Grader-chatt rättar fotot">
						Lämna in för rättning
					</button>
				</div>
			)}
			{grading.status === "grading" && <div className="mcq-verdict pending memorize-grading">Rättas…</div>}
			{grading.status === "aborted" && <div className="muted">Rättningen avbröts. Betygsätt kortet själv.</div>}
			{grading.status === "done" && (
				<div className="memorize-verdict">
					<span className="muted small">Gradern: </span>
					<Markdown text={grading.verdict} />
					<span className="muted small">
						{" "}
						{pts(grading.points)}/{pts(grading.max_points)} p · förslag: <strong>{GRADE_SV[grading.proposal]}</strong> (hela rättningen i chatten)
					</span>
				</div>
			)}

			{grades.length > 0 && (
				<div className="mcq-actions memorize-grades">
					{grades.map((g) => (
						<button
							key={g}
							className={`${(proposal ? proposal === g : g === 3 || grades.length === 1) ? "send" : ""} ${proposal === g ? "proposed" : ""}`}
							disabled={busy || locked}
							onClick={() => grade(g)}
							title={`Tangent ${g}`}
						>
							{GRADE_SV[g]} · {card.waits[g]}
						</button>
					))}
					{sympy && check && check.result === "incorrect" && !check.overridden && given.length > 0 && (
						<button disabled={busy} onClick={() => setCheck({ ...check, overridden: true })}>
							Jag hade rätt
						</button>
					)}
				</div>
			)}
		</div>
	);
}
