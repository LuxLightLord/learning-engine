/**
 * /playground (Archive/sandbox-plan.md step 4), sandbox only: the existing cards with made-up data in their states
 * (fixtures.ts), and the components promoted from prototypes (registry.ts, promoted: true). Answers go nowhere.
 */
import { useCallback, useEffect, useState } from "react";
import { ExerciseCard } from "../ExerciseCard.tsx";
import { FeedbackBlock } from "../FeedbackBlock.tsx";
import { GradingResult } from "../GradingResult.tsx";
import { McqCard } from "../McqCard.tsx";
import { MemorizeCard } from "../MemorizeCard.tsx";
import { PrototypeBoundary, PrototypeView } from "../PrototypeView.tsx";
import type { PrototypePart } from "../useEngine.ts";
import { useSandbox } from "../sandbox.tsx";
import { WrittenCard } from "../WrittenCard.tsx";
import { MockCard } from "../MockCard.tsx";
import { exerciseStates, feedbackStates, gradingStates, installMockStub, memorizeStates, mcqStates, mockStates, writtenStates } from "./fixtures.ts";
import { registry } from "./registry.ts";
import { ExamplePlayer } from "../ExamplePlayer.tsx";
import { exampleStates, pauseStates, questionStates } from "./exampleFixtures.ts";

const noop = () => undefined;
const fakePreview = async (_t: unknown, text: string) => ({ latex: text });
const noPhone = async () => ({ url: null, qr_svg: null, error: "Ingen mobiluppladdning i playground." });
const noSubscribe = () => noop;

/** A sample HTML prototype block (Archive/sandbox-fixes-plan.md Phase 1): the rules of README → Sandbox in use. */
const protoSample: PrototypePart = {
	kind: "prototype",
	id: "pg-proto-html",
	title: "Exempel",
	html: `<div class="pg-proto" tabindex="0" style="display:flex;flex-direction:column;gap:8px;outline:none">
	<div>Formel: <span id="formel"></span></div>
	<div style="display:flex;gap:6px"><button data-action="ledtråd" data-value="1">Visa ledtråd</button><button data-action="nivå">Svår</button></div>
	<form data-action="svar" style="display:flex;flex-direction:column;gap:6px">
		<label>Namn <input name="namn" value="Leo"></label>
		<math-editor name="svar" placeholder="Ditt svar (Ctrl+M eller $ för matte)" rows="2"></math-editor>
		<button type="submit">Skicka formuläret</button>
	</form>
	<math-editor name="fraga" placeholder="Fråga något…"></math-editor>
	<button data-action="fråga" data-value-from="fraga">Skicka frågan</button>
	<div class="muted">Klicka i blocket och tryck ←/→ (inte i ett textfält): <b id="count">0</b></div>
</div>
<script>
root.getElementById("formel").innerHTML = proto.tex("\\\\sum_{k=0}^{\\\\infty}\\\\frac{x^k}{k!}=e^x");
let n = 0;
proto.on(root, "keydown", (e) => {
	if (e.target.closest("math-editor, input, textarea")) return;
	if (e.key === "ArrowRight") n++;
	else if (e.key === "ArrowLeft") n--;
	else return;
	root.getElementById("count").textContent = String(n);
});
</script>`,
};

/** A prototype whose script throws: the error box. */
const protoCrash: PrototypePart = {
	kind: "prototype",
	id: "pg-proto-crash",
	title: "Skriptfel",
	html: `<p>Innehållet visas ändå.</p><script>root.querySelector("#finns-inte").textContent = "x";</script>`,
};

function Section({ title, children, wide }: { title: string; children: React.ReactNode; wide?: boolean }) {
	return (
		<section className="pg-section">
			<h2>{title}</h2>
			<div className={wide ? "pg-wide" : "pg-grid"}>{children}</div>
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
	const [toasts, setToasts] = useState<{ id: number; text: string }[]>([]);
	const protoAction = useCallback((text: string) => {
		const id = Date.now() + Math.random();
		setToasts((t) => [...t, { id, text }]);
		setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 5000);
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
			<Section title="ExamplePlayer (show_example)" wide>
				{exampleStates.map((s) => (
					<State key={s.part.id} label={`${s.label} · i en chattkolumn (blocket blir bredare än kolumnen; listan till vänster från 1000 px)`}>
						<div className="pg-chatpane">
							<div className="pg-column">
								<ExamplePlayer part={s.part} />
							</div>
						</div>
					</State>
				))}
			</Section>
			<Section title="ExamplePlayer: pauser">
				{pauseStates.map((s) => (
					<State key={s.part.id} label={s.label}>
						<div className="pg-chatpane">
						<ExamplePlayer part={s.part} closed={s.closed} onExplain={(_id, step, text) => protoAction(`Förklaring steg ${step}: ${text}`)} onEvent={(_id, step, c) => protoAction(c === undefined ? `Hoppa över steg ${step}` : `Snabbval steg ${step}: ${String.fromCharCode(65 + c)}`)} />
						</div>
					</State>
				))}
			</Section>
			<Section title="ExamplePlayer: Fråga om steget">
				{questionStates.map((s) => (
					<State key={s.part.id} label={s.label}>
						<div className="pg-chatpane">
							<ExamplePlayer part={s.part} onQuestion={(_id, step, text) => protoAction(`Fråga om steg ${step}: ${text}`)} />
						</div>
					</State>
				))}
			</Section>
			<Section title="Thoughtbox">
				<State label="Öppen">{registry.Thoughtbox!.render({})}</State>
				<State label="Låst">{registry.Thoughtbox!.render({ disabled: true })}</State>
			</Section>
			<Section title="Prototyp (HTML)">
				<State label="Knappar, formulär med matte, data-value-from, proto.tex, proto.on (handlingar visas som toast)">
					<PrototypeView part={protoSample} onAction={protoAction} />
				</State>
				<State label="Skriptfel">
					<PrototypeView part={protoCrash} onAction={protoAction} />
				</State>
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
			<div className="toasts">
				{toasts.map((t) => (
					<div key={t.id} className="toast" onClick={() => setToasts((x) => x.filter((y) => y.id !== t.id))}>
						{t.text}
					</div>
				))}
			</div>
		</div>
	);
}
