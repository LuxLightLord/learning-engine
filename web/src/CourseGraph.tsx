import dagre from "@dagrejs/dagre";
import { Background, Controls, type Edge, Handle, MarkerType, type Node, type NodeProps, Position, ReactFlow } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { useMemo } from "react";
import type { CourseGraph as Graph, CourseGraphEdge, CourseGraphNode } from "../../server/src/protocol.ts";

const NODE_W = 210;
const NODE_H = 86;
const NODE_SEP = 24;
const RANK_SEP = 70;

export const STATUS_SV: Record<CourseGraphNode["status"], string> = {
	not_started: "ej påbörjad",
	calibrated: "kalibrerad",
	in_progress: "undervisning pågår",
	done: "klar",
};
export const LEVEL_NAMES = ["känner till", "förstår", "kan tillämpa"];

type TopicNodeData = { node: CourseGraphNode; selected: boolean };
type TopicNode = Node<TopicNodeData, "topic">;

/** "v.2" / "v.2–3" / "v.2, 5". */
export function fmtWeeks(weeks: number[]): string {
	if (weeks.length === 0) return "";
	const contiguous = weeks.every((w, i) => i === 0 || w === weeks[i - 1] + 1);
	if (weeks.length > 1 && contiguous) return `v.${weeks[0]}–${weeks[weeks.length - 1]}`;
	return `v.${weeks.join(", ")}`;
}

export const fmtPoints = (p: number) => `${Number.isInteger(p) ? p : p.toLocaleString("sv-SE", { maximumFractionDigits: 1 })} p`;

/** Three segments: share of items reached per level (tested + inferred). */
export function MasteryBar({ mastery }: { mastery: [number, number, number] }) {
	return (
		<div className="mastery-bar" title={mastery.map((m, i) => `${LEVEL_NAMES[i]}: ${Math.round(m * 100)} %`).join("\n")}>
			{mastery.map((m, i) => (
				<div key={i} className={`mastery-seg seg-${i + 1}`}>
					<div style={{ width: `${Math.round(m * 100)}%` }} />
				</div>
			))}
		</div>
	);
}

function TopicCard({ data }: NodeProps<TopicNode>) {
	const n = data.node;
	const cls = ["topic-node", `status-${n.status}`, n.layer === "start" ? "start-layer" : "", n.available ? "available" : "", data.selected ? "selected" : ""];
	const meta = [fmtWeeks(n.weeks), n.parts ? fmtPoints(n.points) : "", n.openDifficulties ? `⚠ ${n.openDifficulties}` : ""].filter(Boolean);
	return (
		<div className={cls.join(" ")} title={`${n.name} · ${STATUS_SV[n.status]}${n.available ? " · tillgänglig" : ""}`}>
			<Handle type="target" position={Position.Top} isConnectable={false} />
			<div className="topic-name">{n.name}</div>
			<div className="topic-status">
				{n.layer === "start" ? "förkunskap · " : ""}
				{STATUS_SV[n.status]}
				{n.status === "in_progress" && n.teaching ? ` (${n.teaching.planDone}/${n.teaching.planTotal})` : ""}
			</div>
			<MasteryBar mastery={n.mastery} />
			{meta.length > 0 && <div className="topic-meta">{meta.join(" · ")}</div>}
			<Handle type="source" position={Position.Bottom} isConnectable={false} />
		</div>
	);
}

const nodeTypes = { topic: TopicCard };

// Selected topic: incoming edges (prerequisites) blue, outgoing (what it unlocks) green, the rest dimmed.
// Broken (cycle) edges keep their warning colour. Hex values mirror --accent / --ok in styles.css.
const PREREQ_COLOR = "#7aa2f7";
const UNLOCKS_COLOR = "#73c991";

function edgeHighlight(e: CourseGraphEdge, selected: string | undefined): string | undefined {
	if (!selected) return undefined;
	if (e.to === selected) return "edge-prereq";
	if (e.from === selected) return "edge-unlocks";
	return "edge-dimmed";
}

function markerColor(e: CourseGraphEdge, selected: string | undefined): { color?: string } {
	if (!selected || e.broken) return {};
	if (e.to === selected) return { color: PREREQ_COLOR };
	if (e.from === selected) return { color: UNLOCKS_COLOR };
	return {};
}

/**
 * Top → bottom DAG. Dagre picks the rows and the left-to-right order within each row (crossing
 * minimization); we then lay out each row tightly ourselves, centered on a shared middle line, because
 * dagre's own x-coordinates leave big gaps for the dummy nodes of long edges. Start-layer topics share
 * the first row with course topics that have no prerequisites; broken (cycle) edges don't affect the layout.
 */
function layout(graph: Graph, selected: string | undefined): { nodes: TopicNode[]; edges: Edge[] } {
	const g = new dagre.graphlib.Graph();
	g.setGraph({ rankdir: "TB", nodesep: NODE_SEP, ranksep: RANK_SEP, marginx: 20, marginy: 20 });
	g.setDefaultEdgeLabel(() => ({}));
	const ROOT = "__root__";
	g.setNode(ROOT, { width: 1, height: 1 });
	for (const n of graph.nodes) {
		g.setNode(n.id, { width: NODE_W, height: NODE_H });
		// Invisible root: every topic at least one rank after it, so start and course topics share rank 1.
		g.setEdge(ROOT, n.id, { minlen: 1, weight: 0 });
	}
	for (const e of graph.edges) if (!e.broken) g.setEdge(e.from, e.to, { weight: e.weight });
	dagre.layout(g);

	// Rows: one per distinct dagre y among course topics; start topics always join the first one.
	const courseYs = [...new Set(graph.nodes.filter((n) => n.layer !== "start").map((n) => g.node(n.id).y))].sort((a, b) => a - b);
	const rows = new Map<number, CourseGraphNode[]>();
	for (const n of graph.nodes) {
		const row = n.layer === "start" ? 0 : courseYs.indexOf(g.node(n.id).y);
		if (!rows.has(row)) rows.set(row, []);
		rows.get(row)!.push(n);
	}
	const nodes: TopicNode[] = [];
	for (const [row, members] of rows) {
		// Start topics at the right end (their dagre x comes from another rank); otherwise dagre's order.
		const isStart = (n: CourseGraphNode) => (n.layer === "start" ? 1 : 0);
		members.sort((a, b) => isStart(a) - isStart(b) || g.node(a.id).x - g.node(b.id).x);
		const width = members.length * NODE_W + (members.length - 1) * NODE_SEP;
		members.forEach((n, i) => {
			const position = { x: -width / 2 + i * (NODE_W + NODE_SEP), y: row * (NODE_H + RANK_SEP) };
			nodes.push({ id: n.id, type: "topic", position, data: { node: n, selected: n.id === selected } });
		});
	}
	const edges: Edge[] = graph.edges.map((e) => ({
		id: `${e.from}->${e.to}`,
		source: e.from,
		target: e.to,
		className: [e.broken && "edge-broken", edgeHighlight(e, selected)].filter(Boolean).join(" ") || undefined,
		style: { strokeWidth: Math.min(1 + e.weight * 0.5, 4), ...(e.broken ? { strokeDasharray: "6 4" } : {}) },
		markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14, ...markerColor(e, selected) },
		// Highlighted edges are drawn above the others.
		...(selected && (e.to === selected || e.from === selected) ? { zIndex: 1 } : {}),
		...(e.broken ? { label: "cykel" } : {}),
	}));
	return { nodes, edges };
}

export function CourseGraph({ graph, selected, onSelect }: { graph: Graph; selected: string | undefined; onSelect: (id: string | undefined) => void }) {
	const { nodes, edges } = useMemo(() => layout(graph, selected), [graph, selected]);
	if (graph.nodes.length === 0) return <div className="graph-empty muted">Inga ämnen kopplade till {graph.subject} än.</div>;
	return (
		<ReactFlow
			nodes={nodes}
			edges={edges}
			nodeTypes={nodeTypes}
			colorMode="dark"
			fitView
			minZoom={0.2}
			nodesDraggable={false}
			nodesConnectable={false}
			edgesFocusable={false}
			onNodeClick={(_e, n) => onSelect(n.id)}
			onPaneClick={() => onSelect(undefined)}
			proOptions={{ hideAttribution: true }}
		>
			<Background gap={24} size={1} />
			<Controls showInteractive={false} />
		</ReactFlow>
	);
}
