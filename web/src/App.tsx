import { memo, useCallback, useEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent } from "react";
import type { DrillDifficulty, ExerciseAnswer, ExerciseAnswerType, ImageAttachment, McqAnswer, SessionSeed } from "../../server/src/protocol.ts";
import { cancel, currentTarget, getDictationState, openCardTarget, setDictationNotifier, start, stop, useDictation } from "./dictation.ts";
import { ChatsPanel } from "./ChatsPanel.tsx";
import { DifficultySelect, difficultyFromSv } from "./DrillPicker.tsx";
import { ExerciseCard } from "./ExerciseCard.tsx";
import { GraphPane } from "./GraphPane.tsx";
import { JobsPanel, jobsBadge } from "./JobsPanel.tsx";
import { Markdown } from "./Markdown.tsx";
import { McqCard } from "./McqCard.tsx";
import { MicButton } from "./MicButton.tsx";
import { PauseBadge, PauseModal } from "./PauseModal.tsx";
import { useTextTarget } from "./useTextTarget.ts";
import { SpellField } from "./SpellField.tsx";
import { DRILL_AGENT, useEngine, type Attachment, type ChatItem, type Part } from "./useEngine.ts";

/** Tools whose successful result is shown as a visible summary box (end of a calibration / lesson). */
const CALIBRATION_SUMMARY_TOOL = "finish_calibration";
const TEACHING_SUMMARY_TOOL = "finish_teaching";
/** A Driller chat shows the drill bar once this call ended OK. */
const START_DRILL_TOOL = "start_drill";
/** The Teacher's item end: shown as the item-done box (Drilla / Nästa item). */
const COMPLETE_ITEM_TOOL = "complete_item";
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

interface ItemHandlers {
	onMcqAnswer: (id: string, answer: McqAnswer) => void;
	onExerciseAnswer: (id: string, answer: ExerciseAnswer) => void;
	requestPreview: (type: ExerciseAnswerType, text: string) => Promise<{ latex: string | null; error?: string }>;
	/** Seeded start from a summary box ("Fortsätt med Teachern"). */
	onSeed: (seed: SessionSeed) => void;
	/** Role switch within the chat from the item-done box (Drilla / Nästa item). */
	onSwitch: (seed: SessionSeed) => void;
}

/** Index of the chat item holding the latest item-done box, and that box's tool call id. */
function latestItemDone(items: ChatItem[]): { index: number; id: string } | undefined {
	for (let i = items.length - 1; i >= 0; i--) {
		const it = items[i]!;
		if (it.role !== "assistant") continue;
		for (let j = it.parts.length - 1; j >= 0; j--) {
			const p = it.parts[j]!;
			if (p.kind === "tool" && p.name === COMPLETE_ITEM_TOOL && p.status === "ok" && p.details) return { index: i, id: p.id };
		}
	}
	return undefined;
}

function readImage(file: File): Promise<ImageAttachment> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => {
			const url = reader.result as string;
			resolve({ data: url.slice(url.indexOf(",") + 1), mimeType: file.type });
		};
		reader.onerror = () => reject(reader.error);
		reader.readAsDataURL(file);
	});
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
	const next = () => onSwitch({ kind: "teach", subject: d.subject, topic: d.topic });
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

/**
 * Memoized: only items whose object (or handlers) changed re-render, not the whole history on each keystroke.
 * activeDone: the tool call id of the item-done box whose buttons are active (only passed to the item holding it).
 */
const Item = memo(function Item({ item, h, activeDone }: { item: ChatItem; h: ItemHandlers; activeDone?: string }) {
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

export function App() {
	const e = useEngine();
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
	const bottom = useRef<HTMLDivElement>(null);
	const acceptsPdf = agent?.uploads === "material";

	useEffect(() => {
		bottom.current?.scrollIntoView({ block: "end" });
	}, [items]);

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
		cancel();
		e.newChat();
	};
	const switchAgent = (name: string) => {
		// Driller doesn't start a chat: it opens the drill panel (the picker keeps showing the current agent).
		if (name === DRILL_AGENT) {
			setDrillRequest((n) => n + 1);
			return;
		}
		cancel();
		e.switchAgent(name);
	};
	/** Reopen a saved chat from the Chattar panel; confirm when a turn is running. */
	const openChat = (id: string) => {
		if (running && !window.confirm("En tur pågår i chatten. Avbryta den och öppna en annan chatt?")) return;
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
			cancel();
			engineSwitchTo(seed);
		},
		[engineSwitchTo],
	);
	// Stable across keystrokes so the memoized Items don't re-render.
	const { answerMcq, answerExercise, requestPreview } = e;
	const handlers: ItemHandlers = useMemo(
		() => ({ onMcqAnswer: answerMcq, onExerciseAnswer: answerExercise, requestPreview, onSeed: startSeeded, onSwitch: switchTo }),
		[answerMcq, answerExercise, requestPreview, startSeeded, switchTo],
	);
	const doneBox = useMemo(() => latestItemDone(items), [items]);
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
				<button onClick={() => setChatsOpen(true)} disabled={!connected}>
					Chattar
				</button>
				<button onClick={newChat} disabled={!connected}>
					New chat
				</button>
			</header>

			{sync.state === "warning" && sync.message && <div className="banner">⚠ {sync.message}</div>}

			<div className="workspace">
				<GraphPane version={e.graphVersion} connected={connected} running={running} onStart={startSeededNow} drillRequest={drillRequest} />
				<div className="chat">
					<main>
						{items.map((item, i) => (
							<Item key={i} item={item} h={handlers} activeDone={doneActive?.index === i ? doneActive.id : undefined} />
						))}
						{running && <div className="working">…</div>}
						<div ref={bottom} />
					</main>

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
