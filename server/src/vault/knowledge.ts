/**
 * Knowledge-graph notes in the vault (D11, plan A3), written one-way from Supabase:
 *   Kunskap/<Topic>/<Topic>.md, Kunskap/<Topic>/<Item>.md, Subjects/<CODE>.md
 * Notes are found by frontmatter `id` (index built by scanning on start). The Engine owns the
 * frontmatter and the parts between the engine markers; everything else is left untouched.
 * All writes go through the normal vault auto-sync (the file watcher).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import matter from "gray-matter";
import { config } from "../config.ts";
import { safeFileName, vaultAbs } from "../documents/material.ts";
import {
	allEdges,
	type DocumentRow,
	documentCoverage,
	fmtRanges,
	getSubjectById,
	type Item,
	listDocuments,
	loadGraph,
	q,
	type Subject,
	type Topic,
	weekItems,
	weeklyReference,
} from "../graph/store.ts";
import { difficultiesOf, LEVEL_KEY, LEVELS, levelValue, localDate, masteryOf } from "../mastery/store.ts";
import { supabase } from "../supabase.ts";
import { emitGraphChanged } from "../events.ts";

export const KNOWLEDGE_DIR = "Kunskap";
export const SUBJECTS_DIR = "Subjects";
const START = "<!-- engine:start (genereras, ändra inte) -->";
const END = "<!-- engine:end -->";
const START_RE = /<!--\s*engine:start[^>]*-->/;
const END_RE = /<!--\s*engine:end\s*-->/;

export const KIND_SV: Record<string, string> = { definition: "definition", theorem: "sats", method: "metod" };

// ---------- id → note path index ----------

const index = new Map<string, string>();

function scanDir(rel: string): void {
	const abs = path.join(config.vaultPath, rel);
	if (!existsSync(abs)) return;
	for (const entry of readdirSync(abs, { withFileTypes: true })) {
		const childRel = `${rel}/${entry.name}`;
		if (entry.isDirectory()) scanDir(childRel);
		else if (entry.name.endsWith(".md")) {
			try {
				const id = matter(readFileSync(path.join(abs, entry.name), "utf8")).data.id;
				if (typeof id === "string" && id) index.set(id, childRel);
			} catch {
				// unreadable frontmatter: ignore
			}
		}
	}
}

/** Build the id → path index by scanning Kunskap/ and Subjects/. */
export function buildNoteIndex(): void {
	index.clear();
	scanDir(KNOWLEDGE_DIR);
	scanDir(SUBJECTS_DIR);
	console.log(`[knowledge] note index: ${index.size} notes`);
}

/** Current path of a note by id (rescans once if the indexed file is gone, e.g. moved in Obsidian). */
function locate(id: string): string | undefined {
	const rel = index.get(id);
	if (!rel) return undefined; // the index is complete after start; new notes are added on write
	if (existsSync(vaultAbs(rel))) return rel;
	buildNoteIndex();
	const again = index.get(id);
	return again && existsSync(vaultAbs(again)) ? again : undefined;
}

// ---------- serialised writes ----------

let chain: Promise<unknown> = Promise.resolve();
function serial<T>(fn: () => Promise<T>): Promise<T> {
	const run = chain.then(fn, fn);
	chain = run.catch(() => undefined);
	return run;
}

// ---------- note text helpers ----------

const link = (name: string) => `[[${name}]]`;
const cell = (s: string | null | undefined) => (s ?? "").replace(/\r?\n/g, "<br>").replace(/\|/g, "\\|").trim();

function block(content: string): string {
	return `${START}\n${content.trim()}\n${END}`;
}

/**
 * Replace the engine block in section `## heading` (insert it under the heading if missing;
 * append the section, or insert it before `beforeHeading`, if the heading is missing).
 */
function setSectionBlock(body: string, heading: string, content: string, beforeHeading?: string): string {
	const lines = body.split(/\r?\n/);
	const h = lines.findIndex((l) => l.trim() === `## ${heading}`);
	if (h === -1) {
		const section = [`## ${heading}`, block(content)];
		const b = beforeHeading ? lines.findIndex((l) => l.trim() === `## ${beforeHeading}`) : -1;
		if (b === -1) return `${body.trimEnd()}\n${section.join("\n")}\n`;
		lines.splice(b, 0, ...section);
		return lines.join("\n");
	}
	let end = lines.findIndex((l, i) => i > h && /^##\s/.test(l));
	if (end === -1) end = lines.length;
	const s = lines.findIndex((l, i) => i > h && i < end && START_RE.test(l));
	const e = s === -1 ? -1 : lines.findIndex((l, i) => i > s && i < end && END_RE.test(l));
	if (s !== -1 && e !== -1) lines.splice(s, e - s + 1, block(content));
	else lines.splice(h + 1, 0, block(content));
	return lines.join("\n");
}

/** Replace the first engine block anywhere in the body (subject note), or prepend one. */
function setTopBlock(body: string, content: string): string {
	const s = body.search(START_RE);
	const endMatch = END_RE.exec(body.slice(Math.max(s, 0)));
	if (s === -1 || !endMatch) return `${block(content)}\n\n${body.trimStart()}`;
	const e = s + endMatch.index + endMatch[0].length;
	return body.slice(0, s) + block(content) + body.slice(e);
}

function writeNote(rel: string, data: Record<string, unknown>, body: string): void {
	const abs = vaultAbs(rel);
	mkdirSync(path.dirname(abs), { recursive: true });
	const text = matter.stringify(`${body.trim()}\n`, data);
	if (existsSync(abs) && readFileSync(abs, "utf8") === text) return;
	writeFileSync(abs, text, "utf8");
}

function removeEmptyDirs(relDir: string): void {
	let dir = relDir;
	while (dir && dir !== KNOWLEDGE_DIR && dir !== SUBJECTS_DIR && dir !== ".") {
		const abs = vaultAbs(dir);
		if (!existsSync(abs) || readdirSync(abs).length > 0) return;
		rmdirSync(abs);
		dir = path.posix.dirname(dir);
	}
}

/** Move note `id` to `target` if it lives elsewhere. Returns the existing body (or undefined for a new note). */
function moveTo(id: string, target: string): string | undefined {
	const cur = locate(id);
	if (!cur) return undefined;
	if (cur !== target) {
		const absTarget = vaultAbs(target);
		if (existsSync(absTarget)) {
			const otherId = matter(readFileSync(absTarget, "utf8")).data.id;
			if (otherId && otherId !== id) throw new Error(`Cannot move ${cur} → ${target}: a different note already exists there.`);
		}
		mkdirSync(path.dirname(absTarget), { recursive: true });
		renameSync(vaultAbs(cur), absTarget);
		index.set(id, target);
		removeEmptyDirs(path.posix.dirname(cur));
	}
	return matter(readFileSync(vaultAbs(target), "utf8")).content;
}

export const topicNotePath = (t: Topic) => `${KNOWLEDGE_DIR}/${safeFileName(t.name)}/${safeFileName(t.name)}.md`;
export const itemNotePath = (t: Topic, i: Item) => `${KNOWLEDGE_DIR}/${safeFileName(t.name)}/${safeFileName(i.name)}.md`;
export const subjectNotePath = (s: Subject) => `${SUBJECTS_DIR}/${safeFileName(s.code)}.md`;

// ---------- data for rendering ----------

interface SubjectLink {
	item_id: string;
	role: string;
	proof_required: boolean;
	subjects: { code: string } | null;
}

async function subjectLinks(itemIds: string[]): Promise<SubjectLink[]> {
	if (itemIds.length === 0) return [];
	return q<SubjectLink[]>(
		supabase.from("subject_items").select("item_id, role, proof_required, subjects(code)").in("item_id", itemIds) as any,
		"subject_items",
	);
}

// ---------- renderers ----------

async function renderItemNow(itemId: string): Promise<void> {
	const { topics, items } = await loadGraph();
	const item = items.find((i) => i.id === itemId);
	if (!item) return;
	const topic = topics.find((t) => t.id === item.topic_id)!;
	const name = (id: string) => items.find((i) => i.id === id)?.name;

	const [edges, links, sources, weights, mastery, difficulties] = await Promise.all([
		q<{ prerequisite_id: string }[]>(supabase.from("item_prerequisites").select("prerequisite_id").eq("item_id", itemId), "prereqs"),
		subjectLinks([itemId]),
		q<{ location: string; documents: { title: string } | null }[]>(
			supabase.from("item_sources").select("location, documents(title)").eq("item_id", itemId) as any,
			"item_sources",
		),
		q<{ parts: number; points: number; subject_id: string }[]>(
			supabase.from("item_exam_weight").select("parts, points, subject_id").eq("item_id", itemId),
			"item_exam_weight",
		),
		masteryOf([itemId]),
		difficultiesOf([itemId]),
	]);
	const prereqNames = edges.map((e) => name(e.prerequisite_id)).filter((n): n is string => !!n).sort((a, b) => a.localeCompare(b, "sv"));
	const codes = links.map((l) => l.subjects?.code).filter((c): c is string => !!c).sort();

	const kallor: string[] = [];
	const locs = [...new Set(sources.map((s) => s.location || s.documents?.title || "").filter(Boolean))];
	if (locs.length) kallor.push(`- ${locs.join(" · ")}`);
	for (const l of links.filter((l) => l.proof_required && l.subjects)) kallor.push(`- Krävs bevis på tentan (${l.subjects!.code})`);
	for (const w of weights) {
		const subj = await subjectCode(w.subject_id);
		kallor.push(`- Tentor: ${w.parts} deluppgift${w.parts === 1 ? "" : "er"}, ${fmtNum(w.points)} p (${subj})`);
	}
	if (kallor.length === 0) kallor.push("- (inga källor ännu)");

	const target = itemNotePath(topic, item);
	const existing = moveTo(item.id, target);
	let body =
		existing ??
		[`## Sammanfattning`, item.summary?.trim() ?? "", `## Källor`, block(""), `## Lärt mig`, ``, `## Svårigheter`, ``].join("\n");
	body = setSectionBlock(body, "Källor", kallor.join("\n"), "Lärt mig");

	// Svårigheter: open ones first (by date), then resolved ones struck through.
	const byDate = (a: { created_at: string }, b: { created_at: string }) => a.created_at.localeCompare(b.created_at);
	const open = difficulties.filter((d) => !d.resolved_at).sort(byDate);
	const resolved = difficulties.filter((d) => d.resolved_at).sort(byDate);
	const diffLines = [
		...open.map((d) => `- ${localDate(d.created_at)}: ${d.text}`),
		...resolved.map((d) => `- ~~${localDate(d.created_at)}: ${d.text}~~ (löst ${localDate(d.resolved_at!)})`),
	];
	body = setSectionBlock(body, "Svårigheter", diffLines.join("\n"));

	const masteryData: Record<string, string> = {};
	for (const l of LEVELS) masteryData[LEVEL_KEY[l]] = levelValue(mastery.find((m) => m.level === l));
	const latest = mastery.map((m) => m.assessed_at).sort().pop();

	const data: Record<string, unknown> = {
		id: item.id,
		kind: item.kind,
		topic: link(topic.name),
		prerequisites: prereqNames.map(link),
		subjects: codes,
		aliases: item.aliases ?? [],
		mastery: masteryData,
		...(latest ? { assessed: localDate(latest) } : {}),
	};
	writeNote(target, data, body);
	index.set(item.id, target);
}

const codeCache = new Map<string, string>();
async function subjectCode(subjectId: string): Promise<string> {
	if (!codeCache.has(subjectId)) codeCache.set(subjectId, (await getSubjectById(subjectId)).code);
	return codeCache.get(subjectId)!;
}

const fmtNum = (n: number | string) => {
	const v = Number(n);
	return Number.isInteger(v) ? String(v) : v.toLocaleString("sv-SE");
};

async function renderTopicNow(topicId: string): Promise<void> {
	const { topics, items } = await loadGraph();
	const topic = topics.find((t) => t.id === topicId);
	if (!topic) return;
	const own = items.filter((i) => i.topic_id === topicId).sort((a, b) => a.name.localeCompare(b.name, "sv"));
	const ownIds = new Set(own.map((i) => i.id));
	const topicOf = new Map(items.map((i) => [i.id, i.topic_id]));
	const topicName = (id: string | undefined) => topics.find((t) => t.id === id)?.name;

	const [edges, links] = await Promise.all([allEdges(), subjectLinks(own.map((i) => i.id))]);
	const buildsOn = new Set<string>();
	const usedBy = new Set<string>();
	for (const e of edges) {
		if (ownIds.has(e.item_id) && !ownIds.has(e.prerequisite_id)) {
			const n = topicName(topicOf.get(e.prerequisite_id));
			if (n) buildsOn.add(n);
		}
		if (ownIds.has(e.prerequisite_id) && !ownIds.has(e.item_id)) {
			const n = topicName(topicOf.get(e.item_id));
			if (n) usedBy.add(n);
		}
	}
	const codes = [...new Set(links.map((l) => l.subjects?.code).filter((c): c is string => !!c))].sort();
	const sortSv = (s: Set<string>) => [...s].sort((a, b) => a.localeCompare(b, "sv"));

	const itemLines = own.length ? own.map((i) => `- ${link(i.name)} · ${KIND_SV[i.kind] ?? i.kind}`) : ["- (inga moment ännu)"];
	const kopplingar = [
		`- Bygger på: ${buildsOn.size ? sortSv(buildsOn).map(link).join(", ") : "–"}`,
		`- Används av: ${usedBy.size ? sortSv(usedBy).map(link).join(", ") : "–"}`,
	];

	const target = topicNotePath(topic);
	const existing = moveTo(topic.id, target);
	let body =
		existing ??
		[`## Sammanfattning`, topic.summary?.trim() ?? "", `## Moment`, block(""), `## Kopplingar`, block("")].join("\n");
	body = setSectionBlock(body, "Moment", itemLines.join("\n"), "Kopplingar");
	body = setSectionBlock(body, "Kopplingar", kopplingar.join("\n"));
	writeNote(target, { id: topic.id, subjects: codes }, body);
	index.set(topic.id, target);
}

const DOC_KIND_SV: Record<string, string> = {
	lecture_notes: "föreläsningsanteckningar",
	book: "bok",
	exam: "tenta",
	exam_solutions: "tentalösningar",
	course_page: "kurssida",
	photos: "foton",
	other: "övrigt",
};

async function renderSubjectNow(subjectId: string): Promise<void> {
	const s = await getSubjectById(subjectId);
	codeCache.set(s.id, s.code);
	const { items } = await loadGraph();
	const name = (id: string) => items.find((i) => i.id === id)?.name ?? "?";
	const [weeks, wItems, links, weights, docs] = await Promise.all([
		weeklyReference(s.id),
		weekItems(s.id),
		q<{ item_id: string; role: string; proof_required: boolean }[]>(
			supabase.from("subject_items").select("item_id, role, proof_required").eq("subject_id", s.id),
			"subject_items",
		),
		q<{ item_id: string; parts: number; points: number }[]>(
			supabase.from("item_exam_weight").select("item_id, parts, points").eq("subject_id", s.id).order("points", { ascending: false }).order("parts", { ascending: false }).limit(25),
			"item_exam_weight",
		),
		listDocuments(s.id),
	]);

	const out: string[] = [`# ${s.code}${s.name ? ` – ${s.name}` : ""}`, ""];
	const info = s.exam_info ?? {};
	out.push("## Kursinfo");
	out.push(`- **Tentor:** ${s.exam_dates.length ? s.exam_dates.join(", ") : "–"}`);
	if (info.format) out.push(`- **Upplägg:** ${info.format}`);
	if (info.total_points !== undefined && info.total_points !== null) out.push(`- **Totalpoäng:** ${fmtNum(info.total_points)}`);
	if (info.grade_limits) out.push(`- **Betygsgränser:** ${info.grade_limits}`);
	if (info.aids) out.push(`- **Hjälpmedel:** ${info.aids}`);
	if (info.notes) out.push(`- **Övrigt:** ${info.notes}`);
	if (s.canvas_course_ids.length) out.push(`- **Canvas:** ${s.canvas_course_ids.join(", ")}`);
	out.push("");

	out.push("## Lärandemål", s.learning_objectives?.trim() || "–", "");

	out.push("## Bevis som krävs");
	const proofs = s.required_proofs ?? [];
	if (proofs.length) for (const p of proofs) out.push(`- ${p.text}${p.refs ? ` (${p.refs})` : ""}`);
	else out.push("–");
	const proofItems = links.filter((l) => l.proof_required).map((l) => name(l.item_id)).sort((a, b) => a.localeCompare(b, "sv"));
	if (proofItems.length) out.push("", `Kopplade moment: ${proofItems.map(link).join(", ")}`);
	out.push("");

	out.push("## Veckoplan");
	if (weeks.length) {
		out.push("| Vecka | Datum | Läsanvisningar | Moment | Rekommenderade uppgifter |", "|---|---|---|---|---|");
		for (const w of weeks) {
			const its = wItems.filter((x) => x.week === w.week).map((x) => name(x.item_id)).sort((a, b) => a.localeCompare(b, "sv"));
			out.push(`| ${w.week} | ${cell(w.dates)} | ${cell(w.readings)} | ${its.map(link).join(", ")} | ${cell(w.exercise_refs)} |`);
		}
	} else out.push("–");
	out.push("");

	out.push("## Mest examinerat");
	if (weights.length) {
		out.push("| # | Moment | Deluppgifter | Poäng |", "|---|---|---|---|");
		weights.forEach((w, i) => out.push(`| ${i + 1} | ${link(name(w.item_id))} | ${w.parts} | ${fmtNum(w.points)} |`));
	} else out.push("–");
	out.push("");

	const contentCount = links.filter((l) => l.role === "content").length;
	out.push(`Moment i kursen: ${contentCount} · förkunskaper: ${links.length - contentCount}`, "");

	out.push("## Dokument");
	if (docs.length) {
		const cov = await documentCoverage(docs);
		for (const d of docs as DocumentRow[]) {
			const ranges = cov.get(d.id)?.ranges ?? [];
			const file = d.material_path ? ` · \`${d.material_path}\`` : "";
			const pages = d.page_count ? ` · ${d.page_count} s.` : "";
			const status = d.extracted_at ? "extraherad" : ranges.length ? `delvis extraherad: s. ${fmtRanges(ranges)} av ${d.page_count ?? "?"}` : "ej extraherad";
			out.push(`- ${d.title} (${DOC_KIND_SV[d.kind] ?? d.kind}${pages}, ${status})${file}`);
		}
	} else out.push("–");

	const target = subjectNotePath(s);
	const existing = moveTo(s.id, target);
	let body = existing ?? `${block("")}\n\n## Mina anteckningar\n`;
	body = setTopBlock(body, out.join("\n"));
	writeNote(target, { id: s.id, code: s.code, canvas_course_ids: s.canvas_course_ids }, body);
	index.set(s.id, target);
}

// ---------- public API ----------

/** Re-render notes (serialised). Missing rows are skipped. */
export function renderNotes(ids: { items?: Iterable<string>; topics?: Iterable<string>; subjects?: Iterable<string> }): Promise<void> {
	return serial(async () => {
		for (const id of new Set(ids.topics ?? [])) await renderTopicNow(id);
		for (const id of new Set(ids.items ?? [])) await renderItemNow(id);
		for (const id of new Set(ids.subjects ?? [])) await renderSubjectNow(id);
		// Every graph/mastery/difficulty write re-renders notes: open course graphs refetch.
		emitGraphChanged();
	});
}

/** Delete the note of a removed topic/item. */
export function deleteNote(id: string): Promise<void> {
	return serial(async () => {
		const rel = locate(id);
		if (!rel) return;
		unlinkSync(vaultAbs(rel));
		index.delete(id);
		removeEmptyDirs(path.posix.dirname(rel));
	});
}

/** Current vault path of a note by id. */
export function notePath(id: string): string | undefined {
	return locate(id);
}
