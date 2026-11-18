import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent } from "react";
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
import { cancel, currentTarget, getDictationState, openCardTarget, setDictationNotifier, start, stop, useDictation } from "./dictation.ts";
import { ChatsPanel } from "./ChatsPanel.tsx";
import { DifficultySelect, difficultyFromSv } from "./DrillPicker.tsx";
import { ExerciseCard } from "./ExerciseCard.tsx";
import { GradingResult, GradingSummary } from "./GradingResult.tsx";
import { IdleContext, MockCard } from "./MockCard.tsx";
import { QrButton, readImage, type RequestPhoneToken, type SubscribePhone } from "./PhotoDrop.tsx";
import { WrittenCard } from "./WrittenCard.tsx";
import { GraphPane } from "./GraphPane.tsx";
import { MemorizePane } from "./MemorizePane.tsx";
import { JobsPanel, jobsBadge } from "./JobsPanel.tsx";
import { Markdown } from "./Markdown.tsx";
import { McqCard } from "./McqCard.tsx";
import { MicButton } from "./MicButton.tsx";
import { PauseBadge, PauseModal } from "./PauseModal.tsx";
import { useTextTarget } from "./useTextTarget.ts";
import { SpellField } from "./SpellField.tsx";
import { DRILL_AGENT, useEngine, type Attachment, type ChatItem, type Page, type Part } from "./useEngine.ts";

/** Tools whose successful result is shown as a visible summary box (end of a calibration / lesson). */
const CALIBRATION_SUMMARY_TOOL = "finish_calibration";
const TEACHING_SUMMARY_TOOL = "finish_teaching";
/** A Driller chat shows the drill bar once this call ended OK. */
const START_DRILL_TOOL = "start_drill";
/** The Teacher's item end: shown as the item-done box (Drilla / Nästa item). */
const COMPLETE_ITEM_TOOL = "complete_item";
/** start_teaching with details.tenta_ready: the Till tentan box (a resumed run whose items are all done). */
const START_TEACHING_TOOL = "start_teaching";
/** Grader (Plans/grader.md): result card, mock card, summary box. */
const GRADE_TOOL = "grade_problem";
/** Memorera hand-in (Plans/memorera.md): the same result card; the card pane reads its details. */
const GRADE_CARD_TOOL = "grade_card";
const SHOW_MOCK_TOOL = "show_mock";
const FINISH_GRADING_TOOL = "finish_grading";
const NEXT_PROMPT = /^Nästa uppgift · nivå: (.+)$/;

/** teaching: set when the drill was started from the Teacher (the bar gets "Tillbaka till Teachern"). */
type DrillInfo = { id: string; items: string[]; level: DrillDifficulty; teaching?: { subject: string; topic: string } };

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
 * goes back to the Teacher) and the level the agent was last told.
 */
function currentDrill(items: ChatItem[]): DrillInfo | undefined {
	let drill: DrillInfo | undefined;
	for (const it of items) {
		if (it.role === "divider") drill = undefined;
		else if (it.role === "assistant") {
			for (const p of it.parts) {
				if (p.kind !== "tool" || p.name !== START_DRILL_TOOL || p.status !== "ok") continue;
				const d = (p.details ?? {}) as { items?: string[]; difficulty?: DrillDifficulty; subject?: string; topic?: string; teaching_run_id?: string };
				drill = {
					id: p.id,
					items: d.items ?? [],
					level: d.difficulty ?? "medium",
					...(d.teaching_run_id && d.subject && d.topic ? { teaching: { subject: d.subject, topic: d.topic } } : {}),
				};
			}
		} else if (it.role === "system" && drill) {
			const m = NEXT_PROMPT.exec(it.text);
			const level = m ? difficultyFromSv(m[1]!) : undefined;
			if (level) drill = { ...drill, level };
		}
	}
	return drill;
}

/** start_teaching details when all items are done and no graded tenta check exists. */
type TentaReady = { tenta_ready: true; run_id: string; subject: string; topic: string };

interface ItemHandlers {
	onMcqAnswer: (id: string, answer: McqAnswer) => void;
	onExerciseAnswer: (id: string, answer: ExerciseAnswer) => void;
	onWrittenAnswer: (id: string, answer: WrittenAnswer) => void;
	onMockSubmit: (runId: string, problems: { number: number; images: ImageAttachment[] }[], text: string) => void;
	requestPhoneToken: RequestPhoneToken;
	subscribePhone: SubscribePhone;
	requestPreview: (type: ExerciseAnswerType, text: string) => Promise<{ latex: string | null; error?: string }>;
	/** Seeded start from a summary box ("Fortsätt med Teachern"). */
	onSeed: (seed: SessionSeed) => void;
	/** Role switch within the chat from the item-done box (Drilla / Nästa item). */
	onSwitch: (seed: SessionSeed) => void;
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
const Item = memo(function Item({ item, h, activeDone, superseded }: { item: ChatItem; h: ItemHandlers; activeDone?: string; superseded?: string }) {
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
						) : p.kind === "thinking" ? (
							<details key={i} className="thinking">
								<summary>Thinking</summary>
								<div className="thinking-text">{p.text}</div>
							</details>
						) : p.kind === "mcq" ? (
							<McqCard key={i} part={p} onAnswer={h.onMcqAnswer} />
						) : p.kind === "exercise" ? (
							<ExerciseCard key={i} part={p} onAnswer={h.onExerciseAnswer} requestPreview={h.requestPreview} />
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

/** page "memorera" (/memorera): the card pane instead of the course graph, with its own chat (Plans/memorera.md §5.2). */
export function App({ page = "main" }: { page?: Page }) {
	const e = useEngine(page);
	const { items, running, connected, agent, agents, sync, send, abort } = e;
	const [text, setText] = useState("");
	const chatInput = useRef<HTMLTextAreaElement>(null);
	const { target: chatTarget } = useTextTarget("chat", chatInput, text, setText);
	const dictation = useDictation();
	const [attachments, setAttachments] = useState<Attachment[]>([]);
	const [dragging, setDragging] = useState(false);
	const [jobsOpen, setJobsOpen] = useState(false);
	const [chatsOpen, setChatsOpen] = useState(false);
	/** Bumped by the agent picker's "Driller": the graph pane opens the drill panel. */
	const [drillRequest, setDrillRequest] = useState(0);
	/** The drill bar's level choice, for the drill (start_drill call id) it was made in. */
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
	useEffect(() => {
		if (running && !wasRunning.current) scrollToBottom(true);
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
			const t = ev.target as HTMLElement | null;
			if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
			ev.preventDefault();
			scrollToBottom(true);
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [scrollToBottom]);

	const { addToast, pauseOver } = e;
	useEffect(() => {
		if (!pauseOver) setPauseDismissed(false);
	}, [pauseOver]);
	useEffect(() => setDictationNotifier(addToast), [addToast]);

	// Dictation hotkeys (capture phase): Alt+M = stop the running recording, else start into the open
	// card's Thoughtbox or the chat box (W9); Alt+N = cancel and remove the recording's text.
	useEffect(() => {
		const onKey = (ev: globalThis.KeyboardEvent) => {
			if (!ev.altKey || ev.ctrlKey || ev.metaKey || ev.repeat) return;
			if (ev.code === "KeyM") {
				ev.preventDefault();
				if (getDictationState().status !== "idle") void stop();
				else void start(openCardTarget() ?? chatTarget);
			} else if (ev.code === "KeyN") {
				ev.preventDefault();
				const t = currentTarget();
				if (!t) return;
				cancel();
				t.undo();
			}
		};
		window.addEventListener("keydown", onKey, true);
		return () => window.removeEventListener("keydown", onKey, true);
	}, [chatTarget]);

	// A new chat / agent switch / seeded start drops a running recording (P5).
	const newChat = () => {
		pinned.current = true;
		cancel();
		e.newChat();
	};
	const switchAgent = (name: string) => {
		// Driller doesn't start a chat: it opens the drill panel (the picker keeps showing the current agent).
		if (name === DRILL_AGENT) {
			setDrillRequest((n) => n + 1);
			return;
		}
		pinned.current = true;
		cancel();
		e.switchAgent(name);
	};
	/** Reopen a saved chat from the Chattar panel; confirm when a turn is running. */
	const openChat = (id: string) => {
		if (running && !window.confirm("En tur pågår i chatten. Avbryta den och öppna en annan chatt?")) return;
		pinned.current = true;
		cancel();
		e.openChat(id);
	};
	const engineStartSeeded = e.startSeeded;
	const startSeededNow = useCallback(
		(seed: SessionSeed) => {
			cancel();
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

	const onKeyDown = (ev: KeyboardEvent<HTMLTextAreaElement>) => {
		if (ev.key === "Enter" && !ev.shiftKey && !ev.nativeEvent.isComposing) {
			ev.preventDefault();
			submit();
		}
	};

	const onPaste = (ev: ClipboardEvent) => {
		const files = [...ev.clipboardData.files].filter((f) => isImageFile(f) || (acceptsPdf && isPdfFile(f)));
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

	/** Seeded start (graph panel / summary box); confirm when a turn is running. */
	const startSeeded = useCallback(
		(seed: SessionSeed) => {
			if (running && !window.confirm("En tur pågår i chatten. Avbryta den och starta en ny chatt?")) return;
			startSeededNow(seed);
		},
		[running, startSeededNow],
	);
	/** Role switch within the chat (item-done box, drill bar); drops a running recording. */
	const engineSwitchTo = e.switchTo;
	const switchTo = useCallback(
		(seed: SessionSeed) => {
			pinned.current = true;
			cancel();
			engineSwitchTo(seed);
		},
		[engineSwitchTo],
	);
	// Stable across keystrokes so the memoized Items don't re-render.
	const { answerMcq, answerExercise, answerWritten, mockSubmit, requestPhoneToken, subscribePhone, requestPreview } = e;
	/** Memorera "Lämna in för rättning": a fresh Grader chat in this tab. */
	const engineCardSubmit = e.cardSubmit;
	const cardSubmit = useCallback(
		(cardId: string, images: ImageAttachment[], text: string) => {
			pinned.current = true;
			cancel();
			engineCardSubmit(cardId, images, text);
		},
		[engineCardSubmit],
	);
	const cardFix = useCallback((cardId: string) => startSeededNow({ kind: "card_fix", card_id: cardId }), [startSeededNow]);
	const handlers: ItemHandlers = useMemo(
		() => ({
			onMcqAnswer: answerMcq,
			onExerciseAnswer: answerExercise,
			onWrittenAnswer: answerWritten,
			onMockSubmit: mockSubmit,
			requestPhoneToken,
			subscribePhone,
			requestPreview,
			onSeed: startSeeded,
			onSwitch: switchTo,
		}),
		[answerMcq, answerExercise, answerWritten, mockSubmit, requestPhoneToken, subscribePhone, requestPreview, startSeeded, switchTo],
	);
	const doneBox = useMemo(() => latestActionBox(items), [items]);
	const superseded = useMemo(() => supersededGradings(items), [items]);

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

	const pickerOptions = agent && !agents.includes(agent.agent) ? [agent.agent, ...agents] : agents;

	const drill = useMemo(() => (agent?.agent === DRILL_AGENT ? currentDrill(items) : undefined), [agent, items]);
	const drillLevel = drill ? (barLevel?.id === drill.id ? barLevel.level : drill.level) : undefined;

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
						disabled={!connected || running}
						title="Agent (byte startar en ny chatt)"
					>
						{!agent && <option value="">…</option>}
						{pickerOptions.map((a) => (
							<option key={a} value={a}>
								{a}
							</option>
						))}
					</select>
					{agent && (
						<span className="model">
							{agent.model} · {agent.thinking}
						</span>
					)}
					{!connected && <span className="offline">disconnected</span>}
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
					<GraphPane version={e.graphVersion} connected={connected} running={running} onStart={startSeededNow} drillRequest={drillRequest} />
				)}
				<div className="chat">
					<IdleContext.Provider value={!running && connected}>
						<main ref={scroller} onScroll={onChatScroll}>
							<div ref={content} className="chat-content">
								{items.map((item, i) => (
									<Item key={i} item={item} h={handlers} activeDone={doneActive?.index === i ? doneActive.id : undefined} superseded={superseded.get(i)} />
								))}
								{running && <div className="working">…</div>}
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
								<DifficultySelect value={drillLevel} onChange={(level) => setBarLevel({ id: drill.id, level })} />
								<button className="send" disabled={running || !connected} onClick={() => e.drillNext(drillLevel)}>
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
						{dictation.status !== "idle" && dictation.targetId === chatTarget.id && dictation.interim && (
							<div className="interim">{dictation.interim}</div>
						)}
						<div className="composer">
							<button onClick={() => fileInput.current?.click()} title={acceptsPdf ? "Bifoga bilder eller PDF" : "Attach image"}>
								📎
							</button>
							<QrButton target={{ kind: "composer" }} requestToken={requestPhoneToken} disabled={!connected} title="Bilder från mobilen (QR)" />
							<MicButton target={chatTarget} disabled={!connected} />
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
							<SpellField
								textareaRef={chatInput}
								value={text}
								setValue={setText}
								onKeyDown={onKeyDown}
								onPaste={onPaste}
								placeholder="Message (Enter to send, Shift+Enter for newline, paste or drop images)"
								rows={3}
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

			{chatsOpen && <ChatsPanel agents={agents} currentId={e.chatId} onOpen={openChat} onClose={() => setChatsOpen(false)} />}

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
