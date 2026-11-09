/**
 * Course graph (plan D4): the subject's topics as nodes, derived topic edges, status per node.
 *   nodes: topics with content items for the subject (layer "course"), plus topics with only
 *          prerequisite-role items for the subject (layer "start");
 *   edges: topic A → B when an item of B requires an item of A (both topics in the graph);
 *   cycles: broken greedily, keeping the heaviest edges (the weakest edge of a cycle is dashed and
 *           doesn't count for availability).
 * Used by GET /api/course-graph and analyze_graph.
 */
import path from "node:path";
import { config } from "../config.ts";
import { supabase } from "../supabase.ts";
import { difficultiesOf, levelValue, LEVELS, localDate, masteryOf, type CalibrationRun } from "../mastery/store.ts";
import type { TeachingRun } from "../teaching/store.ts";
import { notePath } from "../vault/knowledge.ts";
import type { CourseGraph, CourseGraphEdge, CourseGraphNode, NodeStatus } from "../protocol.ts";
import { allEdges, type Edge, getSubject, type Item, loadGraph, q, type Subject, type Topic } from "./store.ts";

export interface GraphStructure {
	subject: Subject;
	topics: Topic[];
	/** Node items per topic id (content items, or prerequisite-role items for start-layer topics). */
	nodeItems: Map<string, Item[]>;
	layer: Map<string, "course" | "start">;
	edges: CourseGraphEdge[];
	itemEdges: Edge[];
	allItems: Item[];
	allTopics: Topic[];
	/** Items linked to the subject (either role). */
	roleOf: Map<string, "content" | "prerequisite">;
}

/** Nodes, edges and cycle-breaking (no learning state). */
export async function graphStructure(subjectCode: string): Promise<GraphStructure> {
	const subject = await getSubject(subjectCode);
	const [{ topics, items }, itemEdges, links] = await Promise.all([
		loadGraph(),
		allEdges(),
		q<{ item_id: string; role: "content" | "prerequisite" }[]>(
			supabase.from("subject_items").select("item_id, role").eq("subject_id", subject.id),
			"subject_items",
		),
	]);
	const roleOf = new Map(links.map((l) => [l.item_id, l.role]));
	const nodeItems = new Map<string, Item[]>();
	const layer = new Map<string, "course" | "start">();
	for (const t of topics) {
		const linked = items.filter((i) => i.topic_id === t.id && roleOf.has(i.id));
		if (linked.length === 0) continue;
		const content = linked.filter((i) => roleOf.get(i.id) === "content");
		nodeItems.set(t.id, content.length ? content : linked);
		layer.set(t.id, content.length ? "course" : "start");
	}
	const nodeTopics = topics.filter((t) => nodeItems.has(t.id));
	const topicOf = new Map(items.map((i) => [i.id, i.topic_id]));
	const nodeItemIds = new Set([...nodeItems.values()].flat().map((i) => i.id));

	// Topic edges with the item links that cause them.
	const byPair = new Map<string, CourseGraphEdge>();
	for (const e of itemEdges) {
		if (!nodeItemIds.has(e.item_id)) continue;
		const to = topicOf.get(e.item_id);
		const from = topicOf.get(e.prerequisite_id);
		if (!to || !from || from === to || !nodeItems.has(from)) continue;
		const key = `${from}|${to}`;
		const edge = byPair.get(key) ?? { from, to, weight: 0, broken: false, links: [] };
		edge.weight++;
		edge.links.push({ item: e.item_id, prerequisite: e.prerequisite_id });
		byPair.set(key, edge);
	}
	const name = (id: string) => topics.find((t) => t.id === id)?.name ?? "";
	const edges = [...byPair.values()];

	// Cycle-breaking: add edges heaviest first; an edge that would close a cycle is marked broken.
	const order = [...edges].sort((a, b) => b.weight - a.weight || `${name(a.from)}${name(a.to)}`.localeCompare(`${name(b.from)}${name(b.to)}`, "sv"));
	const kept = new Map<string, string[]>();
	const reaches = (from: string, to: string) => {
		const seen = new Set([from]);
		const stack = [from];
		while (stack.length) {
			const cur = stack.pop()!;
			if (cur === to) return true;
			for (const n of kept.get(cur) ?? []) {
				if (!seen.has(n)) {
					seen.add(n);
					stack.push(n);
				}
			}
		}
		return false;
	};
	for (const e of order) {
		if (reaches(e.to, e.from)) e.broken = true;
		else kept.set(e.from, [...(kept.get(e.from) ?? []), e.to]);
	}

	return { subject, topics: nodeTopics, nodeItems, layer, edges, itemEdges, allItems: items, allTopics: topics, roleOf };
}

/** Strongly connected components of the topic graph with more than one topic (= topic cycles). */
export function topicCycles(g: GraphStructure): string[][] {
	const adj = new Map<string, string[]>();
	for (const e of g.edges) adj.set(e.from, [...(adj.get(e.from) ?? []), e.to]);
	let idx = 0;
	const index = new Map<string, number>();
	const low = new Map<string, number>();
	const stack: string[] = [];
	const onStack = new Set<string>();
	const out: string[][] = [];
	const visit = (v: string) => {
		index.set(v, idx);
		low.set(v, idx);
		idx++;
		stack.push(v);
		onStack.add(v);
		for (const w of adj.get(v) ?? []) {
			if (!index.has(w)) {
				visit(w);
				low.set(v, Math.min(low.get(v)!, low.get(w)!));
			} else if (onStack.has(w)) low.set(v, Math.min(low.get(v)!, index.get(w)!));
		}
		if (low.get(v) === index.get(v)) {
			const comp: string[] = [];
			let w: string;
			do {
				w = stack.pop()!;
				onStack.delete(w);
				comp.push(w);
			} while (w !== v);
			if (comp.length > 1) out.push(comp);
		}
	};
	for (const t of g.topics) if (!index.has(t.id)) visit(t.id);
	return out;
}

/** Full course graph with learning state (GET /api/course-graph). */
export async function courseGraph(subjectCode: string): Promise<CourseGraph> {
	const g = await graphStructure(subjectCode);
	const s = g.subject;
	const itemIds = [...g.nodeItems.values()].flat().map((i) => i.id);

	const [mastery, diffs, weeks, tags, progress, calibrations, teachings] = await Promise.all([
		masteryOf(itemIds),
		difficultiesOf(itemIds, true),
		q<{ week: number; item_id: string }[]>(supabase.from("week_items").select("week, item_id").eq("subject_id", s.id), "week_items"),
		itemIds.length
			? q<{ item_id: string; problem_id: string; exam_problems: { points: number | null } | null }[]>(
					supabase.from("problem_items").select("item_id, problem_id, exam_problems(points)").in("item_id", itemIds) as any,
					"problem_items",
				)
			: Promise.resolve([]),
		q<{ topic_id: string; done: boolean }[]>(supabase.from("topic_progress").select("topic_id, done").eq("subject_id", s.id), "topic_progress"),
		q<CalibrationRun[]>(supabase.from("calibration_runs").select("*").eq("subject_id", s.id).order("started_at", { ascending: false }), "calibration_runs"),
		q<TeachingRun[]>(supabase.from("teaching_runs").select("*").eq("subject_id", s.id).order("started_at", { ascending: false }), "teaching_runs"),
	]);

	const doneSet = new Set(progress.filter((p) => p.done).map((p) => p.topic_id));
	const nodes: CourseGraphNode[] = g.topics.map((t) => {
		const its = g.nodeItems.get(t.id)!;
		const ids = new Set(its.map((i) => i.id));
		const items = its
			.map((i) => ({
				id: i.id,
				name: i.name,
				kind: i.kind,
				levels: LEVELS.map((l) => levelValue(mastery.find((m) => m.item_id === i.id && m.level === l))),
				difficulties: diffs.filter((d) => d.item_id === i.id).map((d) => ({ id: d.id, text: d.text, date: localDate(d.created_at) })),
			}))
			.sort((a, b) => a.name.localeCompare(b.name, "sv"));
		const share = (l: number) => (items.length ? items.filter((i) => i.levels[l - 1] === "yes" || i.levels[l - 1] === "inferred").length / items.length : 0);
		const problems = new Map<string, number>();
		for (const x of tags) if (ids.has(x.item_id)) problems.set(x.problem_id, Number(x.exam_problems?.points ?? 0));
		const cal = calibrations.filter((c) => c.topic_id === t.id);
		const lastFinishedCal = cal.find((c) => c.status === "finished");
		const runs = teachings.filter((r) => r.topic_id === t.id);
		const activeRun = runs.find((r) => r.status === "active");
		const teachRun = activeRun ?? runs.find((r) => r.status === "finished");
		const done = doneSet.has(t.id);
		const status: NodeStatus = done ? "done" : activeRun ? "in_progress" : lastFinishedCal ? "calibrated" : "not_started";
		return {
			id: t.id,
			name: t.name,
			layer: g.layer.get(t.id)!,
			items,
			status,
			done,
			available: false,
			mastery: [share(1), share(2), share(3)] as [number, number, number],
			weeks: [...new Set(weeks.filter((w) => ids.has(w.item_id)).map((w) => w.week))].sort((a, b) => a - b),
			points: [...problems.values()].reduce((a, b) => a + b, 0),
			parts: problems.size,
			openDifficulties: items.reduce((n, i) => n + i.difficulties.length, 0),
			calibration: lastFinishedCal ? { date: localDate(lastFinishedCal.finished_at ?? lastFinishedCal.started_at), summary: lastFinishedCal.summary } : null,
			calibrationActive: cal.some((c) => c.status === "active"),
			teaching: teachRun
				? {
						status: teachRun.status,
						outcome: teachRun.outcome,
						date: localDate(teachRun.finished_at ?? teachRun.updated_at),
						summary: teachRun.summary,
						planDone: teachRun.plan.filter((p) => p.status === "done").length,
						planTotal: teachRun.plan.filter((p) => p.status !== "skipped").length,
					}
				: null,
			notePath: notePath(t.id) ?? null,
		};
	});
	const byId = new Map(nodes.map((n) => [n.id, n]));
	for (const n of nodes) {
		const reqs = g.edges.filter((e) => e.to === n.id && !e.broken).map((e) => byId.get(e.from));
		n.available = !n.done && reqs.every((r) => r?.done);
	}
	return { subject: s.code, vault: path.basename(config.vaultPath), nodes, edges: g.edges.map((e) => ({ ...e })) };
}
