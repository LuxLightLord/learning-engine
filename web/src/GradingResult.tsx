import { useState } from "react";
import type { GradingResultData, GradingSummaryData, SessionSeed } from "../../server/src/protocol.ts";
import { Markdown } from "./Markdown.tsx";
import { fmtPoints } from "./McqCard.tsx";

/** The Grader's result card (grade_problem) and summary box (finish_grading). Archive/grader.md §2.1 / §4.2. */

const pts = (n: number) => String(Math.round(n * 100) / 100).replace(".", ",");

/** "1 h 32 min" */
export function fmtDuration(s: number): string {
	const m = Math.round(s / 60);
	return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`;
}

/**
 * Result card: points per part with comments, the total, feedback, unclear readings ("läste som …?"),
 * Visa transkription and Visa lösning. superseded: a later regrade replaced it (shown as one line).
 */
export function GradingResult({ data, superseded }: { data: GradingResultData; superseded: boolean }) {
	const [showT, setShowT] = useState(false);
	const [showS, setShowS] = useState(false);
	if (superseded) {
		return <div className="msg notice">↻ {data.title}: omrättad nedan</div>;
	}
	const full = data.points >= data.max_points;
	const none = data.points === 0;
	return (
		<div className="mcq grading-result">
			<div className="card-points">{fmtPoints(data.max_points)}</div>
			<div className="exercise-label muted small">Rättning{data.regraded ? " · omrättad" : ""}</div>
			<div className="grading-head">
				<strong>{data.title}</strong>
				<span className={`mcq-verdict ${full ? "right" : none ? "wrong" : "partial"}`}>
					{" "}
					{pts(data.points)}/{pts(data.max_points)} p
				</span>
			</div>
			{data.transcription === null && <div className="muted">Inget inlämnat</div>}
			<div className="grading-parts">
				{data.parts.map((p, i) => (
					<div key={i} className="exercise-part-result">
						<div className="exercise-part-head">
							{p.part && <strong>{p.part})</strong>}
							<span className={`mcq-verdict ${p.points >= p.max_points ? "right" : p.points === 0 ? "wrong" : "partial"}`}>
								{pts(p.points)}/{pts(p.max_points)} p
							</span>
						</div>
						<Markdown text={p.comment} />
					</div>
				))}
			</div>
			{data.feedback && (
				<div className="grading-feedback">
					<Markdown text={data.feedback} />
				</div>
			)}
			{data.unclear.length > 0 && (
				<div className="grading-unclear">
					<span className="muted small">Osäker läsning (invänd i chatten om det är fel):</span>
					<ul>
						{data.unclear.map((u, i) => (
							<li key={i}>
								<Markdown text={u} />
							</li>
						))}
					</ul>
				</div>
			)}
			{data.items.length > 0 && <div className="muted small">Items: {data.items.join(", ")}</div>}
			{data.transcription !== null && (
				<button className="mcq-why-toggle" onClick={() => setShowT((s) => !s)}>
					{showT ? "Dölj transkription" : "Visa transkription"}
				</button>
			)}{" "}
			{data.solution && (
				<button className="mcq-why-toggle" onClick={() => setShowS((s) => !s)}>
					{showS ? "Dölj lösning" : data.generated ? "Visa Graderns lösning" : "Visa lösning"}
				</button>
			)}
			{showT && data.transcription && (
				<div className="mcq-why">
					<Markdown text={data.transcription} />
				</div>
			)}
			{showS && data.solution && (
				<div className="mcq-why">
					<Markdown text={data.solution} />
				</div>
			)}
		</div>
	);
}

/** Summary box of finish_grading: total, grade estimate / time (mock), Tillbaka till Teachern (tenta check). */
export function GradingSummary({
	data,
	text,
	active,
	onSwitch,
}: {
	data: GradingSummaryData;
	text: string;
	active: boolean;
	onSwitch: (seed: SessionSeed) => void;
}) {
	const title = data.kind === "tenta_check" ? "Tentakontroll rättad" : data.kind === "mock" ? "Provtenta rättad" : "Rättning klar";
	return (
		<div className="msg report summary grading-summary">
			<div className="report-title">
				{title} · {pts(data.score)}/{pts(data.max_points)} p
				{data.grade_estimate ? ` · betyg (uppskattat): ${data.grade_estimate}` : ""}
			</div>
			{data.elapsed_s !== null && data.duration_s !== null && (
				<div className={`muted small ${data.elapsed_s > data.duration_s ? "overtime" : ""}`}>
					Tid: {fmtDuration(data.elapsed_s)} av {fmtDuration(data.duration_s)}
				</div>
			)}
			<Markdown text={text} />
			{data.kind === "tenta_check" && data.topic && (
				<button className="send summary-action" disabled={!active} onClick={() => onSwitch({ kind: "teach", subject: data.subject, topic: data.topic! })}>
					Tillbaka till Teachern
				</button>
			)}
		</div>
	);
}
