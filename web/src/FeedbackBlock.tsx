/**
 * give_feedback's box under a card (Archive/conversation-flow-plan.md 1.4; the look is variant B of the prototype on
 * branch exp/feedback-proto): heading Återkoppling, ↻ lines for changed judgements, the comment, and an optional
 * follow-up question with its own answer field (Svara / Hoppa över). The latest teaching box ends with Fortsätt.
 */
import { useState } from "react";
import { getDraft, useDraft } from "./drafts.ts";
import { Markdown } from "./Markdown.tsx";
import { MathEditor } from "./MathEditor.tsx";
import type { FeedbackPart } from "./useEngine.ts";

const CLOSED: Record<"skipped" | "next" | "aborted", string> = {
	skipped: "Överhoppad.",
	next: "Överhoppad (Nästa uppgift).",
	aborted: "Avbruten.",
};

export function FeedbackBlock({
	part,
	onAnswer,
	onContinue,
	continueActive,
}: {
	part: FeedbackPart;
	/** text null = Hoppa över. */
	onAnswer: (id: string, text: string | null) => void;
	/** Teaching boxes (continue_button): Fortsätt. Not shown without a handler. */
	onContinue?: () => void;
	continueActive?: boolean;
}) {
	const f = part.follow_up;
	const waiting = f?.state === "waiting";
	/** The follow-up answer survives leaving the chat (drafts.ts; key = the box id). */
	const [text, setText] = useState(() => {
		const d = waiting ? getDraft<{ text: string }>(part.id) : undefined;
		return typeof d?.text === "string" ? d.text : "";
	});
	useDraft(part.id, waiting, { text }, !text.trim());
	const busy = !!part.sent;
	const submit = () => {
		const t = text.trim();
		if (!t || busy) return;
		onAnswer(part.id, t);
	};
	return (
		<div className={`feedback${waiting ? "" : " closed"}`}>
			<div className="feedback-title">Återkoppling</div>
			{part.rejudge?.map((line, i) => (
				<div key={i} className="feedback-rejudge">
					<Markdown text={`↻ ${line}`} />
				</div>
			))}
			{part.comment && (
				<div className="feedback-comment">
					<Markdown text={part.comment} />
				</div>
			)}
			{f && (
				<div className="feedback-follow">
					<div className="feedback-follow-q">
						<Markdown text={f.question} />
					</div>
					{waiting && (
						<>
							<div className="feedback-editor">
								<MathEditor value={text} setValue={setText} onEnter={submit} placeholder="Ditt svar… ($ för matte)" disabled={busy} autoFocus />
							</div>
							<div className="feedback-follow-actions">
								<button className="send" disabled={busy || !text.trim()} onClick={submit}>
									Svara
								</button>
								<button disabled={busy} onClick={() => onAnswer(part.id, null)}>
									Hoppa över
								</button>
							</div>
						</>
					)}
					{f.state === "answered" && (
						<div className="feedback-follow-answer">
							<span className="muted small">Ditt svar: </span>
							<Markdown text={f.answer ?? ""} />
						</div>
					)}
					{(f.state === "skipped" || f.state === "next" || f.state === "aborted") && <div className="feedback-follow-closed">{CLOSED[f.state]}</div>}
				</div>
			)}
			{part.continue_button && onContinue && !waiting && (
				<div className="feedback-actions">
					<button className="send" disabled={!continueActive} onClick={onContinue}>
						Fortsätt
					</button>
				</div>
			)}
		</div>
	);
}
