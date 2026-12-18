/**
 * Knowledge graph + subject tools (plan C5). Each tool writes Supabase, then re-renders the affected notes.
 * Rules enforced here: names unique across topics and items (case-insensitive), create_item on an existing
 * name returns the existing item, prerequisites stay acyclic, create_item requires an existing topic.
 */
import { copyFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { client, downloadToCache } from "../canvas/canvas.ts";
import { fmtDate } from "../canvas/format.ts";
import { safeFileName, subjectMaterialDir, uniqueName, vaultAbs } from "../documents/material.ts";
import { pdfPageCount } from "../documents/pdf.ts";
import { jobContext } from "../jobs/store.ts";
import { difficultiesOf, localDate, masteryOf } from "../mastery/store.ts";
import { supabase } from "../supabase.ts";
import type { ToolContext } from "../tools/registry.ts";
import { ok, stringEnum, ToolError } from "../tools/util.ts";
import { earlierExamples, earlierLine } from "../teaching/examples.ts";
import { deleteNote, KIND_SV, notePath, renderNotes } from "../vault/knowledge.ts";
import {
	allEdges,
	assertNameFree,
	assertNoCycle,
	type DocumentKind,
	type Coverage,
	type DocumentRow,
	documentCoverage,
	type Edge,
	fmtRanges,
	findItemByName,
	findPath,
	findSubject,
	findTopicByName,
	getDocument,
	getSubject,
	insertItem,
	insertTopic,
	invalidateGraphCache,
	isUuid,
	type Item,
	listDocuments,
	listSubjects,
	loadGraph,
	normCode,
	q,
	resolveItem,
	resolveTopic,
	type Subject,
	type SubjectRole,
	updateItem,
	validName,
	weekItems,
	weeklyReference,
} from "./store.ts";

const DOC_KINDS = ["lecture_notes", "book", "exam", "exam_solutions", "course_page", "photos", "other"] as const;
const firstLine = (s: string | null | undefined, max = 140) => {
	const t = (s ?? "").replace(/\s+/g, " ").trim();
	const sentence = t.match(/^.+?[.!?](\s|$)/)?.[0]?.trim() ?? t;
	return sentence.length > max ? `${sentence.slice(0, max - 1)}…` : sentence;
};

/** Items whose notes/topics must be re-rendered when the given items change. */
async function neighbourhood(itemIds: string[], edges?: Edge[]): Promise<{ items: Set<string>; topics: Set<string> }> {
	const es = edges ?? (await allEdges());
	const { items } = await loadGraph();
	const topicOf = new Map(items.map((i) => [i.id, i.topic_id]));
	const ids = new Set(itemIds);
	const outItems = new Set(itemIds);
	const outTopics = new Set<string>();
	for (const id of ids) {
		const t = topicOf.get(id);
		if (t) outTopics.add(t);
	}
	for (const e of es) {
		if (ids.has(e.prerequisite_id)) {
			outItems.add(e.item_id); // its frontmatter lists the prerequisite by name
			const t = topicOf.get(e.item_id);
			if (t) outTopics.add(t);
		}
		if (ids.has(e.item_id)) {
			const t = topicOf.get(e.prerequisite_id);
			if (t) outTopics.add(t);
		}
	}
	return { items: outItems, topics: outTopics };
}

async function subjectsOfItems(itemIds: string[]): Promise<string[]> {
	if (itemIds.length === 0) return [];
	const rows = await q<{ subject_id: string }[]>(supabase.from("subject_items").select("subject_id").in("item_id", itemIds), "subject_items");
	return [...new Set(rows.map((r) => r.subject_id))];
}

async function linkSubjectItem(subjectId: string, itemId: string, role: SubjectRole, proof?: boolean): Promise<void> {
	const existing = await q<{ role: SubjectRole; proof_required: boolean }[]>(
		supabase.from("subject_items").select("role, proof_required").eq("subject_id", subjectId).eq("item_id", itemId),
		"subject_items",
	);
	if (existing[0]) {
		const patch: Record<string, unknown> = {};
		if (role !== existing[0].role) patch.role = role;
		if (proof !== undefined && proof !== existing[0].proof_required) patch.proof_required = proof;
		if (Object.keys(patch).length) {
			await q(supabase.from("subject_items").update(patch).eq("subject_id", subjectId).eq("item_id", itemId), "subject_items");
		}
	} else {
		await q(supabase.from("subject_items").insert({ subject_id: subjectId, item_id: itemId, role, proof_required: proof ?? false }), "subject_items");
	}
}

// ---------- subjects ----------

export const saveSubject = defineTool({
	name: "save_subject",
	label: "Save subject",
	description:
		"Create or update a subject (course) by code. Only the given fields are changed (exam_info fields are merged). Re-renders Subjects/<CODE>.md.",
	parameters: Type.Object({
		code: Type.String({ description: "Course code, e.g. TMA976" }),
		name: Type.Optional(Type.String({ description: "Course name (Swedish)" })),
		canvas_course_ids: Type.Optional(Type.Array(Type.Number(), { description: "Canvas course ids (all course rounds used)" })),
		exam_dates: Type.Optional(Type.Array(Type.String(), { description: "Exam dates YYYY-MM-DD (ordinary + re-exams)" })),
		exam_info: Type.Optional(
			Type.Object({
				format: Type.Optional(Type.String({ description: "Exam format, e.g. number of problems, parts, duration" })),
				total_points: Type.Optional(Type.Number()),
				grade_limits: Type.Optional(Type.String({ description: 'e.g. "3: 20 p, 4: 30 p, 5: 40 p"' })),
				aids: Type.Optional(Type.String({ description: "Allowed aids" })),
				notes: Type.Optional(Type.String({ description: "Other exam rules (bonus points, theory part, …)" })),
			}),
		),
		learning_objectives: Type.Optional(Type.String({ description: "Learning objectives from the official kursplan (Markdown list, Swedish)" })),
		required_proofs: Type.Optional(
			Type.Array(Type.Object({ text: Type.String({ description: "As written by the course" }), refs: Type.Optional(Type.String({ description: "Book/notes references" })) }), {
				description: "Proofs that may be asked on the exam (replaces the list)",
			}),
		),
	}),
	async execute(_id, p) {
		const code = normCode(p.code);
		if (!/^[A-Z0-9_-]+$/.test(code)) throw new ToolError(`Invalid course code "${p.code}".`);
		for (const d of p.exam_dates ?? []) if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new ToolError(`Invalid date "${d}" (use YYYY-MM-DD).`);
		const existing = await findSubject(code);
		const patch: Record<string, unknown> = {};
		if (p.name !== undefined) patch.name = p.name;
		if (p.canvas_course_ids !== undefined) patch.canvas_course_ids = p.canvas_course_ids;
		if (p.exam_dates !== undefined) patch.exam_dates = [...p.exam_dates].sort();
		if (p.exam_info !== undefined) patch.exam_info = { ...(existing?.exam_info ?? {}), ...p.exam_info };
		if (p.learning_objectives !== undefined) patch.learning_objectives = p.learning_objectives;
		if (p.required_proofs !== undefined) patch.required_proofs = p.required_proofs;
		let s: Subject;
		if (existing) {
			s = await q<Subject>(
				supabase.from("subjects").update({ ...patch, updated_at: new Date().toISOString() }).eq("id", existing.id).select("*").single(),
				"update subject",
			);
		} else {
			s = await q<Subject>(supabase.from("subjects").insert({ code, ...patch }).select("*").single(), "insert subject");
		}
		await renderNotes({ subjects: [s.id] });
		return ok(`${existing ? "Updated" : "Created"} subject ${s.code} [${s.id}]. Note: ${notePath(s.id) ?? "?"}`);
	},
});

export const setWeeklyReference = defineTool({
	name: "set_weekly_reference",
	label: "Set weekly reference",
	description:
		"Replace the subject's weekly reference (the course's official week-by-week reading list and recommended exercises, stored as plain text). Re-renders the subject note.",
	parameters: Type.Object({
		subject: Type.String({ description: "Course code" }),
		weeks: Type.Array(
			Type.Object({
				week: Type.Integer({ description: "Course week number (1, 2, …)" }),
				dates: Type.Optional(Type.String({ description: "e.g. 1–5 sep" })),
				readings: Type.Optional(Type.String({ description: "Sections/chapters to read, as written" })),
				exercise_refs: Type.Optional(Type.String({ description: "Recommended exercises, as written" })),
			}),
		),
	}),
	async execute(_id, p) {
		const s = await getSubject(p.subject);
		const weeks = new Set<number>();
		for (const w of p.weeks) {
			if (weeks.has(w.week)) throw new ToolError(`Week ${w.week} is listed twice.`);
			weeks.add(w.week);
		}
		await q(supabase.from("weekly_reference").delete().eq("subject_id", s.id), "weekly_reference");
		if (p.weeks.length) {
			await q(
				supabase.from("weekly_reference").insert(
					p.weeks.map((w) => ({ subject_id: s.id, week: w.week, dates: w.dates ?? null, readings: w.readings ?? null, exercise_refs: w.exercise_refs ?? null })),
				),
				"weekly_reference",
			);
		}
		// Drop week→item links of weeks that no longer exist.
		const stale = (await weekItems(s.id)).filter((w) => !weeks.has(w.week)).map((w) => w.week);
		if (stale.length) await q(supabase.from("week_items").delete().eq("subject_id", s.id).in("week", stale), "week_items");
		await renderNotes({ subjects: [s.id] });
		return ok(`Saved ${p.weeks.length} weeks for ${s.code}.`);
	},
});

export const listSubjectsTool = defineTool({
	name: "list_subjects",
	label: "List subjects",
	description: "List all saved subjects (courses) with exam dates.",
	parameters: Type.Object({}),
	async execute() {
		const subjects = await listSubjects();
		if (subjects.length === 0) return ok("No subjects saved yet.");
		return ok(subjects.map((s) => `- ${s.code}${s.name ? ` — ${s.name}` : ""} [${s.id}] · exams: ${s.exam_dates.join(", ") || "–"}`).join("\n"));
	},
});

export const getSubjectTool = defineTool({
	name: "get_subject",
	label: "Get subject",
	description:
		"Everything saved about a subject: course info, learning objectives, required proofs (+ linked items), weekly reference (+ linked items), item counts and documents.",
	parameters: Type.Object({ subject: Type.String({ description: "Course code" }) }),
	async execute(_id, p) {
		const s = await getSubject(p.subject);
		const { items } = await loadGraph();
		const name = (id: string) => items.find((i) => i.id === id)?.name ?? id;
		const [weeks, wItems, links, docs] = await Promise.all([
			weeklyReference(s.id),
			weekItems(s.id),
			q<{ item_id: string; role: string; proof_required: boolean }[]>(
				supabase.from("subject_items").select("item_id, role, proof_required").eq("subject_id", s.id),
				"subject_items",
			),
			listDocuments(s.id),
		]);
		const out = [
			`# ${s.code}${s.name ? ` — ${s.name}` : ""} [${s.id}]`,
			`Canvas course ids: ${s.canvas_course_ids.join(", ") || "–"}`,
			`Exam dates: ${s.exam_dates.join(", ") || "–"}`,
			`Exam info: ${JSON.stringify(s.exam_info ?? {})}`,
			"",
			"## Learning objectives",
			s.learning_objectives || "–",
			"",
			"## Required proofs (as written)",
			...(s.required_proofs?.length ? s.required_proofs.map((r) => `- ${r.text}${r.refs ? ` (${r.refs})` : ""}`) : ["–"]),
			`Linked proof items: ${links.filter((l) => l.proof_required).map((l) => name(l.item_id)).join(", ") || "–"}`,
			"",
			"## Weekly reference",
			...(weeks.length
				? weeks.map((w) => {
						const its = wItems.filter((x) => x.week === w.week).map((x) => name(x.item_id));
						return `- Week ${w.week} (${w.dates ?? "–"}): read ${w.readings ?? "–"} · exercises ${w.exercise_refs ?? "–"} · items: ${its.join(", ") || "–"}`;
					})
				: ["–"]),
			"",
			`Items: ${links.filter((l) => l.role === "content").length} content, ${links.filter((l) => l.role === "prerequisite").length} prerequisite`,
			`Documents: ${docs.length} (${docs.filter((d) => d.extracted_at).length} extracted) — see list_documents`,
		];
		return ok(out.join("\n"));
	},
});

// ---------- documents ----------

function fmtDoc(d: DocumentRow, cov?: Coverage): string {
	const canvas = d.canvas_file_id ? ` · canvas file ${d.canvas_file_id} (course ${d.canvas_course_id}, updated ${fmtDate(d.canvas_updated_at)})` : "";
	return `- [${d.id}] ${d.title} · ${d.kind} · ${d.origin}${d.page_count ? ` · ${d.page_count} pages` : ""} · ${d.extracted_at ? `extracted ${fmtDate(d.extracted_at)}` : cov?.ranges.length ? `partly extracted: pages ${fmtRanges(cov.ranges)} of ${d.page_count ?? "?"}` : "not extracted"}${canvas}${d.material_path ? ` · ${d.material_path}` : ""}`;
}

export const listDocumentsTool = defineTool({
	name: "list_documents",
	label: "List documents",
	description: "List the registered documents of a subject (id, title, kind, origin, pages, extraction status, Canvas file id/updated time, vault path).",
	parameters: Type.Object({ subject: Type.String({ description: "Course code" }) }),
	async execute(_id, p) {
		const s = await getSubject(p.subject);
		const docs = await listDocuments(s.id);
		const cov = await documentCoverage(docs);
		return ok(docs.length ? docs.map((d) => fmtDoc(d, cov.get(d.id))).join("\n") : `No documents registered for ${s.code}.`);
	},
});

export const addCanvasDocument = defineTool({
	name: "add_canvas_document",
	label: "Add Canvas document",
	description:
		"Download a Canvas file into the vault (Material/<CODE>/canvas/) and register it as a document of the subject. Skips files already registered with the same Canvas updated time (returns the existing id); a file changed on Canvas is re-downloaded and marked not extracted.",
	parameters: Type.Object({
		subject: Type.String({ description: "Course code" }),
		course_id: Type.Number({ description: "Canvas course id the file belongs to" }),
		file_id: Type.Number({ description: "Canvas file id" }),
		kind: stringEnum(DOC_KINDS, { description: "Document kind" }),
		title: Type.String({ description: 'Short descriptive title, e.g. "Tenta 2024-01-10" or "Björklund: föreläsningsanteckningar"' }),
	}),
	async execute(_id, p, signal) {
		const s = await getSubject(p.subject);
		const api = client(signal);
		const cached = await downloadToCache(api, p.file_id, p.course_id);
		const updatedAt: string | null = cached.file.updated_at ?? null;
		const same = await q<DocumentRow[]>(
			supabase.from("documents").select("*").eq("subject_id", s.id).eq("canvas_file_id", p.file_id),
			"documents",
		);
		const prev = same[0];
		if (prev && prev.canvas_updated_at && updatedAt && new Date(prev.canvas_updated_at).getTime() === new Date(updatedAt).getTime()) {
			return ok(`Already registered and unchanged: ${fmtDoc(prev).slice(2)}`);
		}

		const dirRel = subjectMaterialDir(s.code, "canvas");
		const dirAbs = vaultAbs(dirRel);
		mkdirSync(dirAbs, { recursive: true });
		const fileName = prev?.material_path
			? path.posix.basename(prev.material_path)
			: uniqueName(dirAbs, safeFileName(cached.file.display_name ?? cached.file.filename ?? `file_${p.file_id}`));
		const rel = `${dirRel}/${fileName}`;
		copyFileSync(cached.path, vaultAbs(rel));
		const pageCount = cached.isPdf ? pdfPageCount(vaultAbs(rel)) : null;

		const row = {
			subject_id: s.id,
			kind: p.kind as DocumentKind,
			title: p.title,
			origin: "canvas" as const,
			canvas_course_id: p.course_id,
			canvas_file_id: p.file_id,
			canvas_updated_at: updatedAt,
			material_path: rel,
			page_count: pageCount,
		};
		let doc: DocumentRow;
		if (prev) {
			doc = await q<DocumentRow>(supabase.from("documents").update({ ...row, extracted_at: null }).eq("id", prev.id).select("*").single(), "documents");
		} else {
			doc = await q<DocumentRow>(supabase.from("documents").insert(row).select("*").single(), "documents");
		}
		await renderNotes({ subjects: [s.id] });
		return ok(`${prev ? "Updated (changed on Canvas, needs re-extraction)" : "Registered"}: ${fmtDoc(doc).slice(2)}`);
	},
});

// ---------- topics + items ----------

export const createTopic = defineTool({
	name: "create_topic",
	label: "Create topic",
	description:
		"Create a topic (global, shared by all subjects). If a topic with that name already exists (case-insensitive) it is returned instead. Names must be unique across topics and items. The summary (2–5 sentences, Swedish) is written to the note once.",
	parameters: Type.Object({
		name: Type.String({ description: "Swedish textbook name, no course codes" }),
		summary: Type.String({ description: "2–5 sentences in Swedish" }),
	}),
	async execute(_id, p) {
		const name = validName(p.name);
		const existing = await findTopicByName(name);
		if (existing) return ok(`Topic already exists: ${existing.name} [${existing.id}] — reused.`);
		await assertNameFree(name);
		const t = await insertTopic(name, p.summary);
		await renderNotes({ topics: [t.id] });
		return ok(`Created topic ${t.name} [${t.id}].`);
	},
});

function buildCreateItem(ctx: ToolContext) {
	return defineTool({
		name: "create_item",
		label: "Create item",
		description:
			"Create an item (definition, theorem or method) under an existing topic, and link it to this job's subject with the given role. If an item with that name (or alias) already exists it is returned instead (and linked to the subject; content is never downgraded to prerequisite). Names must be unique across topics and items.",
		parameters: Type.Object({
			topic: Type.String({ description: "Topic id or name (must exist)" }),
			name: Type.String({ description: "Swedish textbook name, unique, no course codes" }),
			kind: stringEnum(["definition", "theorem", "method"] as const),
			summary: Type.String({ description: "2–5 sentences in Swedish; the statement for theorems/definitions, LaTeX math" }),
			aliases: Type.Optional(Type.Array(Type.String(), { description: "Other names, e.g. the English name" })),
			role: stringEnum(["content", "prerequisite"] as const, {
				description: "content = taught in this course; prerequisite = needed from before (one level below the course)",
			}),
		}),
		async execute(_id, p) {
			const { subject } = await jobContext(ctx, "create_item");
			const name = validName(p.name);
			const { items } = await loadGraph();
			const lower = name.toLowerCase();
			const existing = (await findItemByName(name)) ?? items.find((i) => i.aliases.some((a) => a.toLowerCase() === lower));
			if (existing) {
				const cur = await q<{ role: SubjectRole }[]>(
					supabase.from("subject_items").select("role").eq("subject_id", subject.id).eq("item_id", existing.id),
					"subject_items",
				);
				const role: SubjectRole = cur[0]?.role === "content" ? "content" : (p.role as SubjectRole);
				await linkSubjectItem(subject.id, existing.id, role);
				await renderNotes({ items: [existing.id], topics: [existing.topic_id] });
				const topic = (await loadGraph()).topics.find((t) => t.id === existing.topic_id);
				return ok(
					`Item already exists: ${existing.name} [${existing.id}] (${existing.kind}, topic ${topic?.name}) — reused, linked to ${subject.code} as ${role}. Summary: ${firstLine(existing.summary, 300)}`,
				);
			}
			const topic = await resolveTopic(p.topic);
			await assertNameFree(name);
			const aliases = [...new Set((p.aliases ?? []).map((a) => a.trim()).filter((a) => a && a.toLowerCase() !== lower))];
			const it = await insertItem({ topic_id: topic.id, name, kind: p.kind, summary: p.summary, aliases });
			await linkSubjectItem(subject.id, it.id, p.role as SubjectRole);
			await renderNotes({ items: [it.id], topics: [topic.id] });
			return ok(`Created item ${it.name} [${it.id}] (${it.kind}) in topic ${topic.name}, linked to ${subject.code} as ${p.role}.`);
		},
	});
}

export const addPrerequisite = defineTool({
	name: "add_prerequisite",
	label: "Add prerequisite",
	description: "Record that `item` requires `prerequisite` (both items, by id or name). Rejected if it would create a cycle.",
	parameters: Type.Object({
		item: Type.String({ description: "Item id or name" }),
		prerequisite: Type.String({ description: "Item id or name that must be understood first" }),
	}),
	async execute(_id, p) {
		const item = await resolveItem(p.item);
		const pre = await resolveItem(p.prerequisite);
		const edges = await allEdges();
		if (edges.some((e) => e.item_id === item.id && e.prerequisite_id === pre.id)) return ok(`Already recorded: ${item.name} → ${pre.name}.`);
		await assertNoCycle(edges, item.id, pre.id);
		await q(supabase.from("item_prerequisites").insert({ item_id: item.id, prerequisite_id: pre.id }), "item_prerequisites");
		await renderNotes({ items: [item.id], topics: [item.topic_id, pre.topic_id] });
		return ok(`Recorded: ${item.name} requires ${pre.name}.`);
	},
});

export const setPrerequisites = defineTool({
	name: "set_prerequisites",
	label: "Set prerequisites",
	description: "Replace the full prerequisite list of an item (ids or names). Rejected if any edge would create a cycle.",
	parameters: Type.Object({
		item: Type.String({ description: "Item id or name" }),
		prerequisites: Type.Array(Type.String(), { description: "Item ids or names (may be empty)" }),
	}),
	async execute(_id, p) {
		const item = await resolveItem(p.item);
		const pres: Item[] = [];
		for (const ref of p.prerequisites) {
			const it = await resolveItem(ref);
			if (!pres.some((x) => x.id === it.id)) pres.push(it);
		}
		const edges = await allEdges();
		const old = edges.filter((e) => e.item_id === item.id).map((e) => e.prerequisite_id);
		const rest = edges.filter((e) => e.item_id !== item.id);
		for (const pre of pres) await assertNoCycle(rest, item.id, pre.id);
		await q(supabase.from("item_prerequisites").delete().eq("item_id", item.id), "item_prerequisites");
		if (pres.length) {
			await q(supabase.from("item_prerequisites").insert(pres.map((x) => ({ item_id: item.id, prerequisite_id: x.id }))), "item_prerequisites");
		}
		const { items } = await loadGraph();
		const topicsOf = (ids: string[]) => ids.map((id) => items.find((i) => i.id === id)?.topic_id).filter((t): t is string => !!t);
		await renderNotes({ items: [item.id], topics: [item.topic_id, ...topicsOf(old), ...pres.map((x) => x.topic_id)] });
		return ok(`${item.name} now requires: ${pres.map((x) => x.name).join(", ") || "(nothing)"}.`);
	},
});

function buildAddItemSource(ctx: ToolContext) {
	return defineTool({
		name: "add_item_source",
		label: "Add item source",
		description:
			'Record where an item is found in a document, e.g. location "PB1 9.3 Sats 1", "MB Thm 3.11" or "Föreläsning 9/11". Shown in the item note\'s Källor.',
		parameters: Type.Object({
			item: Type.String({ description: "Item id or name" }),
			document_id: Type.String({ description: "Document id" }),
			location: Type.String({ description: "Short location in the document" }),
		}),
		async execute(_id, p) {
			const item = await resolveItem(p.item);
			const doc = await getDocument(p.document_id);
			const row = { item_id: item.id, document_id: doc.id, location: p.location.trim(), job_id: ctx.jobId ?? null };
			await q(supabase.from("item_sources").upsert(row, { onConflict: "item_id,document_id,location" }), "item_sources");
			await renderNotes({ items: [item.id] });
			return ok(`Source recorded: ${item.name} — ${row.location} (${doc.title}).`);
		},
	});
}

export const renameNode = defineTool({
	name: "rename_node",
	label: "Rename topic/item",
	description:
		"Rename a topic or an item (by id or exact name). Moves its note and updates generated links. Links inside the user's own prose may break.",
	parameters: Type.Object({
		node: Type.String({ description: "Topic or item id/name" }),
		new_name: Type.String(),
	}),
	async execute(_id, p) {
		const newName = validName(p.new_name);
		const { topics, items } = await loadGraph();
		const ref = p.node.trim().toLowerCase();
		const item = items.find((i) => i.id === p.node.trim() || i.name.toLowerCase() === ref);
		const topic = item ? undefined : topics.find((t) => t.id === p.node.trim() || t.name.toLowerCase() === ref);
		if (!item && !topic) throw new ToolError(`No topic or item "${p.node}".`);
		const id = (item ?? topic)!.id;
		await assertNameFree(newName, id);
		if (item) {
			await updateItem(item.id, { name: newName });
			const nb = await neighbourhood([item.id]);
			await renderNotes({ items: nb.items, topics: nb.topics, subjects: await subjectsOfItems([item.id]) });
			return ok(`Renamed item "${item.name}" → "${newName}".`);
		}
		await q(supabase.from("topics").update({ name: newName }).eq("id", topic!.id), "topics");
		invalidateGraphCache();
		const own = items.filter((i) => i.topic_id === topic!.id).map((i) => i.id);
		const nb = await neighbourhood(own);
		// Topic note first (moves the folder target), then its items.
		await renderNotes({ topics: [topic!.id, ...nb.topics], items: own });
		return ok(`Renamed topic "${topic!.name}" → "${newName}" (${own.length} item notes moved).`);
	},
});

export const moveItem = defineTool({
	name: "move_item",
	label: "Move item",
	description: "Move an item to another (existing) topic. Its note moves to the new topic folder.",
	parameters: Type.Object({
		item: Type.String({ description: "Item id or name" }),
		topic: Type.String({ description: "Target topic id or name" }),
	}),
	async execute(_id, p) {
		const item = await resolveItem(p.item);
		const topic = await resolveTopic(p.topic);
		if (item.topic_id === topic.id) return ok(`${item.name} is already in ${topic.name}.`);
		const before = await neighbourhood([item.id]);
		await updateItem(item.id, { topic_id: topic.id });
		const after = await neighbourhood([item.id]);
		await renderNotes({ items: [item.id], topics: [...before.topics, ...after.topics] });
		return ok(`Moved ${item.name} to topic ${topic.name}.`);
	},
});

export const mergeItems = defineTool({
	name: "merge_items",
	label: "Merge items",
	description:
		"Merge duplicate items: everything of `remove` (sources, prerequisites both ways, exam problem tags, subject links, week links, mastery levels, difficulties, quiz attempts, exercises, teaching notes and lesson plans; its name becomes an alias) moves to `keep`, then `remove` and its note are deleted. Rejected if it would create a cycle.",
	parameters: Type.Object({
		keep: Type.String({ description: "Item id or name to keep" }),
		remove: Type.String({ description: "Item id or name to merge into keep and delete" }),
	}),
	async execute(_id, p) {
		const keep = await resolveItem(p.keep);
		const remove = await resolveItem(p.remove);
		if (keep.id === remove.id) throw new ToolError("keep and remove are the same item.");
		const edges = await allEdges();
		const before = await neighbourhood([keep.id, remove.id], edges);

		// New edge set with remove → keep; must stay acyclic.
		const sub = (id: string) => (id === remove.id ? keep.id : id);
		const merged = new Map<string, Edge>();
		for (const e of edges) {
			const ne = { item_id: sub(e.item_id), prerequisite_id: sub(e.prerequisite_id) };
			if (ne.item_id !== ne.prerequisite_id) merged.set(`${ne.item_id}|${ne.prerequisite_id}`, ne);
		}
		const mergedEdges = [...merged.values()];
		for (const e of mergedEdges.filter((e) => e.item_id === keep.id)) {
			const cyc = findPath(mergedEdges, e.prerequisite_id, keep.id);
			if (cyc) {
				const { items } = await loadGraph();
				const nm = (id: string) => items.find((i) => i.id === id)?.name ?? id;
				throw new ToolError(`Rejected: merging would create the cycle ${[keep.id, ...cyc].map(nm).join(" → ")}. Fix the prerequisites first.`);
			}
		}

		// prerequisites
		const newEdges = mergedEdges.filter(
			(e) => (e.item_id === keep.id || e.prerequisite_id === keep.id) && !edges.some((o) => o.item_id === e.item_id && o.prerequisite_id === e.prerequisite_id),
		);
		if (newEdges.length) await q(supabase.from("item_prerequisites").insert(newEdges), "item_prerequisites");

		// sources, problem tags, week links
		const srcs = await q<{ document_id: string; location: string; job_id: string | null }[]>(
			supabase.from("item_sources").select("document_id, location, job_id").eq("item_id", remove.id),
			"item_sources",
		);
		if (srcs.length) {
			await q(
				supabase.from("item_sources").upsert(srcs.map((s) => ({ ...s, item_id: keep.id })), { onConflict: "item_id,document_id,location", ignoreDuplicates: true }),
				"item_sources",
			);
		}
		const tags = await q<{ problem_id: string }[]>(supabase.from("problem_items").select("problem_id").eq("item_id", remove.id), "problem_items");
		if (tags.length) {
			await q(
				supabase.from("problem_items").upsert(tags.map((t) => ({ problem_id: t.problem_id, item_id: keep.id })), { onConflict: "problem_id,item_id", ignoreDuplicates: true }),
				"problem_items",
			);
		}
		const weeks = await q<{ subject_id: string; week: number }[]>(supabase.from("week_items").select("subject_id, week").eq("item_id", remove.id), "week_items");
		if (weeks.length) {
			await q(
				supabase.from("week_items").upsert(weeks.map((w) => ({ ...w, item_id: keep.id })), { onConflict: "subject_id,week,item_id", ignoreDuplicates: true }),
				"week_items",
			);
		}
		// subject links: content wins, proof_required is OR-ed
		const links = await q<{ subject_id: string; role: SubjectRole; proof_required: boolean }[]>(
			supabase.from("subject_items").select("subject_id, role, proof_required").eq("item_id", remove.id),
			"subject_items",
		);
		for (const l of links) {
			const cur = await q<{ role: SubjectRole; proof_required: boolean }[]>(
				supabase.from("subject_items").select("role, proof_required").eq("subject_id", l.subject_id).eq("item_id", keep.id),
				"subject_items",
			);
			const role: SubjectRole = cur[0]?.role === "content" || l.role === "content" ? "content" : "prerequisite";
			await linkSubjectItem(l.subject_id, keep.id, role, (cur[0]?.proof_required ?? false) || l.proof_required);
		}
		// mastery (per level: tested beats inferred, then the newer row), difficulties, quiz attempts
		const mastery = await masteryOf([keep.id, remove.id]);
		const masteryMoved: typeof mastery = [];
		for (const r of mastery.filter((m) => m.item_id === remove.id)) {
			const k = mastery.find((m) => m.item_id === keep.id && m.level === r.level);
			const better =
				!k ||
				(r.basis === "tested" && k.basis === "inferred") ||
				(r.basis === k.basis && new Date(r.assessed_at).getTime() > new Date(k.assessed_at).getTime());
			if (better) masteryMoved.push({ ...r, item_id: keep.id });
		}
		if (masteryMoved.length) await q(supabase.from("item_mastery").upsert(masteryMoved, { onConflict: "item_id,level" }), "item_mastery");
		await q(supabase.from("item_difficulties").update({ item_id: keep.id }).eq("item_id", remove.id), "item_difficulties");
		await q(supabase.from("quiz_attempts").update({ item_id: keep.id }).eq("item_id", remove.id), "quiz_attempts");
		// exercises, teaching notes, lesson plans
		await q(supabase.from("exercises").update({ item_id: keep.id }).eq("item_id", remove.id), "exercises");
		await q(supabase.from("teaching_notes").update({ item_id: keep.id }).eq("item_id", remove.id), "teaching_notes");
		const plans = await q<{ id: string; plan: { item_id: string; status: string }[] }[]>(supabase.from("teaching_runs").select("id, plan"), "teaching_runs");
		for (const r of plans.filter((x) => x.plan.some((e) => e.item_id === remove.id))) {
			const hasKeep = r.plan.some((e) => e.item_id === keep.id);
			const plan = r.plan.flatMap((e) => (e.item_id !== remove.id ? [e] : hasKeep ? [] : [{ ...e, item_id: keep.id }]));
			await q(supabase.from("teaching_runs").update({ plan }).eq("id", r.id), "teaching_runs");
		}
		// aliases + summary
		const aliases = [...new Set([...keep.aliases, remove.name, ...remove.aliases])].filter((a) => a.toLowerCase() !== keep.name.toLowerCase());
		await updateItem(keep.id, { aliases, ...(keep.summary?.trim() ? {} : { summary: remove.summary }) });

		const subjects = await subjectsOfItems([keep.id]);
		await q(supabase.from("items").delete().eq("id", remove.id), "delete item");
		invalidateGraphCache();
		await deleteNote(remove.id);
		before.items.delete(remove.id);
		await renderNotes({ items: before.items, topics: before.topics, subjects });
		return ok(`Merged "${remove.name}" into "${keep.name}" (${srcs.length} sources, ${tags.length} problem tags, ${links.length} subject links moved).`);
	},
});

export const deleteItem = defineTool({
	name: "delete_item",
	label: "Delete item",
	description: "Delete an item, its links (prerequisites, sources, exam tags, subject/week links) and its note.",
	parameters: Type.Object({ item: Type.String({ description: "Item id or name" }) }),
	async execute(_id, p) {
		const item = await resolveItem(p.item);
		const nb = await neighbourhood([item.id]);
		const subjects = await subjectsOfItems([item.id]);
		await q(supabase.from("items").delete().eq("id", item.id), "delete item");
		invalidateGraphCache();
		await deleteNote(item.id);
		nb.items.delete(item.id);
		await renderNotes({ items: nb.items, topics: nb.topics, subjects });
		return ok(`Deleted item ${item.name}.`);
	},
});

export const setSubjectItem = defineTool({
	name: "set_subject_item",
	label: "Set subject item",
	description: "Link an item to a subject or change the link: role (content/prerequisite) and whether its proof is required on the exam.",
	parameters: Type.Object({
		subject: Type.String({ description: "Course code" }),
		item: Type.String({ description: "Item id or name" }),
		role: Type.Optional(stringEnum(["content", "prerequisite"] as const)),
		proof_required: Type.Optional(Type.Boolean()),
	}),
	async execute(_id, p) {
		const s = await getSubject(p.subject);
		const item = await resolveItem(p.item);
		const cur = await q<{ role: SubjectRole }[]>(
			supabase.from("subject_items").select("role").eq("subject_id", s.id).eq("item_id", item.id),
			"subject_items",
		);
		const role = (p.role ?? cur[0]?.role ?? "content") as SubjectRole;
		await linkSubjectItem(s.id, item.id, role, p.proof_required);
		await renderNotes({ items: [item.id], topics: [item.topic_id], subjects: [s.id] });
		return ok(`${item.name} ↔ ${s.code}: role ${role}${p.proof_required !== undefined ? `, proof required: ${p.proof_required}` : ""}.`);
	},
});

export const setWeekItems = defineTool({
	name: "set_week_items",
	label: "Set week items",
	description: "Replace the items taught in a week of the subject's weekly reference (the week must exist).",
	parameters: Type.Object({
		subject: Type.String({ description: "Course code" }),
		week: Type.Integer(),
		items: Type.Array(Type.String(), { description: "Item ids or names" }),
	}),
	async execute(_id, p) {
		const s = await getSubject(p.subject);
		const weeks = await weeklyReference(s.id);
		if (!weeks.some((w) => w.week === p.week)) throw new ToolError(`Week ${p.week} is not in ${s.code}'s weekly reference.`);
		const ids = new Set<string>();
		for (const ref of p.items) ids.add((await resolveItem(ref)).id);
		await q(supabase.from("week_items").delete().eq("subject_id", s.id).eq("week", p.week), "week_items");
		if (ids.size) {
			await q(supabase.from("week_items").insert([...ids].map((item_id) => ({ subject_id: s.id, week: p.week, item_id }))), "week_items");
		}
		await renderNotes({ subjects: [s.id] });
		return ok(`${s.code} week ${p.week}: ${ids.size} items.`);
	},
});

// ---------- reading the graph ----------

/**
 * Compact topics → items listing (also used in job prompts, without opts: full lines).
 * overview: item lines without summary and requires. topic: only that topic (full lines).
 */
export async function graphListing(subjectCode?: string, opts: { overview?: boolean; topic?: string } = {}): Promise<string> {
	const { topics: allTopics, items } = await loadGraph();
	const only = opts.topic ? await resolveTopic(opts.topic) : undefined;
	const topics = only ? allTopics.filter((t) => t.id === only.id) : allTopics;
	const overview = !only && !!opts.overview;
	const edges = await allEdges();
	const name = (id: string) => items.find((i) => i.id === id)?.name ?? "?";
	let roleOf: Map<string, string> | undefined;
	if (subjectCode) {
		const s = await getSubject(subjectCode);
		const links = await q<{ item_id: string; role: string }[]>(supabase.from("subject_items").select("item_id, role").eq("subject_id", s.id), "subject_items");
		roleOf = new Map(links.map((l) => [l.item_id, l.role]));
	}
	const out: string[] = [];
	for (const t of topics) {
		const own = items.filter((i) => i.topic_id === t.id && (!roleOf || roleOf.has(i.id)));
		if (roleOf && own.length === 0) continue;
		out.push(`## ${t.name} [${t.id}]`);
		for (const i of own) {
			const pre = edges.filter((e) => e.item_id === i.id).map((e) => name(e.prerequisite_id));
			const role = roleOf?.get(i.id) === "prerequisite" ? " · prerequisite" : "";
			const aka = i.aliases.length ? ` (aka ${i.aliases.join(", ")})` : "";
			out.push(
				overview
					? `- [${i.id}] ${i.name}${aka} · ${i.kind}${role}`
					: `- [${i.id}] ${i.name}${aka} · ${i.kind}${role} — ${firstLine(i.summary)}${pre.length ? ` — requires: ${pre.join(", ")}` : ""}`,
			);
		}
	}
	if (only && subjectCode && out.length === 0) return `Topic "${only.name}" has no items linked to ${normCode(subjectCode)}.`;
	if (out.length > 0 && overview) {
		out.unshift("Overview (no summaries or prerequisites). list_graph with topic gives a topic's items in full; get_item gives one item.");
	}
	if (out.length === 0) return subjectCode ? `No items linked to ${normCode(subjectCode)} yet.` : "The knowledge graph is empty.";
	return out.join("\n");
}

export const listGraph = defineTool({
	name: "list_graph",
	label: "List graph",
	description:
		"The knowledge graph. Without topic: a compact overview, i.e. topics → items (id, name, aliases, kind, role), no summaries. With topic: that topic's items in full (one-line summary, prerequisite names). With subject: only items linked to that subject.",
	parameters: Type.Object({
		subject: Type.Optional(Type.String({ description: "Course code (optional)" })),
		topic: Type.Optional(Type.String({ description: "Topic id or name: list only this topic, with summaries and prerequisites" })),
	}),
	async execute(_id, p) {
		return ok(await graphListing(p.subject, p.topic ? { topic: p.topic } : { overview: true }));
	},
});

export const getItem = defineTool({
	name: "get_item",
	label: "Get item",
	description: "Full details of an item: summary, aliases, topic, prerequisites, items that require it, subjects, sources, exam statistics, the worked examples shown for it before (show_example; newest first, at most 5).",
	parameters: Type.Object({ item: Type.String({ description: "Item id or name" }) }),
	async execute(_id, p) {
		const item = await resolveItem(p.item);
		const { topics, items } = await loadGraph();
		const name = (id: string) => items.find((i) => i.id === id)?.name ?? id;
		const edges = await allEdges();
		const [links, sources, weights, difficulties] = await Promise.all([
			q<{ role: string; proof_required: boolean; subjects: { code: string } | null }[]>(
				supabase.from("subject_items").select("role, proof_required, subjects(code)").eq("item_id", item.id) as any,
				"subject_items",
			),
			q<{ location: string; document_id: string; documents: { title: string } | null }[]>(
				supabase.from("item_sources").select("location, document_id, documents(title)").eq("item_id", item.id) as any,
				"item_sources",
			),
			q<{ subject_id: string; parts: number; points: number }[]>(supabase.from("item_exam_weight").select("*").eq("item_id", item.id), "item_exam_weight"),
			difficultiesOf([item.id]),
		]);
		const examples = earlierLine((await earlierExamples([item.id])).get(item.id));
		const out = [
			`# ${item.name} [${item.id}]`,
			`Kind: ${item.kind} (${KIND_SV[item.kind]}) · Topic: ${topics.find((t) => t.id === item.topic_id)?.name}`,
			`Aliases: ${item.aliases.join(", ") || "–"}`,
			`Requires: ${edges.filter((e) => e.item_id === item.id).map((e) => name(e.prerequisite_id)).join(", ") || "–"}`,
			`Required by: ${edges.filter((e) => e.prerequisite_id === item.id).map((e) => name(e.item_id)).join(", ") || "–"}`,
			`Subjects: ${links.map((l) => `${l.subjects?.code} (${l.role}${l.proof_required ? ", proof required" : ""})`).join(", ") || "–"}`,
			`Sources: ${sources.map((s) => `${s.location} (${s.documents?.title} [${s.document_id}])`).join("; ") || "–"}`,
			`Exams: ${weights.map((w) => `${w.parts} parts, ${w.points} p`).join("; ") || "–"}`,
			examples ?? "Earlier worked examples: –",
			`Note: ${notePath(item.id) ?? "–"}`,
			"",
			"Summary (as first written; the user may have edited the note since):",
			item.summary ?? "–",
			"",
			"Difficulties (Svårigheter):",
			...(difficulties.length
				? difficulties.map(
						(d) => `- [${d.id}] ${localDate(d.created_at)}: ${d.text}${d.resolved_at ? ` (resolved ${localDate(d.resolved_at)})` : " (open)"}`,
					)
				: ["–"]),
		];
		return ok(out.join("\n"));
	},
});

// ---------- exams ----------

export const saveExam = defineTool({
	name: "save_exam",
	label: "Save exam",
	description:
		"Save a past exam for an exam document. Replaces any exam previously saved for the same document (including its problems and tags). Returns the exam id for save_exam_problem.",
	parameters: Type.Object({
		document_id: Type.String({ description: "The exam document" }),
		solutions_document_id: Type.Optional(Type.String({ description: "Separate solutions document, if any" })),
		label: Type.String({ description: 'e.g. "Tenta 2024-01-10"' }),
		date: Type.Optional(Type.String({ description: "YYYY-MM-DD" })),
		total_points: Type.Optional(Type.Number()),
		language: Type.String({ description: 'Original language, e.g. "sv" or "en"' }),
	}),
	async execute(_id, p) {
		const doc = await getDocument(p.document_id);
		if (p.solutions_document_id) await getDocument(p.solutions_document_id);
		if (p.date && !/^\d{4}-\d{2}-\d{2}$/.test(p.date)) throw new ToolError(`Invalid date "${p.date}" (use YYYY-MM-DD).`);
		const old = await q<{ id: string }[]>(supabase.from("exams").select("id").eq("document_id", doc.id), "exams");
		let oldTagged: string[] = [];
		if (old[0]) {
			const tags = await q<{ item_id: string }[]>(
				supabase.from("problem_items").select("item_id, exam_problems!inner(exam_id)").eq("exam_problems.exam_id", old[0].id) as any,
				"problem_items",
			);
			oldTagged = tags.map((t) => t.item_id);
			await q(supabase.from("exams").delete().eq("id", old[0].id), "exams");
		}
		const exam = await q<{ id: string }>(
			supabase
				.from("exams")
				.insert({
					subject_id: doc.subject_id,
					document_id: doc.id,
					solutions_document_id: p.solutions_document_id ?? null,
					label: p.label,
					date: p.date ?? null,
					total_points: p.total_points ?? null,
					language: p.language,
				})
				.select("id")
				.single(),
			"exams",
		);
		if (oldTagged.length) await renderNotes({ items: oldTagged, subjects: [doc.subject_id] });
		return ok(`Saved exam "${p.label}" [${exam.id}]${old[0] ? " (replaced the previous version and its problems)" : ""}.`);
	},
});

export const saveExamProblem = defineTool({
	name: "save_exam_problem",
	label: "Save exam problem",
	description:
		"Save one problem part of a saved exam (one call per part: 1a, 1b, …; part omitted if the problem has no parts). Saving the same exam/number/part again replaces it. Text in Swedish; if the original is not Swedish, translate and put the original in *_original. Tag the items (ids or names, must exist) that the part examines.",
	parameters: Type.Object({
		exam_id: Type.String(),
		number: Type.Integer({ description: "Problem number" }),
		part: Type.Optional(Type.String({ description: 'Part label, e.g. "a" (omit if no parts)' })),
		stem_sv: Type.Optional(Type.String({ description: "Shared stem of the problem (same for all its parts), Swedish, LaTeX math" })),
		text_sv: Type.String({ description: "The part's text, Swedish, verbatim/translated, LaTeX math" }),
		text_original: Type.Optional(Type.String({ description: "Original text (stem + part) if translated" })),
		points: Type.Optional(Type.Number()),
		answer_sv: Type.Optional(Type.String()),
		solution_sv: Type.Optional(Type.String()),
		solution_original: Type.Optional(Type.String({ description: "Original solution if translated" })),
		page: Type.Optional(Type.Integer({ description: "Page in the exam document" })),
		has_figure: Type.Optional(Type.Boolean()),
		uncertain: Type.Optional(Type.String({ description: "What is uncertain (unreadable text, unsure translation, missing points…)" })),
		items: Type.Array(Type.String(), { description: "Item ids or names examined by this part" }),
	}),
	async execute(_id, p) {
		const exam = await q<{ id: string; subject_id: string }[]>(supabase.from("exams").select("id, subject_id").eq("id", p.exam_id), "exams");
		if (!exam[0] || !isUuid(p.exam_id)) throw new ToolError(`Unknown exam ${p.exam_id}. Call save_exam first.`);
		const itemIds = new Set<string>();
		for (const ref of p.items) itemIds.add((await resolveItem(ref)).id);
		const part = p.part?.trim().toLowerCase() || null;
		const row = {
			exam_id: p.exam_id,
			number: p.number,
			part,
			stem_sv: p.stem_sv ?? null,
			text_sv: p.text_sv,
			text_original: p.text_original ?? null,
			points: p.points ?? null,
			answer_sv: p.answer_sv ?? null,
			solution_sv: p.solution_sv ?? null,
			solution_original: p.solution_original ?? null,
			page: p.page ?? null,
			has_figure: p.has_figure ?? false,
			uncertain: p.uncertain ?? null,
		};
		let sel = supabase.from("exam_problems").select("id").eq("exam_id", p.exam_id).eq("number", p.number);
		sel = part === null ? sel.is("part", null) : sel.eq("part", part);
		const existing = await q<{ id: string }[]>(sel, "exam_problems");
		let problemId: string;
		let oldTags: string[] = [];
		if (existing[0]) {
			problemId = existing[0].id;
			oldTags = (await q<{ item_id: string }[]>(supabase.from("problem_items").select("item_id").eq("problem_id", problemId), "problem_items")).map((t) => t.item_id);
			await q(supabase.from("exam_problems").update(row).eq("id", problemId), "exam_problems");
			await q(supabase.from("problem_items").delete().eq("problem_id", problemId), "problem_items");
		} else {
			problemId = (await q<{ id: string }>(supabase.from("exam_problems").insert(row).select("id").single(), "exam_problems")).id;
		}
		if (itemIds.size) {
			await q(supabase.from("problem_items").insert([...itemIds].map((item_id) => ({ problem_id: problemId, item_id }))), "problem_items");
		}
		await renderNotes({ items: [...oldTags, ...itemIds] });
		return ok(`Saved problem ${p.number}${part ?? ""} [${problemId}] with ${itemIds.size} tagged items.`);
	},
});

/** All graph/subject tools: static ones and job-context factories. */
export const GRAPH_TOOLS = [
	saveSubject,
	setWeeklyReference,
	listSubjectsTool,
	getSubjectTool,
	listDocumentsTool,
	addCanvasDocument,
	createTopic,
	addPrerequisite,
	setPrerequisites,
	renameNode,
	moveItem,
	mergeItems,
	deleteItem,
	setSubjectItem,
	setWeekItems,
	listGraph,
	getItem,
	saveExam,
	saveExamProblem,
];

export const GRAPH_TOOL_FACTORIES: [string, (ctx: ToolContext) => ToolDefinition<any, any>][] = [
	["create_item", buildCreateItem],
	["add_item_source", buildAddItemSource],
];

