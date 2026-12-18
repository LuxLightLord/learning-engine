/**
 * Components a puppet reply can show by name: { title, component, props } (Archive/sandbox-plan.md step 4).
 * The existing cards are here display-only (answers aren't sent anywhere); components promoted from prototypes are
 * added with promoted: true and get their own section on /playground.
 * No JSX in this file (registry.ts, as in the plan): createElement as h.
 */
import { createElement as h, type ReactNode } from "react";
import type { GradingResultData, MemorizeCardView, MockCardData, MockState } from "../../../server/src/protocol.ts";
import { ExerciseCard } from "../ExerciseCard.tsx";
import { GradingResult } from "../GradingResult.tsx";
import { McqCard } from "../McqCard.tsx";
import { type Grading, MemorizeCard } from "../MemorizeCard.tsx";
import { MockCard } from "../MockCard.tsx";
import { Thoughtbox, useThoughtbox } from "../Thoughtbox.tsx";
import type { ExercisePart, McqPart, WrittenPart } from "../useEngine.ts";
import { WrittenCard } from "../WrittenCard.tsx";
import { installMockStub, registerMockState } from "./fixtures.ts";

type Props = Record<string, unknown>;

export interface RegistryEntry {
	/** One line: what it is and its props. */
	description: string;
	/** Promoted from a prototype (own section on /playground). */
	promoted?: boolean;
	render: (props: Props) => ReactNode;
}

const noop = () => undefined;
/** Display only: SymPy previews just echo the typed LaTeX. */
const fakePreview = async (_t: unknown, text: string) => ({ latex: text });
const noPhone = async () => ({ url: null, qr_svg: null, error: "Ingen mobiluppladdning i playground." });
const noSubscribe = () => noop;

function ThoughtboxDemo({ disabled }: { disabled?: boolean }) {
	const tb = useThoughtbox("pg-thoughtbox");
	return h(Thoughtbox, { tb, disabled });
}

function MockDemo({ data, state }: { data: MockCardData; state?: Partial<MockState> }) {
	installMockStub();
	// Made-up runs only: the id gets the pg- prefix, so the stub (never the server) answers it.
	const runId = data.run_id?.startsWith("pg-") ? data.run_id : `pg-proto-${data.run_id ?? "mock"}`;
	registerMockState(runId, () => ({
		id: runId,
		status: "active",
		duration_s: 14400,
		elapsed_s: 0,
		timer_started_at: null,
		writing_ended_at: null,
		...state,
		now: new Date().toISOString(),
	}));
	return h(MockCard, { data: { ...data, run_id: runId }, onSubmit: noop, requestToken: noPhone, subscribePhone: noSubscribe });
}

export const registry: Record<string, RegistryEntry> = {
	McqCard: {
		description: "MCQ card. props: {question, options[], confidence, points, difficulty?, status: open|sent|done|aborted, answer?, result?}",
		render: (p) => h(McqCard, { part: { kind: "mcq", id: "proto-mcq", status: "open", ...p } as McqPart, onAnswer: noop }),
	},
	ExerciseCard: {
		description: "Exercise card. props: {problem, parts: [{label, answer_type}], points, difficulty?, status, answer?, result?}",
		render: (p) => h(ExerciseCard, { part: { kind: "exercise", id: "proto-ex", status: "open", ...p } as ExercisePart, onAnswer: noop, requestPreview: fakePreview }),
	},
	WrittenCard: {
		description: "Tenta card (photos on paper). props: {run_id?, problems: WrittenProblem[], status, answer?}",
		render: (p) =>
			h(WrittenCard, {
				part: { kind: "written", id: "proto-w", run_id: "pg-run", status: "open", ...p } as WrittenPart,
				onAnswer: noop,
				requestToken: noPhone,
				subscribePhone: noSubscribe,
			}),
	},
	GradingResult: {
		description: "Grading result card. props: GradingResultData (+ superseded?)",
		render: (p) => h(GradingResult, { data: p as unknown as GradingResultData, superseded: p.superseded === true }),
	},
	MemorizeCard: {
		description: "Memorera card. props: {card: MemorizeCardView, grading?: {status: none|grading|aborted|done, …}}",
		render: (p) =>
			h(MemorizeCard, {
				key: String((p.card as MemorizeCardView | undefined)?.id ?? "card"),
				card: p.card as MemorizeCardView,
				grading: (p.grading as Grading | undefined) ?? { status: "none" },
				busy: false,
				onGrade: noop,
				onSubmit: noop,
				requestPreview: fakePreview,
				requestToken: noPhone,
				subscribePhone: noSubscribe,
			}),
	},
	MockCard: {
		description: "Mock exam card. props: {data: MockCardData, state?: Partial<MockState>} (made-up state, never the server's)",
		render: (p) => h(MockDemo, { data: p.data as MockCardData, state: p.state as Partial<MockState> | undefined }),
	},
	Thoughtbox: {
		description: "Thoughtbox (Tankar). props: {disabled?}",
		render: (p) => h(ThoughtboxDemo, { disabled: p.disabled === true }),
	},
	// Promoted components (from prototypes) go here with promoted: true.
};
