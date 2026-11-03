import { useEffect, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent } from "react";
import type { ImageAttachment } from "../../server/src/protocol.ts";
import { Markdown } from "./Markdown.tsx";
import { useEngine, type ChatItem, type Part } from "./useEngine.ts";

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

function Item({ item }: { item: ChatItem }) {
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
	}
}

export function App() {
	const { items, running, connected, agent, sync, send, abort, newChat } = useEngine();
	const [text, setText] = useState("");
	const [images, setImages] = useState<ImageAttachment[]>([]);
	const [dragging, setDragging] = useState(false);
	const fileInput = useRef<HTMLInputElement>(null);
	const bottom = useRef<HTMLDivElement>(null);

	useEffect(() => {
		bottom.current?.scrollIntoView({ block: "end" });
	}, [items]);

	const addFiles = async (files: Iterable<File>) => {
		const imgs = [...files].filter((f) => f.type.startsWith("image/"));
		const read = await Promise.all(imgs.map(readImage));
		if (read.length) setImages((cur) => [...cur, ...read]);
	};

	const submit = () => {
		if (running || !connected) return;
		if (!text.trim() && images.length === 0) return;
		send(text.trim(), images);
		setText("");
		setImages([]);
	};

	const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
		if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
			e.preventDefault();
			submit();
		}
	};

	const onPaste = (e: ClipboardEvent) => {
		const files = [...e.clipboardData.files].filter((f) => f.type.startsWith("image/"));
		if (files.length) {
			e.preventDefault();
			void addFiles(files);
		}
	};

	const onDrop = (e: DragEvent) => {
		e.preventDefault();
		setDragging(false);
		void addFiles(e.dataTransfer.files);
	};

	return (
		<div
			className={`app ${dragging ? "dragging" : ""}`}
			onDragOver={(e) => {
				e.preventDefault();
				setDragging(true);
			}}
			onDragLeave={(e) => {
				if (e.currentTarget === e.target) setDragging(false);
			}}
			onDrop={onDrop}
		>
			<header>
				<div className="agent">
					<strong>{agent?.agent ?? "…"}</strong>
					{agent && <span className="model">{agent.model} · {agent.thinking}</span>}
					{!connected && <span className="offline">disconnected</span>}
				</div>
				<div className={`sync sync-${sync.state}`} title={sync.message ?? ""}>
					● {SYNC_LABEL[sync.state]}
				</div>
				<button onClick={newChat} disabled={!connected}>
					New chat
				</button>
			</header>

			{sync.state === "warning" && sync.message && <div className="banner">⚠ {sync.message}</div>}

			<main>
				{items.map((item, i) => (
					<Item key={i} item={item} />
				))}
				{running && <div className="working">…</div>}
				<div ref={bottom} />
			</main>

			<footer>
				{images.length > 0 && (
					<div className="thumbs pending">
						{images.map((img, i) => (
							<div key={i} className="thumb">
								<img src={imgSrc(img)} alt="" />
								<button onClick={() => setImages((cur) => cur.filter((_, j) => j !== i))} title="Remove">
									×
								</button>
							</div>
						))}
					</div>
				)}
				<div className="composer">
					<button onClick={() => fileInput.current?.click()} title="Attach image">
						📎
					</button>
					<input
						ref={fileInput}
						type="file"
						accept="image/*"
						multiple
						hidden
						onChange={(e) => {
							if (e.target.files) void addFiles(e.target.files);
							e.target.value = "";
						}}
					/>
					<textarea
						value={text}
						onChange={(e) => setText(e.target.value)}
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
	);
}
