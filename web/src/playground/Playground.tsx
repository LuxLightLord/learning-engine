/**
 * /playground (Plans/sandbox-plan.md step 4), sandbox only: the existing cards with made-up data in their states
 * (fixtures.ts), and the components promoted from prototypes (registry.ts, promoted: true). Answers go nowhere.
 */
import { useEffect } from "react";
import { ExerciseCard } from "../ExerciseCard.tsx";
import { FeedbackBlock } from "../FeedbackBlock.tsx";
import { GradingResult } from "../GradingResult.tsx";
import { McqCard } from "../McqCard.tsx";
import { MemorizeCard } from "../MemorizeCard.tsx";
import { PrototypeBoundary } from "../PrototypeView.tsx";
import { useSandbox } from "../sandbox.tsx";
import { WrittenCard } from "../WrittenCard.tsx";
import { MockCard } from "../MockCard.tsx";
import { exerciseStates, feedbackStates, gradingStates, installMockStub, memorizeStates, mcqStates, mockStates, writtenStates } from "./fixtures.ts";
import { registry } from "./registry.ts";

const noop = () => undefined;
const fakePreview = async (_t: unknown, text: string) => ({ latex: text });
const noPhone = async () => ({ url: null, qr_svg: null, error: "Ingen mobiluppladdning i playground." });
const noSubscribe = () => noop;

function Section({ title, children }: { title: string; children: React.ReactNode }) {
	return (
		<section className="pg-section">
			<h2>{title}</h2>
			<div className="pg-grid">{children}</div>
		</section>
	);
}

function State({ label, children }: { label: string; children: React.ReactNode }) {
	return (
		<div className="pg-state">
			<div className="pg-label">{label}</div>
			<PrototypeBoundary>{children}</PrototypeBoundary>
		</div>
	);
}

export function Playground() {
	const sandbox = useSandbox();
	useEffect(() => {
		document.title = "Playground · Learning Engine";
	}, []);
	if (sandbox === undefined) return <div className="pg">…</div>;
	if (!sandbox) return <div className="pg">Sidan finns inte (playground finns bara i sandlådan).</div>;
	installMockStub();
	const promoted = Object.entries(registry).filter(([, e]) => e.promoted);
	return (
		<div className="pg">
			<h1>Playground</h1>
			<p className="muted">Påhittad data, inget sparas. Komponenterna en puppet kan visa: {Object.keys(registry).join(", ")}.</p>
			<Section title="McqCard">
				{mcqStates.map((s) => (
					<State key={s.part.id} label={s.label}>
						<McqCard part={s.part} onAnswer={noop} />
					</State>
				))}
				<State label="Fel · facit väntar på återkopplingen">
					<McqCard part={{ ...mcqStates.find((x) => x.label === "Fel")!.part, id: "pg-mcq-held" }} onAnswer={noop} keyHidden />
				</State>
			</Section>
			<Section title="ExerciseCard">
				{exerciseStates.map((s) => (
					<State key={s.part.id} label={s.label}>
						<ExerciseCard part={s.part} onAnswer={noop} requestPreview={fakePreview} />
					</State>
				))}
				<State label="Delvis rätt · facit väntar på återkopplingen">
					<ExerciseCard part={{ ...exerciseStates.find((x) => x.label === "Delvis rätt")!.part, id: "pg-ex-held" }} onAnswer={noop} requestPreview={fakePreview} keyHidden />
				</State>
			</Section>
			<Section title="FeedbackBlock">
				{feedbackStates.map((s) => (
					<State key={s.parts[0]!.id} label={s.label}>
						{s.parts.map((p) => (
							<FeedbackBlock key={p.id} part={p} onAnswer={noop} onContinue={noop} continueActive />
						))}
					</State>
				))}
			</Section>
			<Section title="WrittenCard">
				{writtenStates.map((s) => (
					<State key={s.part.id} label={s.label}>
						<WrittenCard part={s.part} onAnswer={noop} requestToken={noPhone} subscribePhone={noSubscribe} />
					</State>
				))}
			</Section>
			<Section title="GradingResult">
				{gradingStates.map((s) => (
					<State key={s.data.graded_id} label={s.label}>
						<GradingResult data={s.data} superseded={false} />
					</State>
				))}
			</Section>
			<Section title="MemorizeCard">
				{memorizeStates.map((s) => (
					<State key={s.card.id} label={s.label}>
						<MemorizeCard
							card={s.card}
							grading={s.grading}
							busy={false}
							onGrade={noop}
							onSubmit={noop}
							requestPreview={fakePreview}
							requestToken={noPhone}
							subscribePhone={noSubscribe}
						/>
					</State>
				))}
			</Section>
			<Section title="MockCard">
				{mockStates.map((s) => (
					<State key={s.data.run_id} label={s.label}>
						<MockCard data={s.data} onSubmit={noop} requestToken={noPhone} subscribePhone={noSubscribe} />
					</State>
				))}
			</Section>
			<Section title="Thoughtbox">
				<State label="Öppen">{registry.Thoughtbox!.render({})}</State>
				<State label="Låst">{registry.Thoughtbox!.render({ disabled: true })}</State>
			</Section>
			<Section title="Promoverade komponenter (från prototyper)">
				{promoted.length === 0 ? (
					<div className="muted">Inga än.</div>
				) : (
					promoted.map(([name, e]) => (
						<State key={name} label={`${name}: ${e.description}`}>
							{e.render({})}
						</State>
					))
				)}
			</Section>
		</div>
	);
}
