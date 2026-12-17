/**
 * Made-up data for /playground (Plans/sandbox-plan.md step 4): the existing cards in their states.
 * Nothing here is real; the MockCard's live state comes from a local fetch stub (mockStates, installMockStub).
 */
import type { GradingResultData, MemorizeCardView, MockCardData, MockState, WrittenProblem } from "../../../server/src/protocol.ts";
import type { Grading } from "../MemorizeCard.tsx";
import type { ExercisePart, McqPart, WrittenPart } from "../useEngine.ts";

// ---------- MCQ ----------

const mcqBase: Omit<McqPart, "id" | "status"> = {
	kind: "mcq",
	question: "Vad är derivatan av $f(x) = x^2 \\sin x$?",
	options: ["$2x \\sin x + x^2 \\cos x$", "$2x \\cos x$", "$x^2 \\cos x$", "$2x \\sin x - x^2 \\cos x$"],
	confidence: true,
	points: 1,
};
const mcqResult = { correct_index: 0, explanation: "Produktregeln: $(uv)' = u'v + uv'$ med $u = x^2$, $v = \\sin x$.", item: "Produktregeln", level: 3 as const };

export const mcqStates: { label: string; part: McqPart }[] = [
	{ label: "Öppen", part: { ...mcqBase, id: "pg-mcq-open", status: "open" } },
	{ label: "Besvarad (väntar på resultat)", part: { ...mcqBase, id: "pg-mcq-sent", status: "sent", answer: { answer_index: 0, confidence: 70, thoughts: null } } },
	{
		label: "Rätt",
		part: { ...mcqBase, id: "pg-mcq-right", status: "done", answer: { answer_index: 0, confidence: 80, thoughts: "Produktregeln, $u = x^2$." }, result: mcqResult },
	},
	{ label: "Fel", part: { ...mcqBase, id: "pg-mcq-wrong", status: "done", answer: { answer_index: 1, confidence: 60, thoughts: null }, result: mcqResult } },
	{ label: "Vet inte", part: { ...mcqBase, id: "pg-mcq-dontknow", status: "done", answer: { answer_index: null, confidence: null, thoughts: null }, result: mcqResult } },
	{ label: "Drill (nivåchip, utan säkerhet)", part: { ...mcqBase, id: "pg-mcq-drill", status: "open", confidence: false, difficulty: "hard", points: 2 } },
];

// ---------- exercise ----------

const exBase: Omit<ExercisePart, "id" | "status"> = {
	kind: "exercise",
	problem: "Bestäm $\\displaystyle \\lim_{x \\to 0} \\frac{\\sin 3x}{x}$ och lös $y' = 2y$, $y(0) = 1$.",
	parts: [
		{ label: "a", answer_type: "limit" },
		{ label: "b", answer_type: "ode" },
	],
	points: 3,
};
const exSolution = "a) $\\frac{\\sin 3x}{x} = 3 \\cdot \\frac{\\sin 3x}{3x} \\to 3$.\n\nb) $y = e^{2x}$.";

export const exerciseStates: { label: string; part: ExercisePart }[] = [
	{ label: "Öppen", part: { ...exBase, id: "pg-ex-open", status: "open" } },
	{
		label: "Rätt",
		part: {
			...exBase,
			id: "pg-ex-right",
			status: "done",
			answer: { answers: ["3", "y=e^{2x}"], thoughts: null },
			result: {
				status: "correct",
				parts: [
					{ label: "a", answer_display: "3", answer: "3", status: "correct", checked_by: "sympy", note: null },
					{ label: "b", answer_display: "y=e^{2x}", answer: "y=e^{2x}", status: "correct", checked_by: "sympy", note: null },
				],
				solution: exSolution,
				item: "Standardgränsvärden",
			},
		},
	},
	{
		label: "Delvis rätt",
		part: {
			...exBase,
			id: "pg-ex-partial",
			status: "done",
			answer: { answers: ["3", "y=e^{x}"], thoughts: "Separabel ekvation." },
			result: {
				status: "partial",
				parts: [
					{ label: "a", answer_display: "3", answer: "3", status: "correct", checked_by: "sympy", note: null },
					{ label: "b", answer_display: "y=e^{x}", answer: "y=e^{x}", status: "incorrect", checked_by: "sympy", note: "Uppfyller inte $y' = 2y$." },
				],
				solution: exSolution,
				item: "Standardgränsvärden",
			},
		},
	},
	{
		label: "Fel",
		part: {
			...exBase,
			id: "pg-ex-wrong",
			status: "done",
			answer: { answers: ["1", "y=2x"], thoughts: null },
			result: {
				status: "incorrect",
				parts: [
					{ label: "a", answer_display: "1", answer: "1", status: "incorrect", checked_by: "sympy", note: null },
					{ label: "b", answer_display: "y=2x", answer: "y=2x", status: "incorrect", checked_by: "sympy", note: null },
				],
				solution: exSolution,
				item: "Standardgränsvärden",
			},
		},
	},
	{
		label: "Vet inte",
		part: {
			...exBase,
			id: "pg-ex-dontknow",
			status: "done",
			answer: { answers: null, thoughts: null },
			result: {
				status: "dontknow",
				parts: [
					{ label: "a", answer_display: "", answer: null, status: "dontknow", checked_by: null, note: null },
					{ label: "b", answer_display: "", answer: null, status: "dontknow", checked_by: null, note: null },
				],
				solution: exSolution,
				item: "Standardgränsvärden",
			},
		},
	},
	{
		label: "Rättas… (AI bedömer)",
		part: {
			...exBase,
			id: "pg-ex-pending",
			status: "done",
			answer: { answers: ["3", "y=e^{2x}"], thoughts: null },
			result: {
				status: "pending",
				parts: [
					{ label: "a", answer_display: "3", answer: "3", status: "correct", checked_by: "sympy", note: null },
					{ label: "b", answer_display: "y=e^{2x}", answer: "y=e^{2x}", status: "pending", checked_by: null, note: null },
				],
				solution: exSolution,
				item: "Standardgränsvärden",
			},
		},
	},
];

// ---------- written (tenta card) ----------

const problems: WrittenProblem[] = [
	{
		exam_id: null,
		number: null,
		label: "Genererad uppgift",
		stem: "Låt $f(x) = x e^{-x}$.",
		parts: [
			{ part: "a", points: 2, text: "Bestäm alla lokala extrempunkter till $f$.", text_original: null },
			{ part: "b", points: 2, text: "Bestäm värdemängden för $f$ på $[0, \\infty)$.", text_original: null },
		],
		points: 4,
		generated: true,
		figure: null,
	},
];

export const writtenStates: { label: string; part: WrittenPart }[] = [
	{ label: "Öppen", part: { kind: "written", id: "pg-w-open", run_id: "pg-run", problems, status: "open" } },
	{ label: "Inlämnad", part: { kind: "written", id: "pg-w-sent", run_id: "pg-run", problems, status: "sent", answer: { problems: [{ images: [] }] } } },
	{ label: "Vet inte", part: { kind: "written", id: "pg-w-dk", run_id: "pg-run", problems, status: "sent", answer: { problems: [{ images: null }] } } },
];

// ---------- grading result ----------

const gradingBase: GradingResultData = {
	graded_id: "pg-g",
	run_id: "pg-run",
	kind: "tenta_check",
	title: "Genererad uppgift",
	points: 4,
	max_points: 4,
	parts: [
		{ part: "a", points: 2, max_points: 2, comment: "Korrekt derivata och teckenstudium." },
		{ part: "b", points: 2, max_points: 2, comment: "Rätt värdemängd $[0, 1/e]$." },
	],
	feedback: "Snyggt och fullständigt.",
	unclear: [],
	transcription: "$f'(x) = (1 - x)e^{-x}$, max i $x = 1$ …",
	solution: "$f'(x) = (1-x)e^{-x}$; lokalt max $f(1) = 1/e$. Värdemängd $[0, 1/e]$.",
	generated: true,
	items: ["Extrempunkter", "Värdemängd"],
	regraded: false,
};

export const gradingStates: { label: string; data: GradingResultData }[] = [
	{ label: "Full poäng", data: gradingBase },
	{
		label: "Delpoäng",
		data: {
			...gradingBase,
			graded_id: "pg-g2",
			points: 2.5,
			parts: [
				{ part: "a", points: 2, max_points: 2, comment: "Korrekt." },
				{ part: "b", points: 0.5, max_points: 2, comment: "Gränsvärdet mot oändligheten saknas." },
			],
			feedback: "Visa $\\lim_{x\\to\\infty} x e^{-x} = 0$.",
			unclear: ["Är det $e^{-x}$ eller $e^{x}$ på rad 3?"],
		},
	},
	{ label: "Inget inlämnat (Vet inte)", data: { ...gradingBase, graded_id: "pg-g3", points: 0, parts: gradingBase.parts.map((p) => ({ ...p, points: 0, comment: "" })), feedback: null, transcription: null } },
	{ label: "Omrättad", data: { ...gradingBase, graded_id: "pg-g4", regraded: true } },
];

// ---------- Memorera card ----------

const memoBase: MemorizeCardView = {
	id: "pg-card",
	kind: "definition",
	kind_sv: "Definition",
	caption: "Derivata · Derivatans definition · Kompendium s. 12 · nytt kort",
	prompt: "Definiera derivatan $f'(a)$.",
	answer: "$f'(a) = \\lim_{h \\to 0} \\frac{f(a+h) - f(a)}{h}$, om gränsvärdet existerar.",
	reference: "Kompendium, def. 3.1",
	source: "Kompendium s. 12",
	write: false,
	points: 1,
	isNew: true,
	check: null,
	waits: { 1: "1 min", 2: "6 min", 3: "10 min", 4: "4 d" },
	item: "Derivatans definition",
	topic: "Derivata",
	groups: [],
};

export const memorizeStates: { label: string; card: MemorizeCardView; grading: Grading }[] = [
	{ label: "Självbedömt", card: memoBase, grading: { status: "none" } },
	{
		label: "SymPy-fält",
		card: { ...memoBase, id: "pg-card-sympy", kind: "formula", kind_sv: "Formel", prompt: "Derivera $\\sin(x^2)$.", answer: "$2x\\cos(x^2)$", check: [{ label: null, answer_type: "expression", vars: ["x"] }] },
		grading: { status: "none" },
	},
	{ label: "Skrivs på papper", card: { ...memoBase, id: "pg-card-write", kind: "proof", kind_sv: "Bevis", prompt: "Bevisa produktregeln.", write: true, points: 3 }, grading: { status: "none" } },
	{ label: "Rättas…", card: { ...memoBase, id: "pg-card-grading", kind: "proof", kind_sv: "Bevis", prompt: "Bevisa produktregeln.", write: true, points: 3 }, grading: { status: "grading" } },
	{
		label: "Rättad (förslag Bra)",
		card: { ...memoBase, id: "pg-card-graded", kind: "proof", kind_sv: "Bevis", prompt: "Bevisa produktregeln.", write: true, points: 3 },
		grading: { status: "done", proposal: 3, verdict: "Nästan komplett, ett steg saknas.", points: 2.5, max_points: 3, graded_id: "pg-g" },
	},
];

// ---------- mock card (live state from a local stub) ----------

const mockData = (run_id: string): MockCardData => ({ run_id, subject: "TMA976", exam_label: "Tenta 2024-01-10", aids: "Inga hjälpmedel", problems });

const now = () => new Date().toISOString();
export const mockStates: { label: string; data: MockCardData; state: () => MockState }[] = [
	{ label: "Ej startad", data: mockData("pg-mock-active"), state: () => ({ id: "pg-mock-active", status: "active", duration_s: 14400, elapsed_s: 0, timer_started_at: null, writing_ended_at: null, now: now() }) },
	{
		label: "Skrivning pågår",
		data: mockData("pg-mock-writing"),
		state: () => ({ id: "pg-mock-writing", status: "writing", duration_s: 14400, elapsed_s: 3600, timer_started_at: now(), writing_ended_at: null, now: now() }),
	},
	{
		label: "Ladda upp",
		data: mockData("pg-mock-upload"),
		state: () => ({ id: "pg-mock-upload", status: "writing", duration_s: 14400, elapsed_s: 13000, timer_started_at: null, writing_ended_at: now(), now: now() }),
	},
	{ label: "Rättad", data: mockData("pg-mock-finished"), state: () => ({ id: "pg-mock-finished", status: "finished", duration_s: 14400, elapsed_s: 13000, timer_started_at: null, writing_ended_at: now(), now: now() }) },
];

/** Puppet / registry mocks register their own made-up state here (run id → state). */
const extraMockStates = new Map<string, () => MockState>();
export function registerMockState(runId: string, state: () => MockState): void {
	extraMockStates.set(runId, state);
}

let stubbed = false;
/** /api/mock/pg-* (made-up runs) are answered locally; every other request goes to the server unchanged. */
export function installMockStub(): void {
	if (stubbed) return;
	stubbed = true;
	const real = window.fetch.bind(window);
	window.fetch = (input, init) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		const m = /\/api\/mock\/(pg-[\w-]+)(\/timer)?$/.exec(new URL(url, location.href).pathname);
		if (m) {
			const st = mockStates.find((s) => s.data.run_id === m[1])?.state ?? extraMockStates.get(m[1]!);
			if (st) return Promise.resolve(new Response(JSON.stringify(st()), { headers: { "content-type": "application/json" } }));
		}
		return real(input, init);
	};
}
