import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent } from "react";
import type {
	DrillDifficulty,
	ExerciseAnswer,
	ExerciseAnswerType,
	GradingResultData,
	GradingSummaryData,
	ImageAttachment,
	McqAnswer,
	MockCardData,
	SessionSeed,
	WrittenAnswer,
} from "../../server/src/protocol.ts";
import { ChatsPanel } from "./ChatsPanel.tsx";
import { DIFFICULTY_SV, DifficultySelect, difficultyFromSv } from "./DrillPicker.tsx";
import { ExerciseCard } from "./ExerciseCard.tsx";
import { FeedbackBlock } from "./FeedbackBlock.tsx";
import { GradingResult, GradingSummary } from "./GradingResult.tsx";
import { IdleContext, MockCard } from "./MockCard.tsx";
import { QrButton, readImage, type RequestPhoneToken, type SubscribePhone } from "./PhotoDrop.tsx";
import { WrittenCard } from "./WrittenCard.tsx";
import { GraphPane } from "./GraphPane.tsx";
import { heldCards } from "./heldCards.ts";
import { MemorizePane } from "./MemorizePane.tsx";
import { JobsPanel, jobsBadge } from "./JobsPanel.tsx";
import { Markdown } from "./Markdown.tsx";
import { McqCard } from "./McqCard.tsx";
import { PauseBadge, PauseModal } from "./PauseModal.tsx";
import { MathEditor } from "./MathEditor.tsx";
import { PrototypeView } from "./PrototypeView.tsx";
import { useSandbox } from "./sandbox.tsx";
import { ExamplePlayer } from "./ExamplePlayer.tsx";
import { DRILL_AGENT, SHOW_EXAMPLE_TOOL, useEngine, type Attachment, type ChatItem, type Page, type Part } from "./useEngine.ts";

/** Tools whose successful result is shown as a visible summary box (end of a calibration / lesson). */
const CALIBRATION_SUMMARY_TOOL = "finish_calibration";
const TEACHING_SUMMARY_TOOL = "finish_teaching";
/** A Driller chat shows the drill bar once this call ended OK. */
const START_DRILL_TOOL = "start_drill";
/** The Teacher's item end: shown as the item-done box (Drilla / Nästa item). */
const COMPLETE_ITEM_TOOL = "complete_item";
/** start_teaching with details.tenta_ready: the Till tentan box (a resumed run whose items are all done). */
const START_TEACHING_TOOL = "start_teaching";
/** start_teaching / set_lesson_plan with details.active_item: the Teacher's Testa mig button (Archive/conversation-flow-plan.md 2.2). */
const SET_LESSON_PLAN_TOOL = "set_lesson_plan";
const TEACHER_AGENT = "Teacher";
/** Grader (Archive/grader.md): result card, mock card, summary box. */
const GRADE_TOOL = "grade_problem";
/** Memorera hand-in (Archive/memorera.md): the same result card; the card pane reads its details. */
const GRADE_CARD_TOOL = "grade_card";
const SHOW_MOCK_TOOL = "show_mock";
const FINISH_GRADING_TOOL = "finish_grading";
const NEXT_PROMPT = /^Nästa uppgift · nivå: (.+)$/;

/**
 * teaching: set when the drill was started from the Teacher (the bar gets "Tillbaka till Teachern").
 * levelKey: what the bar's level comes from (the start, a Nästa uppgift, or a feedback box's recommendation); a manual
 * choice in the bar holds until the key changes. recommended: the latest feedback's level + reason (shown under the bar).
 */
type DrillInfo = {
	id: string;
	items: string[];
	level: DrillDifficulty;
	levelKey: string;
	recommended?: { level: DrillDifficulty; reason: string };
	teaching?: { subject: string; topic: string };
};

/** complete_item details. next_label null = all plan items are done (Till tentan). */
type ItemDone = {
	run_id: string;
	subject: string;
	topic: string;
	item_id: string;
	item: string;
	drill: boolean;
	drill_reason: string;
	next_label: string | null;
};

/**
 * The chat's drill: the last start_drill call after the last divider (so it disappears when the chat
 * goes back to the Teacher) and the bar's level: the latest feedback box's recommendation after the latest
 * Nästa uppgift / start, else the level the agent was last told.
 */
function currentDrill(items: ChatItem[]): DrillInfo | undefined {
	let drill: DrillInfo | undefined;
	items.forEach((it, i) => {
		if (it.role === "divider") drill = undefined;
		else if (it.role === "assistant") {
			for (const p of it.parts) {
				if (p.kind === "feedback" && drill && p.next_difficulty) {
					drill = { ...drill, level: p.next_difficulty, levelKey: p.id, recommended: { level: p.next_difficulty, reason: p.reason ?? "" } };
				}
				if (p.kind !== "tool" || p.name !== START_DRILL_TOOL || p.status !== "ok") continue;
				const d = (p.details ?? {}) as { items?: string[]; difficulty?: DrillDifficulty; subject?: string; topic?: string; teaching_run_id?: string };
				drill = {
					id: p.id,
					items: d.items ?? [],
					level: d.difficulty ?? "medium",
					levelKey: p.id,
					...(d.teaching_run_id && d.subject && d.topic ? { teaching: { subject: d.subject, topic: d.topic } } : {}),
				};
			}
		} else if (it.role === "system" && drill) {
			const m = NEXT_PROMPT.exec(it.text);
			const level = m ? difficultyFromSv(m[1]!) : undefined;
			if (level) drill = { ...drill, level, levelKey: `${drill.id}#${i}`, recommended: undefined };
		}
	});
	return drill;
}

/**
 * Testa mig: after the last divider there is an OK start_teaching / set_lesson_plan with an active item, and no card
 * (MCQ / exercise) and no item end (complete_item) after it.
 */
function testMeReady(items: ChatItem[]): boolean {
	let ready = false;
	for (const it of items) {
		if (it.role === "divider") ready = false;
		if (it.role !== "assistant") continue;
		for (const p of it.parts) {
			if (p.kind === "mcq" || p.kind === "exercise") ready = false;
			else if (p.kind === "tool" && p.status === "ok") {
				if ((p.name === START_TEACHING_TOOL || p.name === SET_LESSON_PLAN_TOOL) && (p.details as { active_item?: unknown } | undefined)?.active_item) ready = true;
				else if (p.name === COMPLETE_ITEM_TOOL) ready = false;
			}
		}
	}
	return ready;
}

/**
 * Fortsätt: the latest feedback box of a teaching attempt (continue_button), if nothing card-like (a card, another
 * feedback box, an item-done box, a divider) comes after it. Index of its chat item and its id.
 */
function latestContinue(items: ChatItem[]): { index: number; id: string } | undefined {
	for (let i = items.length - 1; i >= 0; i--) {
		const it = items[i]!;
		if (it.role === "divider") return undefined;
		if (it.role !== "assistant") continue;
		for (let j = it.parts.length - 1; j >= 0; j--) {
			const p = it.parts[j]!;
			if (p.kind === "feedback") return p.continue_button ? { index: i, id: p.id } : undefined;
			if (p.kind === "mcq" || p.kind === "exercise" || p.kind === "written") return undefined;
			if (p.kind === "tool" && p.name === COMPLETE_ITEM_TOOL && p.status === "ok") return undefined;
		}
	}
	return undefined;
}

/** A feedback box's follow-up question is waiting for the answer (Nästa uppgift skips it). */
function followUpWaiting(items: ChatItem[]): boolean {
	return items.some((it) => it.role === "assistant" && it.parts.some((p) => p.kind === "feedback" && p.follow_up?.state === "waiting"));
}

/** start_teaching details when all items are done and no graded tenta check exists. */
type TentaReady = { tenta_ready: true; run_id: string; subject: string; topic: string };

interface ItemHandlers {
	onMcqAnswer: (id: string, answer: McqAnswer) => void;
	onExerciseAnswer: (id: string, answer: ExerciseAnswer) => void;
	onWrittenAnswer: (id: string, answer: WrittenAnswer) => void;
	/** A feedback box's follow-up: the answer, or null = Hoppa över. */
	onFollowUpAnswer: (id: string, text: string | null) => void;
	/** Teacher: Testa mig / Fortsätt. */
	onTeachNext: (action: "test" | "continue") => void;
	onMockSubmit: (runId: string, problems: { number: number; images: ImageAttachment[] }[], text: string) => void;
	requestPhoneToken: RequestPhoneToken;
	subscribePhone: SubscribePhone;
	requestPreview: (type: ExerciseAnswerType, text: string, vars?: string[]) => Promise<{ latex: string | null; error?: string }>;
	/** Seeded start from a summary box ("Fortsätt med Teachern"). */
	onSeed: (seed: SessionSeed) => void;
	/** Role switch within the chat from the item-done box (Drilla / Nästa item). */
	onSwitch: (seed: SessionSeed) => void;
	/** Sandbox: a click / form in an HTML prototype block, sent as a user prompt. */
	onPrototypeAction: (text: string) => void;
	/** The worked example that arrived live last: its first step animates. */
	liveExample?: string;
	/** Worked example pauses: the Förklara explanation; a quick choice (index) or Hoppa över (undefined). */
	onExampleExplain: (id: string, step: number, text: string) => void;
	onExampleEvent: (id: string, step: number, choice: number | undefined) => void;
	/** Fråga om steget. */
	onExampleQuestion: (id: string, step: number, text: string) => void;
}

/** Worked examples above the last divider (an earlier session): their open pauses are closed. Ids per chat item index. */
function closedExampleIds(items: ChatItem[]): Map<number, string> {
	const lastDivider = items.map((it) => it.role).lastIndexOf("divider");
	const out = new Map<number, string>();
	items.forEach((it, i) => {
		if (i > lastDivider || it.role !== "assistant") return;
		const ids = it.parts.flatMap((p) => (p.kind === "example" ? [p.id] : []));
		if (ids.length) out.set(i, ids.join(","));
	});
	return out;
}

const isTentaReady = (p: Part): boolean =>
	p.kind === "tool" && p.name === START_TEACHING_TOOL && p.status === "ok" && !!(p.details as Partial<TentaReady> | undefined)?.tenta_ready;
const isTentaSummary = (p: Part): boolean =>
	p.kind === "tool" && p.name === FINISH_GRADING_TOOL && p.status === "ok" && (p.details as Partial<GradingSummaryData> | undefined)?.kind === "tenta_check";

/**
 * Index of the chat item holding the latest action box (item-done box, Till tentan box, tenta-check summary box)
 * and that box's tool call id: only its buttons are active.
 */
function latestActionBox(items: ChatItem[]): { index: number; id: string } | undefined {
	for (let i = items.length - 1; i >= 0; i--) {
		const it = items[i]!;
		if (it.role !== "assistant") continue;
		for (let j = it.parts.length - 1; j >= 0; j--) {
			const p = it.parts[j]!;
			if (p.kind !== "tool") continue;
			if ((p.name === COMPLETE_ITEM_TOOL && p.status === "ok" && p.details) || isTentaReady(p) || isTentaSummary(p)) return { index: i, id: p.id };
		}
	}
	return undefined;
}

/** Result cards replaced by a later regrade of the same graded problem: tool call ids per chat item index. */
function supersededGradings(items: ChatItem[]): Map<number, string> {
	const latest = new Map<string, string>();
	const where: { index: number; id: string; graded: string }[] = [];
	items.forEach((it, index) => {
		if (it.role !== "assistant") return;
		for (const p of it.parts) {
			if (p.kind !== "tool" || (p.name !== GRADE_TOOL && p.name !== GRADE_CARD_TOOL) || p.status !== "ok") continue;
			const graded = (p.details as Partial<GradingResultData> | undefined)?.graded_id;
			if (!graded) continue;
			latest.set(graded, p.id);
			where.push({ index, id: p.id, graded });
		}
	});
	const out = new Map<number, string>();
	for (const w of where) if (latest.get(w.graded) !== w.id) out.set(w.index, [out.get(w.index), w.id].filter(Boolean).join(","));
	return out;
}

/** A phone photo as a composer attachment (the composer keeps File objects). */
function photoFile(img: ImageAttachment, i: number): File {
	const bin = atob(img.data);
	const bytes = new Uint8Array(bin.length);
	for (let k = 0; k < bin.length; k++) bytes[k] = bin.charCodeAt(k);
	return new File([bytes], `mobil-${Date.now()}-${i}.jpg`, { type: img.mimeType });
}

const imgSrc = (i: ImageAttachment) => `data:${i.mimeType};base64,${i.data}`;

const SYNC_LABEL = { synced: "Vault synced", pending: "Vault: changes pending", syncing: "Vault syncing…", warning: "Vault sync warning" };

function ToolLine({ part }: { part: Extract<Part, { kind: "tool" }> }) {
	const icon = part.status === "running" ? "…" : part.status === "ok" ? "✓" : "✗";
	return (
		<details className={`tool tool-${part.status}`}>
			<summary>
				🔧 {part.name} {icon}
			</summary>
			<pre>{JSON.stringify(part.args, null, 2)}</pre>
			{part.result !== undefined && <pre>{part.result}</pre>}
		</details>
	);
}

/** Summary box of finish_calibration ("Kalibrering klar" + Fortsätt med Teachern) / finish_teaching ("Lektion klar" / "Lektion pausad"). */
function SummaryBox({ part, onSeed }: { part: Extract<Part, { kind: "tool" }>; onSeed: ItemHandlers["onSeed"] }) {
	const d = (part.details ?? {}) as { subject?: string; topic?: string; outcome?: "done" | "stopped" };
	const calibration = part.name === CALIBRATION_SUMMARY_TOOL;
	const title = calibration ? "Kalibrering klar" : d.outcome === "done" ? "Lektion klar" : "Lektion pausad";
	return (
		<div className={`msg report summary ${!calibration && d.outcome !== "done" ? "paused" : ""}`}>
			<div className="report-title">{title}</div>
			<Markdown text={part.result ?? ""} />
			{calibration && d.subject && d.topic && (
				<button className="send summary-action" onClick={() => onSeed({ kind: "teach", subject: d.subject!, topic: d.topic! })}>
					Fortsätt med Teachern
				</button>
			)}
		</div>
	);
}

/**
 * Item-done box of complete_item: "✓ <item> klar", the drill reason, [Drilla <item>] and [Nästa item: …] / [Till tentan].
 * The recommended button is primary. Buttons work only on the latest box and when idle (active).
 */
function ItemDoneBox({ part, active, onSwitch }: { part: Extract<Part, { kind: "tool" }>; active: boolean; onSwitch: ItemHandlers["onSwitch"] }) {
	const d = part.details as ItemDone;
	const drill = () => onSwitch({ kind: "drill", subject: d.subject, items: [d.item_id], difficulty: "easy", teaching_run_id: d.run_id });
	const next = () =>
		d.next_label
			? onSwitch({ kind: "teach", subject: d.subject, topic: d.topic })
			: onSwitch({ kind: "tenta", subject: d.subject, topic: d.topic, teaching_run_id: d.run_id });
	return (
		<div className="msg report summary item-done">
			<div className="report-title">✓ {d.item} klar</div>
			<div>{d.drill_reason}</div>
			<div className="item-done-actions">
				<button className={d.drill ? "send" : ""} disabled={!active} onClick={drill}>
					Drilla {d.item}
				</button>
				<button className={d.drill ? "" : "send"} disabled={!active} onClick={next}>
					{d.next_label ? `Nästa item: ${d.next_label}` : "Till tentan"}
				</button>
			</div>
		</div>
	);
}

/** start_teaching on a run whose items are all done and that has no graded tenta check: Till tentan. */
function TentaReadyBox({ part, active, onSwitch }: { part: Extract<Part, { kind: "tool" }>; active: boolean; onSwitch: ItemHandlers["onSwitch"] }) {
	const d = part.details as TentaReady;
	return (
		<div className="msg report summary item-done">
			<div className="report-title">Alla items klara · {d.topic}</div>
			<div>Nästa steg är tentakontrollen: Gradern väljer 1–2 tentauppgifter, du löser dem på papper och lämnar in foton.</div>
			<div className="item-done-actions">
				<button className="send" disabled={!active} onClick={() => onSwitch({ kind: "tenta", subject: d.subject, topic: d.topic, teaching_run_id: d.run_id })}>
					Till tentan
				</button>
			</div>
		</div>
	);
}

/**
 * Memoized: only items whose object (or handlers) changed re-render, not the whole history on each keystroke.
 * activeDone: the tool call id of the item-done box whose buttons are active (only passed to the item holding it).
 */
const Item = memo(function Item({
	item,
	h,
	activeDone,
	continueBox,
	superseded,
	held,
	closedExamples,
}: {
	/** Worked examples (comma-joined ids) from an earlier session: their pauses are closed. */
	closedExamples?: string;
	item: ChatItem;
	h: ItemHandlers;
	activeDone?: string;
	/** The feedback box that shows Fortsätt (only passed to the item holding it); enabled when idle. */
	continueBox?: { id: string; enabled: boolean };
	superseded?: string;
	/** Cards (comma-joined ids) whose key waits for the feedback. */
	held?: string;
}) {
	switch (item.role) {
		case "user":
			return (
				<div className="msg user">
					{item.images.length > 0 && (
						<div className="thumbs">
							{item.images.map((img, i) => (
								<img key={i} src={imgSrc(img)} alt="" />
							))}
						</div>
					)}
					{item.files.length > 0 && (
						<div className="chips">
							{item.files.map((f, i) => (
								<span key={i} className="chip">
									📄 {f}
								</span>
							))}
						</div>
					)}
					{item.text && <div className="user-text">{item.text}</div>}
				</div>
			);
		case "assistant":
			return (
				<div className="msg assistant">
					{item.parts.map((p, i) =>
						p.kind === "text" ? (
							<Markdown key={i} text={p.text} />
						) : p.kind === "prototype" ? (
							<PrototypeView key={i} part={p} onAction={h.onPrototypeAction} />
						) : p.kind === "example" ? (
							<ExamplePlayer
								key={p.id}
								part={p}
								animateFirst={h.liveExample === p.id}
								closed={!!closedExamples?.split(",").includes(p.id)}
								onExplain={h.onExampleExplain}
								onEvent={h.onExampleEvent}
								onQuestion={h.onExampleQuestion}
							/>
						) : p.kind === "tool" && p.name === SHOW_EXAMPLE_TOOL && p.status !== "error" ? (
							p.status === "running" ? (
								<div key={i} className="example-pending">
									Skriver exempel…
								</div>
							) : null
						) : p.kind === "thinking" ? (
							<details key={i} className="thinking">
								<summary>Thinking</summary>
								<div className="thinking-text">{p.text}</div>
							</details>
						) : p.kind === "mcq" ? (
							<McqCard key={i} part={p} onAnswer={h.onMcqAnswer} keyHidden={!!held?.split(",").includes(p.id)} />
						) : p.kind === "exercise" ? (
							<ExerciseCard key={i} part={p} onAnswer={h.onExerciseAnswer} requestPreview={h.requestPreview} keyHidden={!!held?.split(",").includes(p.id)} />
						) : p.kind === "feedback" ? (
							<FeedbackBlock
								key={i}
								part={p}
								onAnswer={h.onFollowUpAnswer}
								onContinue={continueBox?.id === p.id ? () => h.onTeachNext("continue") : undefined}
								continueActive={continueBox?.id === p.id && continueBox.enabled}
							/>
						) : p.kind === "written" ? (
							<WrittenCard key={i} part={p} onAnswer={h.onWrittenAnswer} requestToken={h.requestPhoneToken} subscribePhone={h.subscribePhone} />
						) : (p.name === GRADE_TOOL || p.name === GRADE_CARD_TOOL) && p.status === "ok" && p.details ? (
							<GradingResult key={i} data={p.details as GradingResultData} superseded={!!superseded?.split(",").includes(p.id)} />
						) : p.name === SHOW_MOCK_TOOL && p.status === "ok" && p.details ? (
							<MockCard key={i} data={p.details as MockCardData} onSubmit={h.onMockSubmit} requestToken={h.requestPhoneToken} subscribePhone={h.subscribePhone} />
						) : p.name === FINISH_GRADING_TOOL && p.status === "ok" && p.details ? (
							<GradingSummary key={i} data={p.details as GradingSummaryData} text={p.result ?? ""} active={activeDone === p.id} onSwitch={h.onSwitch} />
						) : isTentaReady(p) ? (
							<TentaReadyBox key={i} part={p} active={activeDone === p.id} onSwitch={h.onSwitch} />
						) : (p.name === CALIBRATION_SUMMARY_TOOL || p.name === TEACHING_SUMMARY_TOOL) && p.status === "ok" && p.result ? (
							<SummaryBox key={i} part={p} onSeed={h.onSeed} />
						) : p.name === COMPLETE_ITEM_TOOL && p.status === "ok" && p.details ? (
							<ItemDoneBox key={i} part={p} active={activeDone === p.id} onSwitch={h.onSwitch} />
						) : (
							<ToolLine key={i} part={p} />
						),
					)}
				</div>
			);
		case "error":
			return (
				<div className="msg error">
					<strong>{item.message}</strong>
					{item.problems && (
						<ul>
							{item.problems.map((p, i) => (
								<li key={i}>{p}</li>
							))}
						</ul>
					)}
				</div>
			);
		case "notice":
			return <div className="msg notice">{item.text}</div>;
		case "system":
			return <div className="msg system">▸ {item.text}</div>;
		case "divider":
			return (
				<div className="context-divider">
					<span>Nytt sammanhang: {item.label}</span>
				</div>
			);
		case "report":
			return (
				<div className="msg report">
					<div className="report-title">Importrapport · {item.subject}</div>
					<Markdown text={item.text} />
				</div>
			);
	}
});

const isImageFile = (f: File) => f.type.startsWith("image/");
const isPdfFile = (f: File) => f.type === "application/pdf" || /\.pdf$/i.test(f.name);

/** page "memorera" (/memorera): the card pane instead of the course graph, with its own chat (Archive/memorera.md §5.2). */
export function App({ page = "main" }: { page?: Page }) {
	const e = useEngine(page);
	const sandbox = useSandbox();
	const { items, running, connected, agent, agents, sync, send, abort } = e;
	const [text, setText] = useState("");
	const [attachments, setAttachments] = useState<Attachment[]>([]);
	const [dragging, setDragging] = useState(false);
	const [jobsOpen, setJobsOpen] = useState(false);
	const [chatsOpen, setChatsOpen] = useState(false);
	/** Bumped by the agent picker's "Driller": the graph pane opens the drill panel. */
	const [drillRequest, setDrillRequest] = useState(0);
	/** The drill bar's level choice, for the level source (DrillInfo.levelKey) it was made on. */
	const [barLevel, setBarLevel] = useState<{ id: string; level: DrillDifficulty } | undefined>();
	/** "Senare" was pressed for the current threshold crossing (client memory; reset when no longer over). */
	const [pauseDismissed, setPauseDismissed] = useState(false);
	const fileInput = useRef<HTMLInputElement>(null);
	const acceptsPdf = agent?.uploads === "material";

	// Chat scroll: follow new content only while pinned to the bottom (like a terminal).
	const scroller = useRef<HTMLElement>(null);
	const content = useRef<HTMLDivElement>(null);
	/** Follow mode: on while at the bottom, off once the user scrolls up. */
	const pinned = useRef(true);
	const lastTop = useRef(0);
	const [atBottom, setAtBottom] = useState(true);
	const isAtBottom = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight < 40;
	const scrollToBottom = useCallback((smooth: boolean) => {
		pinned.current = true;
		const el = scroller.current;
		if (el) el.scrollTo({ top: el.scrollHeight, behavior: smooth ? "smooth" : "auto" });
	}, []);
	const onChatScroll = () => {
		const el = scroller.current;
		if (!el) return;
		const bottomNow = isAtBottom(el);
		if (bottomNow) pinned.current = true;
		else if (el.scrollTop < lastTop.current - 1) pinned.current = false; // the user scrolled up
		lastTop.current = el.scrollTop;
		setAtBottom(bottomNow);
	};
	// A worked example arrived live while following (E6): scroll its top near the top of the view and stop following, so
	// the rest of the förklaring is written below without pulling the view away. Declared first: it runs before the follow.
	const exampleShown = e.exampleShown;
	useLayoutEffect(() => {
		const el = scroller.current;
		if (!el || !exampleShown || !pinned.current) return;
		const block = el.querySelector<HTMLElement>(`[data-example-id="${exampleShown.id}"]`);
		if (!block) return;
		pinned.current = false;
		el.scrollTop += block.getBoundingClientRect().top - el.getBoundingClientRect().top - 12;
		lastTop.current = el.scrollTop;
	}, [exampleShown]);
	useLayoutEffect(() => {
		const el = scroller.current;
		if (el && pinned.current) el.scrollTop = el.scrollHeight;
	}, [items, running]);
	// Content that grows after render (images, KaTeX, cards) while pinned.
	useEffect(() => {
		const el = content.current;
		if (!el) return;
		const ro = new ResizeObserver(() => {
			const s = scroller.current;
			if (s && pinned.current) s.scrollTop = s.scrollHeight;
		});
		ro.observe(el);
		return () => ro.disconnect();
	}, []);
	// A new agent turn (any trigger) jumps to the bottom and re-pins.
	const wasRunning = useRef(running);
	const quietTurn = e.quietTurn;
	useEffect(() => {
		// Not for a hidden Förklara turn: its feedback comes under the step the user is looking at.
		if (running && !wasRunning.current && !quietTurn.current) scrollToBottom(true);
		wasRunning.current = running;
	}, [running, scrollToBottom]);
	// Another chat starts at the bottom.
	useEffect(() => {
		pinned.current = true;
	}, [e.chatId]);
	// End (outside text fields) scrolls to the bottom.
	useEffect(() => {
		const onKey = (ev: globalThis.KeyboardEvent) => {
			if (ev.key !== "End" || ev.ctrlKey || ev.altKey || ev.metaKey || ev.shiftKey) return;
			// composedPath: the real target also inside a prototype's shadow root.
			const t = (ev.composedPath()[0] ?? ev.target) as HTMLElement | null;
			if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
			ev.preventDefault();
			scrollToBottom(true);
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [scrollToBottom]);

	const { pauseOver } = e;
	useEffect(() => {
		if (!pauseOver) setPauseDismissed(false);
	}, [pauseOver]);

	const newChat = () => {
		pinned.current = true;
		e.newChat();
	};
	const switchAgent = (name: string) => {
		// Driller doesn't start a chat: it opens the drill panel (the picker keeps showing the current agent).
		if (name === DRILL_AGENT) {
			setDrillRequest((n) => n + 1);
			return;
		}
		pinned.current = true;
		e.switchAgent(name);
	};
	/** Reopen a saved chat from the Chattar panel (a running chat keeps running in the background). */
	const openChat = (id: string) => {
		pinned.current = true;
		e.openChat(id);
	};
	const engineStartSeeded = e.startSeeded;
	const startSeededNow = useCallback(
		(seed: SessionSeed) => {
			engineStartSeeded(seed);
		},
		[engineStartSeeded],
	);

	const addFiles = async (files: Iterable<File>) => {
		const list = [...files];
		const imgs = list.filter(isImageFile);
		const pdfs = acceptsPdf ? list.filter((f) => !isImageFile(f) && isPdfFile(f)) : [];
		const read = await Promise.all(imgs.map(async (file) => ({ file, image: await readImage(file) })));
		const next: Attachment[] = [...read, ...pdfs.map((file) => ({ file }))];
		if (next.length) setAttachments((cur) => [...cur, ...next]);
	};

	const submit = () => {
		if (running || !connected) return;
		if (!text.trim() && attachments.length === 0) return;
		void send(text.trim(), attachments);
		setText("");
		setAttachments([]);
	};

	const onPaste = (ev: ClipboardEvent) => {
		const files = [...(ev.clipboardData?.files ?? [])].filter((f) => isImageFile(f) || (acceptsPdf && isPdfFile(f)));
		if (files.length) {
			ev.preventDefault();
			void addFiles(files);
		}
	};

	const onDrop = (ev: DragEvent) => {
		ev.preventDefault();
		setDragging(false);
		void addFiles(ev.dataTransfer.files);
	};

	/** Seeded start (graph panel / summary box); a running chat keeps running in the background. */
	const startSeeded = startSeededNow;
	/** Role switch within the chat (item-done box, drill bar). */
	const engineSwitchTo = e.switchTo;
	const switchTo = useCallback(
		(seed: SessionSeed) => {
			pinned.current = true;
			engineSwitchTo(seed);
		},
		[engineSwitchTo],
	);
	// Stable across keystrokes so the memoized Items don't re-render.
	const { answerMcq, answerExercise, answerWritten, followUpAnswer, teachNext, mockSubmit, requestPhoneToken, subscribePhone, requestPreview, exampleExplain, exampleEvent, exampleQuestion } = e;
	/** Memorera "Lämna in för rättning": a fresh Grader chat in this tab. */
	const engineCardSubmit = e.cardSubmit;
	const cardSubmit = useCallback(
		(cardId: string, images: ImageAttachment[], text: string) => {
			pinned.current = true;
			engineCardSubmit(cardId, images, text);
		},
		[engineCardSubmit],
	);
	const cardFix = useCallback((cardId: string) => startSeededNow({ kind: "card_fix", card_id: cardId }), [startSeededNow]);
	const { addToast } = e;
	/** A prototype action is a user prompt; while a turn runs it can't be sent. */
	const onPrototypeAction = useCallback(
		(text: string) => {
			if (running || !connected) return void addToast("Vänta tills agenten är klar innan du klickar i prototypen.", "warning");
			pinned.current = true;
			void send(text, []);
		},
		[running, connected, addToast, send],
	);
	const handlers: ItemHandlers = useMemo(
		() => ({
			onMcqAnswer: answerMcq,
			onExerciseAnswer: answerExercise,
			onWrittenAnswer: answerWritten,
			onFollowUpAnswer: followUpAnswer,
			onTeachNext: (action: "test" | "continue") => {
				pinned.current = true;
				teachNext(action);
			},
			onMockSubmit: mockSubmit,
			requestPhoneToken,
			subscribePhone,
			requestPreview,
			onSeed: startSeeded,
			onSwitch: switchTo,
			onPrototypeAction,
			liveExample: exampleShown?.id,
			onExampleExplain: exampleExplain,
			onExampleEvent: exampleEvent,
			onExampleQuestion: exampleQuestion,
		}),
		[answerMcq, answerExercise, answerWritten, followUpAnswer, teachNext, mockSubmit, requestPhoneToken, subscribePhone, requestPreview, startSeeded, switchTo, onPrototypeAction, exampleShown, exampleExplain, exampleEvent, exampleQuestion],
	);
	const doneBox = useMemo(() => latestActionBox(items), [items]);
	const superseded = useMemo(() => supersededGradings(items), [items]);
	const held = useMemo(() => heldCards(items, running), [items, running]);
	const closedExamples = useMemo(() => closedExampleIds(items), [items]);

	// Phone photos for the composer (📱) become attachments.
	useEffect(
		() =>
			subscribePhone((u) => {
				if (u.target.kind !== "composer") return;
				setAttachments((cur) => [...cur, ...u.images.map((image, i) => ({ file: photoFile(image, i), image }))]);
			}),
		[subscribePhone],
	);
	const doneActive = doneBox && !running && connected ? doneBox : undefined;
	const isTeacher = agent?.agent === TEACHER_AGENT;
	const continueBox = useMemo(() => (isTeacher ? latestContinue(items) : undefined), [isTeacher, items]);
	const continueEnabled = !running && connected;
	const showTestMe = useMemo(() => isTeacher && testMeReady(items), [isTeacher, items]) && !running && connected;

	const pickerOptions = agent && !agents.includes(agent.agent) ? [agent.agent, ...agents] : agents;

	/** Header counter (R11): background chats working / waiting, without this tab's own chat. */
	const background = useMemo(() => {
		const others = e.chatsStatus.filter((c) => c.id !== e.chatId);
		const working = others.filter((c) => c.state === "working").length;
		const waiting = others.filter((c) => c.state === "waiting").length;
		return [working ? `${working} arbetar` : "", waiting ? `${waiting} väntar` : ""].filter(Boolean).join(" · ");
	}, [e.chatsStatus, e.chatId]);

	const drill = useMemo(() => (agent?.agent === DRILL_AGENT ? currentDrill(items) : undefined), [agent, items]);
	const drillLevel = drill ? (barLevel?.id === drill.levelKey ? barLevel.level : drill.level) : undefined;
	/** Nästa uppgift also works while a follow-up waits (it skips it); nothing else does. */
	const waitingFollowUp = useMemo(() => !!drill && followUpWaiting(items), [drill, items]);

	return (
		<div
			className={`app ${dragging ? "dragging" : ""}`}
			onDragOver={(ev) => {
				ev.preventDefault();
				setDragging(true);
			}}
			onDragLeave={(ev) => {
				if (ev.currentTarget === ev.target) setDragging(false);
			}}
			onDrop={onDrop}
		>
			<header>
				<div className="agent">
					<select
						value={agent?.agent ?? ""}
						onChange={(ev) => switchAgent(ev.target.value)}
						disabled={!connected}
						title="Agent (byte startar en ny chatt)"
					>
						{!agent && <option value="">…</option>}
						{pickerOptions.map((a) => (
							<option key={a} value={a}>
								{a}
							</option>
						))}
					</select>
					{sandbox && (
						<label className="model-choice" title="Sandbox: modell för chatten (byte mitt i chatten går när agenten är klar)">
							Modell:{" "}
							<select value={e.modelChoice} onChange={(ev) => e.setModel(ev.target.value as "claude" | "puppet")} disabled={!connected || running || !agent}>
								<option value="claude">Claude</option>
								<option value="puppet">Puppet</option>
							</select>
						</label>
					)}
					{agent && (
						<span className="model">
							{agent.model} · {agent.thinking}
						</span>
					)}
					{!connected && (e.starting ? <span className="starting">Startar…</span> : <span className="offline">disconnected</span>)}
				</div>
				<button className={`jobs-badge ${e.jobs.failed ? "has-failed" : ""}`} onClick={() => setJobsOpen(true)} title="Jobb">
					{jobsBadge(e.jobs)}
				</button>
				{e.pause && (
					<PauseBadge
						points={e.pausePoints}
						threshold={e.pause.threshold}
						reminding={pauseOver && pauseDismissed}
						disabled={!connected}
						onSetThreshold={e.pauseSetThreshold}
						onTaken={e.pauseTaken}
					/>
				)}
				<div className={`sync sync-${sync.state}`} title={sync.message ?? ""}>
					● {SYNC_LABEL[sync.state]}
				</div>
				{page === "main" && (
					<a className="header-link" href="/memorera" target="_blank" rel="noopener" title="Memorera (öppnas i en ny flik)">
						Memorera
					</a>
				)}
				{background && (
					<button className="background-badge" onClick={() => setChatsOpen(true)} disabled={!connected} title="Chattar i bakgrunden (öppnar Chattar)">
						{background}
					</button>
				)}
				<button onClick={() => setChatsOpen(true)} disabled={!connected}>
					Chattar
				</button>
				<button onClick={newChat} disabled={!connected}>
					New chat
				</button>
			</header>

			{sync.state === "warning" && sync.message && <div className="banner">⚠ {sync.message}</div>}

			<div className="workspace">
				{page === "memorera" ? (
					<MemorizePane
						items={items}
						running={running}
						connected={connected}
						onCardSubmit={cardSubmit}
						onCardFix={cardFix}
						requestPreview={requestPreview}
						requestToken={requestPhoneToken}
						subscribePhone={subscribePhone}
					/>
				) : (
					<GraphPane version={e.graphVersion} connected={connected} onStart={startSeededNow} drillRequest={drillRequest} />
				)}
				<div className="chat">
					<IdleContext.Provider value={!running && connected}>
						<main ref={scroller} onScroll={onChatScroll}>
							<div ref={content} className="chat-content">
								{items.map((item, i) => (
									<Item
										key={i}
										item={item}
										h={handlers}
										activeDone={doneActive?.index === i ? doneActive.id : undefined}
										continueBox={continueBox?.index === i ? { id: continueBox.id, enabled: continueEnabled } : undefined}
										superseded={superseded.get(i)}
										held={held.get(i)}
										closedExamples={closedExamples.get(i)}
									/>
								))}
								{showTestMe && (
									<div className="teach-actions">
										<button className="send" onClick={() => handlers.onTeachNext("test")}>
											Testa mig
										</button>
									</div>
								)}
								{running && <div className="working">{e.modelChoice === "puppet" ? "väntar på puppet…" : "…"}</div>}
							</div>
							{!atBottom && (
								<div className="jump-wrap">
									<button className="jump-bottom" onClick={() => scrollToBottom(true)} title="Till botten (End)">
										↓
									</button>
								</div>
							)}
						</main>
					</IdleContext.Provider>

					<footer>
						{drill && drillLevel && (
							<div className="drill-bar">
								<DifficultySelect value={drillLevel} onChange={(level) => setBarLevel({ id: drill.levelKey, level })} />
								<button className="send" disabled={(running && !waitingFollowUp) || !connected} onClick={() => e.drillNext(drillLevel)}>
									Nästa uppgift
								</button>
								{drill.teaching && (
									<button disabled={running || !connected} onClick={() => switchTo({ kind: "teach", subject: drill.teaching!.subject, topic: drill.teaching!.topic })}>
										Tillbaka till Teachern
									</button>
								)}
								<span className="muted small drill-items">{drill.items.join(", ")}</span>
							</div>
						)}
						{drill?.recommended && (
							<div className="drill-reason">
								Rekommenderat: {DIFFICULTY_SV[drill.recommended.level]}. {drill.recommended.reason}
							</div>
						)}
						{attachments.length > 0 && (
							<div className="thumbs pending">
								{attachments.map((a, i) => (
									<div key={i} className="thumb">
										{a.image ? <img src={imgSrc(a.image)} alt="" /> : <span className="chip">📄 {a.file.name}</span>}
										<button onClick={() => setAttachments((cur) => cur.filter((_, j) => j !== i))} title="Remove">
											×
										</button>
									</div>
								))}
							</div>
						)}
						<div className="composer">
							<button onClick={() => fileInput.current?.click()} title={acceptsPdf ? "Bifoga bilder eller PDF" : "Attach image"}>
								📎
							</button>
							<QrButton target={{ kind: "composer" }} requestToken={requestPhoneToken} disabled={!connected} title="Bilder från mobilen (QR)" />
							<input
								ref={fileInput}
								type="file"
								accept={acceptsPdf ? "image/*,application/pdf,.pdf" : "image/*"}
								multiple
								hidden
								onChange={(ev) => {
									if (ev.target.files) void addFiles(ev.target.files);
									ev.target.value = "";
								}}
							/>
							<MathEditor
								value={text}
								setValue={setText}
								onEnter={submit}
								onPaste={onPaste}
								placeholder="Message (Enter to send, Shift+Enter for newline, Ctrl+M or $ for math, paste or drop images)"
								minRows={3}
								maxRows={12}
								className="composer-editor"
							/>
							{running ? (
								<button className="stop" onClick={abort}>
									Stop
								</button>
							) : (
								<button className="send" onClick={submit} disabled={!connected}>
									Send
								</button>
							)}
						</div>
					</footer>
				</div>
			</div>

			{jobsOpen && (
				<JobsPanel
					state={e.jobs}
					version={e.jobsVersion}
					onStart={e.jobsStart}
					onPause={e.jobsPause}
					onRetry={e.jobRetry}
					onClose={() => setJobsOpen(false)}
				/>
			)}

			{chatsOpen && <ChatsPanel agents={agents} currentId={e.chatId} status={e.chatsStatus} onOpen={openChat} onClose={() => setChatsOpen(false)} />}

			{pauseOver && !pauseDismissed && (
				<PauseModal points={e.pausePoints} onTaken={e.pauseTaken} onLater={() => setPauseDismissed(true)} />
			)}

			<div className="toasts">
				{e.toasts.map((t) => (
					<div key={t.id} className={`toast toast-${t.level}`} onClick={() => e.dismissToast(t.id)}>
						{t.text}
					</div>
				))}
			</div>
		</div>
	);
}
