/**
 * /playground: the worked-example player (Archive/worked-examples-plan.md) in its states, with made-up data from the
 * sandbox prototypes (E:\Learning\Sandbox\proto\worked-example\: konvradie, leibniz, likformig).
 */
import type { ExampleContent, ExampleStepState } from "../../../server/src/protocol.ts";
import type { ExamplePart } from "../useEngine.ts";

const fresh = (c: ExampleContent): ExampleStepState[] => c.steps.map(() => ({ questions: [] }));
const part = (id: string, item: string, c: ExampleContent, state = fresh(c)): ExamplePart => ({
	kind: "example",
	id,
	view: { id, tool_call_id: `${id}-call`, item, ...c, state },
});

const method: ExampleContent = {
	title: "Exempel: konvergensradie",
	task: "Bestäm konvergensintervallet för $\\displaystyle\\sum_{k=1}^{\\infty}\\frac{x^k}{k\\,3^k}$.",
	kind: "method",
	steps: [
		{
			label: "Bilda kvoten",
			lines: ["\\left|\\frac{\\hl{x^{k+1}}/\\big(\\hlb{(k+1)\\,3^{k+1}}\\big)}{\\hl{x^{k}}/\\big(\\hlb{k\\,3^{k}}\\big)}\\right|=\\hl{|x|}\\cdot\\hlb{\\frac{k}{3(k+1)}}"],
			why: "Kvotkriteriet jämför en term med nästa. Ta med $x^k$ i termen: då blir kvoten ett uttryck i $|x|$, och vi kan se för vilka $x$ den blir mindre än $1$.",
		},
		{
			label: "Gränsvärdet ger radien",
			lines: ["|x|\\cdot\\frac{k}{3(k+1)}\\;\\to\\;\\hl{\\frac{|x|}{3}}\\quad(k\\to\\infty)", "\\hl{\\frac{|x|}{3}}<1\\iff |x|<3\\qquad\\Rightarrow\\qquad \\hlb{R=3}"],
			why: "Gränsvärdet $<1$ ger (absolut) konvergens, $>1$ ger divergens. För $|x|=R$ blir gränsvärdet exakt $1$, och då säger kriteriet **ingenting**.",
		},
		{
			label: "Undersök ändpunkterna",
			lines: [
				"x=\\hl{3}:\\quad\\sum_{k=1}^{\\infty}\\frac{3^k}{k\\,3^k}=\\sum_{k=1}^{\\infty}\\frac{1}{k}\\quad\\text{divergent (harmoniska serien)}",
				"x=\\hlb{-3}:\\quad\\sum_{k=1}^{\\infty}\\frac{(-1)^k}{k}\\quad\\text{konvergent (Leibniz)}",
			],
			why: "Kvotkriteriet avgör inte $|x|=3$, så ändpunkterna testas för sig, med andra kriterier.",
		},
		{
			label: "Svara med intervallet",
			lines: ["\\text{Konvergensintervall: }\\ \\hlb{[}-3,\\,3\\hl{)}"],
			why: "Radien ger det öppna intervallet $(-3,3)$. Ändpunkterna avgör om parenteserna blir slutna.",
		},
	],
};

const theorem: ExampleContent = {
	title: "Exempel: Leibniz kriterium",
	task: "Avgör om $\\displaystyle\\sum_{k=2}^{\\infty}\\frac{(-1)^k}{\\ln k}$ konvergerar. Sedan: vad händer om ett villkor saknas?",
	kind: "theorem",
	steps: [
		{ label: "Skriv på Leibniz form", lines: ["\\sum_{k=2}^{\\infty}(-1)^k\\,\\hl{a_k},\\qquad \\hl{a_k=\\frac{1}{\\ln k}}"], why: "Villkoren kontrolleras på $a_k$, inte på hela termen med tecknet." },
		{ label: "Villkor 1: $a_k\\ge0$", lines: ["\\ln k>0\\ \\text{ för } k\\ge2\\quad\\Rightarrow\\quad a_k>0\\quad\\hl{\\checkmark}"], why: "Tecknet ska bara komma från $(-1)^k$." },
		{
			label: "Villkor 2: $a_k$ avtagande",
			lines: ["k<k+1\\;\\Rightarrow\\;\\ln k<\\ln(k+1)\\;\\Rightarrow\\;\\frac{1}{\\ln k}>\\frac{1}{\\ln(k+1)}\\quad\\hl{\\checkmark}"],
			why: "$\\ln$ är växande, så $1/\\ln$ är avtagande.",
		},
		{ label: "Villkor 3: $a_k\\to0$", lines: ["\\ln k\\to\\infty\\quad\\Rightarrow\\quad a_k\\to0\\quad\\hl{\\checkmark}"], why: "Nödvändigt för varje konvergent serie; med de andra två också **tillräckligt**." },
		{
			label: "Slutsats",
			lines: ["\\text{Alla tre villkor gäller}\\;\\Rightarrow\\;\\hlb{\\text{serien konvergerar}}", { note: "Men $1/\\ln k\\ge 1/k$, så serien är **inte** absolutkonvergent." }],
			why: "Leibniz ger konvergens, men inget om absolutkonvergens: serien är villkorligt konvergent.",
		},
		{
			section: "Varför behövs villkoren?",
			label: "Utan $a_k\\to0$",
			lines: ["\\sum_{k=1}^{\\infty}(-1)^k\\Big(1+\\frac1k\\Big):\\qquad a_k>0\\ \\checkmark,\\quad \\text{avtagande}\\ \\checkmark,\\quad \\hlb{a_k\\to1\\neq0}", "\\Rightarrow\\ \\text{divergent}"],
			why: "Delsummorna hoppar med steg nära $1$ och kan aldrig stabilisera sig.",
		},
		{
			label: "Utan avtagande",
			lines: [
				"a_k=\\begin{cases}1/k, & k\\text{ jämn}\\\\ 1/k^2, & k\\text{ udda}\\end{cases}\\qquad\\hlb{\\text{ej avtagande}}",
				"\\sum(-1)^ka_k=\\underbrace{\\sum_{k\\text{ jämn}}\\frac1k}_{=\\infty}-\\underbrace{\\sum_{k\\text{ udda}}\\frac1{k^2}}_{<\\infty}\\ \\Rightarrow\\ \\text{divergent}",
			],
			why: "De positiva termerna är mycket större än de negativa, så de tar inte ut varandra.",
		},
	],
};

const definition: ExampleContent = {
	title: "Exempel: likformig konvergens",
	task: "$f_n\\to f$ **likformigt** på $I$ om $\\displaystyle\\sup_{x\\in I}|f_n(x)-f(x)|\\to0$. Vi kontrollerar definitionen för två följder på $[0,1]$:",
	kind: "definition",
	columns: ["Exempel: $f_n(x)=x/n$", "Icke-exempel: $f_n(x)=x^n$"],
	steps: [
		{
			label: "Hitta gränsfunktionen $f$",
			lines: [{ cols: ["\\frac{x}{n}\\to\\hl{0}\\ \\text{ för varje }x", "x^n\\to\\hlb{\\begin{cases}0,&0\\le x<1\\\\1,&x=1\\end{cases}}"] }],
			why: "Först den punktvisa gränsen: håll $x$ fast och låt $n\\to\\infty$.",
		},
		{
			label: "Ta supremum över $I$",
			lines: [{ cols: ["\\sup_{[0,1]}\\frac xn=\\hl{\\frac1n}", "\\sup_{0\\le x<1}x^n=\\hlb{1}"] }, { cols: ["!Antas i $x=1$.", "!Antas aldrig, men nås godtyckligt nära när $x\\to1^-$."] }],
			why: "Supremum är det **största** avståndet någonstans på intervallet.",
		},
		{
			label: "Gå mot gränsen",
			lines: [{ cols: ["\\frac1n\\to0\\ \\Rightarrow\\ \\hl{\\text{likformig}}", "1\\not\\to0\\ \\Rightarrow\\ \\hlb{\\text{inte likformig}}"] }],
			why: "Båda konvergerar punktvis, men bara den vänstra likformigt.",
		},
	],
};

const choicePause = {
	kind: "choice" as const,
	prompt: "Varför måste ändpunkterna undersökas för sig?",
	options: [
		{ text: "Kvotkriteriet ger gränsvärdet exakt $1$ där, och då säger det ingenting.", correct: true, explanation: "Ja: för $|x|=R$ är gränsvärdet $1$, och kriteriet avgör inte det fallet." },
		{ text: "Serien divergerar alltid i ändpunkterna.", correct: false, explanation: "Nej: här konvergerar den i $x=-3$." },
		{ text: "Radien är bara en uppskattning.", correct: false, explanation: "Nej, $R=3$ är exakt; det är fallet $|x|=R$ som inte avgörs." },
	],
};
const explainPause = { kind: "explain" as const, prompt: "Förklara med egna ord: vad gör steget, och varför behövs det?" };
/** Two steps; the first has the pause, so its state is visible at once. */
const paused = (pause: typeof choicePause | typeof explainPause): ExampleContent => ({
	...method,
	steps: [{ ...method.steps[1]!, pause }, method.steps[2]!],
});
const st = (first: Partial<ExampleStepState>): ExampleStepState[] => [{ questions: [], ...first }, { questions: [] }];
const answer = "Gränsvärdet blir $|x|/3$ och det ska vara mindre än $1$, så $R=3$.";

export const exampleStates: { label: string; part: ExamplePart }[] = [
	{ label: "Metod (4 steg)", part: part("pg-ex-method", "Konvergensradie", method) },
	{ label: "Sats med sektion (motexempel)", part: part("pg-ex-theorem", "Leibniz kriterium", theorem) },
	{ label: "Definition: exempel och icke-exempel sida vid sida", part: part("pg-ex-definition", "Likformig konvergens", definition) },
];

/** The pause states (Phase 2). */
export const pauseStates: { label: string; part: ExamplePart; closed?: boolean }[] = [
	{ label: "Snabbval: öppet (Nästa steg låst)", part: part("pg-ex-choice-open", "Konvergensradie", paused(choicePause)) },
	{ label: "Snabbval: fel svar, alla alternativ förklarade", part: part("pg-ex-choice-wrong", "Konvergensradie", paused(choicePause), st({ choice: 1 })) },
	{ label: "Förklara: öppen", part: part("pg-ex-explain-open", "Konvergensradie", paused(explainPause)) },
	{ label: "Förklara: i kö (Teachern skriver fortfarande)", part: part("pg-ex-explain-queued", "Konvergensradie", paused(explainPause), st({ pause_answer: answer, pending: "queued" })) },
	{ label: "Förklara: Teachern läser", part: part("pg-ex-explain-reading", "Konvergensradie", paused(explainPause), st({ pause_answer: answer, pending: "reading" })) },
	{
		label: "Förklara: Delvis rätt + återkoppling",
		part: part(
			"pg-ex-explain-judged",
			"Konvergensradie",
			paused(explainPause),
			st({ pause_answer: answer, verdict: "delvis", feedback: "Rätt räknat. Men **varför** ger gränsvärdet $<1$ konvergens? Jämförelsen med en geometrisk serie saknas." }),
		),
	},
	{ label: "Överhoppad", part: part("pg-ex-skipped", "Konvergensradie", paused(explainPause), st({ skipped: true })) },
	{ label: "Tidigare sammanhang: stängd (Inte besvarad)", part: part("pg-ex-closed", "Konvergensradie", paused(choicePause)), closed: true },
];

/** Fråga om steget (Phase 3): answered questions, and one being answered. */
const qa = (pending: boolean): ExampleStepState[] => [
	{
		questions: [
			{ q: "Varför tar vi med $x^k$ i kvoten?", a: "För att kvoten då blir ett uttryck i $|x|$: gränsvärdet $\\frac{|x|}{3}$ visar direkt för vilka $x$ serien konvergerar." },
			pending ? { q: "Fungerar rotkriteriet också?", a: "", pending: true } : { q: "Fungerar rotkriteriet också?", a: "Ja: $\\sqrt[k]{|x|^k/(k3^k)}\\to|x|/3$, samma radie." },
		],
	},
	...method.steps.slice(1).map(() => ({ questions: [] })),
];
export const questionStates: { label: string; part: ExamplePart }[] = [
	{ label: "Fråga om steget: två besvarade frågor", part: part("pg-ex-qa", "Konvergensradie", method, qa(false)) },
	{ label: "Fråga om steget: en fråga besvaras (Svarar…, ny fråga låst)", part: part("pg-ex-qa-pending", "Konvergensradie", method, qa(true)) },
];
