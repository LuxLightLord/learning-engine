import dagre from "@dagrejs/dagre";
import { Background, Controls, type Edge, Handle, MarkerType, type Node, type NodeProps, Position, ReactFlow } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { useMemo } from "react";
import type { CourseGraph as Graph, CourseGraphNode } from "../../server/src/protocol.ts";

const NODE_W = 210;
const NODE_H = 86;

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
			<Handle type="target" position={Position.Left} isConnectable={false} />
			<div className="topic-name">{n.name}</div>
			<div className="topic-status">
				{n.layer === "start" ? "förkunskap · " : ""}
				{STATUS_SV[n.status]}
				{n.status === "in_progress" && n.teaching ? ` (${n.teaching.planDone}/${n.teaching.planTotal})` : ""}
			</div>
			<MasteryBar mastery={n.mastery} />
			{meta.length > 0 && <div className="topic-meta">{meta.join(" · ")}</div>}
			<Handle type="source" position={Position.Right} isConnectable={false} />
		</div>
	);
}

const nodeTypes = { topic: TopicCard };

/** Left → right DAG (dagre). Start-layer topics go in the first column; broken (cycle) edges don't affect the layout. */
function layout(graph: Graph, selected: string | undefined): { nodes: TopicNode[]; edges: Edge[] } {
	const g = new dagre.graphlib.Graph();
	g.setGraph({ rankdir: "LR", nodesep: 24, ranksep: 70, marginx: 20, marginy: 20 });
	g.setDefaultEdgeLabel(() => ({}));
	const ROOT = "__root__";
	g.setNode(ROOT, { width: 1, height: 1 });
	for (const n of graph.nodes) {
		g.setNode(n.id, { width: NODE_W, height: NODE_H });
		// Invisible root: start layer one rank after it, course topics at least two.
		g.setEdge(ROOT, n.id, { minlen: n.layer === "start" ? 1 : 2, weight: 0 });
	}
	for (const e of graph.edges) if (!e.broken) g.setEdge(e.from, e.to, { weight: e.weight });
	dagre.layout(g);

	const startX = Math.min(...graph.nodes.filter((n) => n.layer === "start").map((n) => g.node(n.id).x), Infinity);
	const nodes: TopicNode[] = graph.nodes.map((n) => {
		const p = g.node(n.id);
		const x = n.layer === "start" && Number.isFinite(startX) ? startX : p.x;
		return { id: n.id, type: "topic", position: { x: x - NODE_W / 2, y: p.y - NODE_H / 2 }, data: { node: n, selected: n.id === selected } };
	});
	const edges: Edge[] = graph.edges.map((e) => ({
		id: `${e.from}->${e.to}`,
		source: e.from,
		target: e.to,
		className: e.broken ? "edge-broken" : undefined,
		style: { strokeWidth: Math.min(1 + e.weight * 0.5, 4), ...(e.broken ? { strokeDasharray: "6 4" } : {}) },
		markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14 },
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
