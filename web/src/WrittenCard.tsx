import { useState } from "react";
import type { ImageAttachment, WrittenAnswer, WrittenProblem } from "../../server/src/protocol.ts";
import { Markdown } from "./Markdown.tsx";
import { fmtPoints } from "./McqCard.tsx";
import { imgSrc, PhotoDrop, type RequestPhoneToken, type SubscribePhone } from "./PhotoDrop.tsx";
import type { WrittenPart } from "./useEngine.ts";

/** One exam problem as shown on the tenta card and the mock card: label, points, stem, parts, original text, figure. */
export function ProblemView({ p, index }: { p: WrittenProblem; index?: number }) {
	const [original, setOriginal] = useState(false);
	const [figure, setFigure] = useState(false);
	const hasOriginal = p.parts.some((x) => x.text_original);
	return (
		<div className="written-problem">
			<div className="written-head">
				<strong>{index !== undefined ? `Uppgift ${index}` : p.label}</strong>
				{index !== undefined && <span className="muted small"> · {p.label}</span>}
				<span className="muted small written-points">{fmtPoints(p.points)}</span>
			</div>
			{p.generated && <div className="muted small written-generated">Genererad uppgift (ingen tentauppgift): rättas mot Graderns egen lösning.</div>}
			{p.stem && <Markdown text={p.stem} />}
			{p.parts.map((x, i) => (
				<div key={i} className="written-part">
					{x.part && <strong>{x.part}) </strong>}
					<Markdown text={x.text} />
					{x.points !== null && p.parts.length > 1 && <span className="muted small">({fmtPoints(x.points)})</span>}
					{original && x.text_original && (
						<div className="mcq-why">
							<Markdown text={x.text_original} />
						</div>
					)}
				</div>
			))}
			<div className="written-toggles">
				{hasOriginal && (
					<button type="button" className="mcq-why-toggle" onClick={() => setOriginal((o) => !o)}>
						{original ? "Dölj originaltext" : "Originaltext"}
					</button>
				)}
				{p.figure && (
					<button type="button" className="mcq-why-toggle" onClick={() => setFigure((f) => !f)}>
						{figure ? "Dölj figur" : "Visa figur"}
					</button>
				)}
			</div>
			{figure && p.figure && <img className="written-figure" src={`/api/exam-page?exam_id=${p.figure.exam_id}&page=${p.figure.page}`} alt="Figur (tentasidan)" />}
		</div>
	);
}

/**
 * The Grader's tenta card (ask_written): 1–2 problems, each with its own photo area (file, drop, paste, 📱 QR)
 * and Vet inte; Lämna in when every problem has photos or Vet inte. No timer (G17).
 */
export function WrittenCard({
	part,
	onAnswer,
	requestToken,
	subscribePhone,
}: {
	part: WrittenPart;
	onAnswer: (id: string, answer: WrittenAnswer) => void;
	requestToken: RequestPhoneToken;
	subscribePhone: SubscribePhone;
}) {
	const n = part.problems.length;
	const [photos, setPhotos] = useState<ImageAttachment[][]>(() => part.problems.map(() => []));
	const [dontKnow, setDontKnow] = useState<boolean[]>(() => part.problems.map(() => false));
	const open = part.status === "open";
	const ready = part.problems.every((_, i) => dontKnow[i] || (photos[i]?.length ?? 0) > 0);
	const submit = () => {
		if (!open || !ready) return;
		onAnswer(part.id, { problems: part.problems.map((_, i) => ({ images: dontKnow[i] ? null : photos[i]! })) });
	};
	const answer = part.answer;
	return (
		<div className={`mcq written written-${part.status}`}>
			<div className="exercise-label muted small">Tentauppgift{n > 1 ? "er" : ""} · lös på papper, fota och lämna in</div>
			{part.problems.map((p, i) => (
				<section key={i} className="written-section">
					<ProblemView p={p} index={n > 1 ? i + 1 : undefined} />
					{open ? (
						<>
							{!dontKnow[i] && (
								<PhotoDrop
									images={photos[i] ?? []}
									onChange={(fn) => setPhotos((cur) => cur.map((x, j) => (j === i ? fn(x) : x)))}
									phone={{ kind: "card", id: part.id, problem: i + 1 }}
									requestToken={requestToken}
									subscribePhone={subscribePhone}
								/>
							)}
							<label className="muted small written-dontknow">
								<input type="checkbox" checked={dontKnow[i] ?? false} onChange={(ev) => setDontKnow((cur) => cur.map((x, j) => (j === i ? ev.target.checked : x)))} /> Vet inte
							</label>
						</>
					) : answer ? (
						answer.problems[i]?.images ? (
							<div className="thumbs">
								{answer.problems[i]!.images!.map((img, k) => (
									<img key={k} src={imgSrc(img)} alt="" />
								))}
							</div>
						) : (
							<div className="muted">Vet inte</div>
						)
					) : null}
				</section>
			))}
			{open && (
				<div className="mcq-actions">
					<button className="send" disabled={!ready} onClick={submit}>
						Lämna in
					</button>
				</div>
			)}
			{part.status === "sent" && <div className="mcq-meta muted">Inlämnad · rättas…</div>}
			{part.status === "done" && <div className="mcq-meta muted">Inlämnad</div>}
			{part.status === "aborted" && <div className="mcq-meta muted">Avbruten (inget inlämnat)</div>}
		</div>
	);
}
