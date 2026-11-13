import { useCallback, useEffect, useRef, useState } from "react";
import type { DrillDifficulty, CourseGraph as Graph, SessionSeed } from "../../server/src/protocol.ts";
import { CourseGraph } from "./CourseGraph.tsx";
import { DrillPanel } from "./DrillPicker.tsx";
import { MockPanel } from "./MockPanel.tsx";
import { NodePanel, type TopicSeedKind } from "./NodePanel.tsx";

const SUBJECT_KEY = "engine.subject";
const WIDTH_KEY = "engine.graphWidth";
const COLLAPSED_KEY = "engine.graphCollapsed";
const MIN_W = 280;

const stored = (key: string) => {
	try {
		return localStorage.getItem(key) ?? undefined;
	} catch {
		return undefined;
	}
};
const store = (key: string, value: string) => {
	try {
		localStorage.setItem(key, value);
	} catch {
		// ignore
	}
};

interface Props {
	/** Bumped on graph_changed. */
	version: number;
	connected: boolean;
	/** A turn is running in the chat (starting asks for confirmation). */
	running: boolean;
	onStart: (seed: SessionSeed) => void;
	/** Bumped to open the drill panel (agent picker → Driller); expands a collapsed pane. */
	drillRequest: number;
}

/** Left pane: subject selector, course graph and the node side panel. Resizable and collapsible. */
export function GraphPane({ version, connected, running, onStart, drillRequest }: Props) {
	const [subjects, setSubjects] = useState<{ code: string; name: string | null }[]>([]);
	const [subject, setSubject] = useState<string | undefined>(stored(SUBJECT_KEY));
	const [graph, setGraph] = useState<Graph | undefined>();
	const [error, setError] = useState<string | undefined>();
	const [selected, setSelected] = useState<string | undefined>();
	const [width, setWidth] = useState(() => Number(stored(WIDTH_KEY)) || Math.round(window.innerWidth * 0.45));
	const [collapsed, setCollapsed] = useState(stored(COLLAPSED_KEY) === "1");
	const [reload, setReload] = useState(0);
	/** The drill panel replaces the node panel while open; selecting a node closes it. */
	const [drillOpen, setDrillOpen] = useState(false);
	/** The Provtenta panel, like the drill panel. */
	const [mockOpen, setMockOpen] = useState(false);
	const dragging = useRef(false);

	useEffect(() => {
		if (!connected) return;
		fetch("/api/subjects")
			.then((r) => r.json())
			.then((b: { subjects?: { code: string; name: string | null }[]; error?: string }) => {
				const list = b.subjects ?? [];
				setSubjects(list);
				setSubject((cur) => (cur && list.some((s) => s.code === cur) ? cur : list[0]?.code));
			})
			.catch(() => undefined);
	}, [connected]);

	useEffect(() => {
		if (!subject) return;
		let cancelled = false;
		fetch(`/api/course-graph?subject=${encodeURIComponent(subject)}`)
			.then(async (r) => {
				const b = (await r.json()) as Graph & { error?: string };
				if (cancelled) return;
				if (!r.ok) throw new Error(b.error ?? `HTTP ${r.status}`);
				setGraph(b);
				setError(undefined);
			})
			.catch((err: Error) => !cancelled && setError(err.message));
		return () => {
			cancelled = true;
		};
	}, [subject, version, reload]);

	// Resize by dragging the divider.
	useEffect(() => {
		const move = (ev: MouseEvent) => {
			if (!dragging.current) return;
			setWidth(Math.max(MIN_W, Math.min(ev.clientX, window.innerWidth - 360)));
		};
		const up = () => {
			if (!dragging.current) return;
			dragging.current = false;
			document.body.classList.remove("resizing");
			setWidth((w) => {
				store(WIDTH_KEY, String(w));
				return w;
			});
		};
		window.addEventListener("mousemove", move);
		window.addEventListener("mouseup", up);
		return () => {
			window.removeEventListener("mousemove", move);
			window.removeEventListener("mouseup", up);
		};
	}, []);

	const toggle = (c: boolean) => {
		setCollapsed(c);
		store(COLLAPSED_KEY, c ? "1" : "0");
	};

	// Agent picker → Driller: open the drill panel (expanding the pane if collapsed).
	useEffect(() => {
		if (drillRequest === 0) return;
		setCollapsed(false);
		store(COLLAPSED_KEY, "0");
		setSelected(undefined);
		setMockOpen(false);
		setDrillOpen(true);
	}, [drillRequest]);

	const select = (id: string | undefined) => {
		setSelected(id);
		if (id) {
			setDrillOpen(false);
			setMockOpen(false);
		}
	};

	const mock = useCallback(
		(runId: string) => {
			if (running && !window.confirm("En tur pågår i chatten. Avbryta den och starta en ny chatt?")) return;
			setMockOpen(false);
			onStart({ kind: "mock", grading_run_id: runId });
		},
		[running, onStart],
	);

	const start = useCallback(
		(kind: TopicSeedKind, topic: string) => {
			if (!subject) return;
			if (running && !window.confirm("En tur pågår i chatten. Avbryta den och starta en ny chatt?")) return;
			onStart({ kind, subject, topic });
		},
		[subject, running, onStart],
	);

	const drill = useCallback(
		(items: string[], difficulty: DrillDifficulty) => {
			if (!subject || items.length === 0) return;
			if (running && !window.confirm("En tur pågår i chatten. Avbryta den och starta en ny chatt?")) return;
			onStart({ kind: "drill", subject, items, difficulty });
		},
		[subject, running, onStart],
	);

	const markUndone = async (topic: string) => {
		if (!subject) return;
		const r = await fetch("/api/topic-progress", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ subject, topic, done: false }),
		});
		if (!r.ok) setError(((await r.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${r.status}`);
		setReload((x) => x + 1);
	};

	if (collapsed) {
		return (
			<div className="graph-pane collapsed">
				<button className="icon" onClick={() => toggle(false)} title="Visa kursgrafen">
					»
				</button>
			</div>
		);
	}

	const node = graph?.nodes.find((n) => n.id === selected);
	return (
		<>
			<div className="graph-pane" style={{ width }}>
				<div className="graph-head">
					<select value={subject ?? ""} onChange={(ev) => (store(SUBJECT_KEY, ev.target.value), setSubject(ev.target.value), setSelected(undefined), setDrillOpen(false), setMockOpen(false))}>
						{!subject && <option value="">…</option>}
						{subjects.map((s) => (
							<option key={s.code} value={s.code}>
								{s.code}
								{s.name ? ` – ${s.name}` : ""}
							</option>
						))}
					</select>
					{graph && (
						<span className="muted small">
							{graph.nodes.filter((n) => n.done).length}/{graph.nodes.length} klara
						</span>
					)}
					<button
						disabled={!graph}
						onClick={() => {
							setSelected(undefined);
							setMockOpen(false);
							setDrillOpen(true);
						}}
					>
						Drilla
					</button>
					<button
						disabled={!graph}
						onClick={() => {
							setSelected(undefined);
							setDrillOpen(false);
							setMockOpen(true);
						}}
					>
						Provtenta
					</button>
					<button className="icon" onClick={() => toggle(true)} title="Dölj kursgrafen">
						«
					</button>
				</div>
				{error && <div className="graph-error">⚠ {error}</div>}
				<div className="graph-body">
					{graph && <CourseGraph graph={graph} selected={selected} onSelect={select} />}
					{graph && drillOpen && (
						<DrillPanel key={graph.subject} subject={graph.subject} nodes={graph.nodes} busy={!connected} onStart={drill} onClose={() => setDrillOpen(false)} />
					)}
					{graph && mockOpen && <MockPanel key={graph.subject} subject={graph.subject} busy={!connected} onStart={mock} onClose={() => setMockOpen(false)} />}
					{graph && node && !drillOpen && !mockOpen && (
						<NodePanel
							node={node}
							subject={graph.subject}
							vault={graph.vault}
							busy={!connected}
							onStart={(kind) => start(kind, node.name)}
							onDrill={drill}
							onUndone={() => void markUndone(node.id)}
							onClose={() => setSelected(undefined)}
						/>
					)}
				</div>
			</div>
			<div
				className="divider"
				onMouseDown={(ev) => {
					ev.preventDefault();
					dragging.current = true;
					document.body.classList.add("resizing");
				}}
			/>
		</>
	);
}
