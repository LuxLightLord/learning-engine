import { useEffect, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent } from "react";
import type { ImageAttachment } from "../../server/src/protocol.ts";
import { GraphPane } from "./GraphPane.tsx";
import { JobsPanel, jobsBadge } from "./JobsPanel.tsx";
import type { McqAnswer } from "../../server/src/protocol.ts";
import { Markdown } from "./Markdown.tsx";
import { McqCard } from "./McqCard.tsx";
import { useEngine, type Attachment, type ChatItem, type Part } from "./useEngine.ts";

/** Tool whose successful result is shown as a visible summary box (end of a calibration). */
const SUMMARY_TOOL = "finish_calibration";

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

function Item({ item, onMcqAnswer }: { item: ChatItem; onMcqAnswer: (id: string, answer: McqAnswer) => void }) {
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
							<McqCard key={i} part={p} onAnswer={onMcqAnswer} />
						) : p.name === SUMMARY_TOOL && p.status === "ok" && p.result ? (
							<div key={i} className="msg report summary">
								<div className="report-title">Kalibrering klar</div>
								<Markdown text={p.result} />
							</div>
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
		case "report":
			return (
				<div className="msg report">
					<div className="report-title">Importrapport · {item.subject}</div>
					<Markdown text={item.text} />
				</div>
			);
	}
}

const isImageFile = (f: File) => f.type.startsWith("image/");
const isPdfFile = (f: File) => f.type === "application/pdf" || /\.pdf$/i.test(f.name);

export function App() {
	const e = useEngine();
	const { items, running, connected, agent, agents, sync, send, abort, newChat } = e;
	const [text, setText] = useState("");
	const [attachments, setAttachments] = useState<Attachment[]>([]);
	const [dragging, setDragging] = useState(false);
	const [jobsOpen, setJobsOpen] = useState(false);
	const fileInput = useRef<HTMLInputElement>(null);
	const bottom = useRef<HTMLDivElement>(null);
	const acceptsPdf = agent?.uploads === "material";

	useEffect(() => {
		bottom.current?.scrollIntoView({ block: "end" });
	}, [items]);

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

	const pickerOptions = agent && !agents.includes(agent.agent) ? [agent.agent, ...agents] : agents;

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
						onChange={(ev) => e.switchAgent(ev.target.value)}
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
				<div className={`sync sync-${sync.state}`} title={sync.message ?? ""}>
					● {SYNC_LABEL[sync.state]}
				</div>
				<button onClick={newChat} disabled={!connected}>
					New chat
				</button>
			</header>

			{sync.state === "warning" && sync.message && <div className="banner">⚠ {sync.message}</div>}

			<div className="workspace">
				<GraphPane version={e.graphVersion} connected={connected} running={running} onStart={e.startSeeded} />
				<div className="chat">
					<main>
						{items.map((item, i) => (
							<Item key={i} item={item} onMcqAnswer={e.answerMcq} />
						))}
						{running && <div className="working">…</div>}
						<div ref={bottom} />
					</main>

					<footer>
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
							<textarea
								value={text}
								onChange={(ev) => setText(ev.target.value)}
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
