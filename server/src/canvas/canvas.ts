/**
 * Canvas reads used by the Canvas tools. Copied from the pi extension
 * ~/.pi/agent/extensions/canvas/index.ts (same behaviour); PDF text via mupdf instead of unpdf.
 * Downloads: ~/.pi/agent/canvas-cache/<courseId>_<courseName>/<file> (+ .txt for PDFs), shared with the pi extension.
 */

import { existsSync, mkdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pdfAllText } from "../documents/pdf.ts";
import { CACHE_DIR, CanvasClient, CanvasError, loadConfig } from "./api.ts";
import { fmtBytes, fmtDate, htmlToMarkdown, safeName } from "./format.ts";

// ---------- helpers ----------

export function client(signal?: AbortSignal): CanvasClient {
	const cfg = loadConfig();
	if (!cfg) throw new CanvasError("Canvas is not configured: no access token. Ask the user to run /canvas-login in pi (terminal).");
	return new CanvasClient(cfg, signal);
}

function courseLabel(c: any): string {
	return c.name ?? c.course_code ?? `course ${c.id}`;
}

async function activeCourses(api: CanvasClient): Promise<any[]> {
	const list = await api.getAll("/courses", { enrollment_state: "active", "include[]": ["term"] });
	return list.filter((c) => c && c.name);
}

function chunk<T>(arr: T[], n: number): T[][] {
	const out: T[][] = [];
	for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
	return out;
}

// ---------- canvas_courses ----------

async function listCourses(api: CanvasClient, includePast: boolean): Promise<string> {
	const active = await activeCourses(api);
	const lines = ["## Active courses", ...active.map(fmtCourse)];
	if (active.length === 0) lines.push("(none)");
	if (includePast) {
		const activeIds = new Set(active.map((c) => c.id));
		const past = (await api.getAll("/courses", { enrollment_state: "completed", "include[]": ["term"] })).filter(
			(c) => c && c.name && !activeIds.has(c.id),
		);
		lines.push("", "## Past courses", ...past.map(fmtCourse));
		if (past.length === 0) lines.push("(none)");
	}
	return lines.join("\n");
}

function fmtCourse(c: any): string {
	const term = c.term?.name ? ` — term: ${c.term.name}` : "";
	return `- [${c.id}] ${c.name} (code: ${c.course_code ?? "-"})${term}`;
}

// ---------- canvas_course_content ----------

async function modules(api: CanvasClient, cid: number): Promise<string> {
	const mods = await api.getAll(`/courses/${cid}/modules`, { "include[]": ["items", "content_details"] });
	if (mods.length === 0) return "No modules in this course.";
	const out: string[] = [];
	for (const m of mods) {
		const items = m.items ?? (m.items_url ? await api.getAll(m.items_url) : []);
		const unlock = m.unlock_at ? ` (unlocks ${fmtDate(m.unlock_at)})` : "";
		out.push(`## ${m.name}${unlock}`);
		if (items.length === 0) out.push("(no items)");
		for (const it of items) {
			const indent = "  ".repeat(it.indent ?? 0);
			let ref = "";
			switch (it.type) {
				case "File": ref = `file_id: ${it.content_id}`; break;
				case "Page": ref = `page: ${it.page_url}`; break;
				case "Assignment": case "Quiz": ref = `${it.type.toLowerCase()}_id: ${it.content_id}`; break;
				case "Discussion": ref = `discussion_id: ${it.content_id}`; break;
				case "ExternalUrl": case "ExternalTool": ref = `url: ${it.external_url ?? it.html_url}`; break;
			}
			const due = it.content_details?.due_at ? ` — due ${fmtDate(it.content_details.due_at)}` : "";
			const locked = it.content_details?.locked_for_user ? " — locked" : "";
			out.push(`${indent}- [${it.type}] ${it.title}${ref ? ` — ${ref}` : ""}${due}${locked}`);
		}
		out.push("");
	}
	return out.join("\n");
}

async function pages(api: CanvasClient, cid: number): Promise<string> {
	const list = await api.getAll(`/courses/${cid}/pages`, { sort: "title" });
	if (list.length === 0) return "No pages in this course.";
	return list.map((p) => `- ${p.title} — page: ${p.url} (updated ${fmtDate(p.updated_at)})${p.front_page ? " [front page]" : ""}`).join("\n");
}

async function page(api: CanvasClient, cid: number, id: string): Promise<string> {
	const p = await api.get(`/courses/${cid}/pages/${encodeURIComponent(id)}`);
	return `# ${p.title}\n(updated ${fmtDate(p.updated_at)})\n\n${htmlToMarkdown(p.body) || "(empty page)"}`;
}

async function syllabus(api: CanvasClient, cid: number): Promise<string> {
	const c = await api.get(`/courses/${cid}`, { "include[]": ["syllabus_body"] });
	return `# Syllabus — ${courseLabel(c)}\n\n${htmlToMarkdown(c.syllabus_body) || "(no syllabus)"}`;
}

async function announcements(api: CanvasClient, cid: number, since?: string): Promise<string> {
	const list = await api.getAll("/announcements", {
		"context_codes[]": [`course_${cid}`],
		start_date: since ?? "2000-01-01",
		end_date: new Date(Date.now() + 86400000).toISOString(),
	});
	if (list.length === 0) return "No announcements.";
	list.sort((a, b) => String(b.posted_at ?? "").localeCompare(String(a.posted_at ?? "")));
	return list
		.map((a) => `## ${a.title}\n${fmtDate(a.posted_at)} — ${a.author?.display_name ?? a.user_name ?? "?"}\n\n${htmlToMarkdown(a.message)}`)
		.join("\n\n---\n\n");
}

async function discussions(api: CanvasClient, cid: number): Promise<string> {
	const list = await api.getAll(`/courses/${cid}/discussion_topics`);
	if (list.length === 0) return "No discussions.";
	return list
		.map((d) => `- [${d.id}] ${d.title} — ${d.discussion_subentry_count ?? 0} replies, last activity ${fmtDate(d.last_reply_at ?? d.posted_at)}`)
		.join("\n");
}

async function discussion(api: CanvasClient, cid: number, id: string): Promise<string> {
	const topic = await api.get(`/courses/${cid}/discussion_topics/${encodeURIComponent(id)}`);
	const out = [`# ${topic.title}`, `${fmtDate(topic.posted_at)} — ${topic.author?.display_name ?? topic.user_name ?? "?"}`, "", htmlToMarkdown(topic.message)];
	try {
		const view = await api.get(`/courses/${cid}/discussion_topics/${encodeURIComponent(id)}/view`);
		const names = new Map<number, string>((view.participants ?? []).map((p: any) => [p.id, p.display_name]));
		const walk = (entries: any[], depth: number) => {
			for (const e of entries ?? []) {
				if (e.deleted) continue;
				const pad = "> ".repeat(depth + 1);
				const body = htmlToMarkdown(e.message).split("\n").map((l) => pad + l).join("\n");
				out.push("", `${pad}**${names.get(e.user_id) ?? "?"}** (${fmtDate(e.created_at)}):`, body);
				walk(e.replies, depth + 1);
			}
		};
		out.push("", "## Replies");
		if (!view.view?.length) out.push("(no replies)");
		walk(view.view, 0);
	} catch (err) {
		out.push("", `(could not load replies: ${(err as Error).message})`);
	}
	return out.join("\n");
}

// ---------- canvas_assignments ----------

function enrollmentScore(c: any): string {
	const e = (c.enrollments ?? []).find((x: any) => x.type === "student") ?? c.enrollments?.[0];
	if (!e) return "no grade data";
	const score = e.computed_current_score ?? null;
	const grade = e.computed_current_grade ?? null;
	if (score === null && grade === null) return "no grade yet";
	return [score !== null ? `${score}%` : null, grade ? `grade ${grade}` : null].filter(Boolean).join(", ");
}

async function gradesOverview(api: CanvasClient): Promise<string> {
	const list = (await api.getAll("/courses", { enrollment_state: "active", "include[]": ["total_scores"] })).filter((c) => c?.name);
	if (list.length === 0) return "No active courses.";
	return ["## Current totals (active courses)", ...list.map((c) => `- [${c.id}] ${c.name}: ${enrollmentScore(c)}`)].join("\n");
}

function submissionStatus(a: any): string {
	const s = a.submission;
	if (!s) return "no submission info";
	const parts: string[] = [];
	if (s.workflow_state === "graded" || s.score != null) {
		parts.push(`graded: ${s.score ?? "-"}/${a.points_possible ?? "-"}${s.grade && s.grade !== String(s.score) ? ` (${s.grade})` : ""}`);
	} else if (s.submitted_at) parts.push(`submitted ${fmtDate(s.submitted_at)}`);
	else parts.push("not submitted");
	if (s.late) parts.push("late");
	if (s.missing) parts.push("missing");
	if (s.excused) parts.push("excused");
	return parts.join(", ");
}

async function assignments(api: CanvasClient, cid: number, bucket: string, withDesc: boolean): Promise<string> {
	const [course, list] = await Promise.all([
		api.get(`/courses/${cid}`, { "include[]": ["total_scores"] }),
		api.getAll(`/courses/${cid}/assignments`, {
			"include[]": ["submission"],
			order_by: "due_at",
			bucket: bucket === "all" ? undefined : bucket,
		}),
	]);
	const out = [`# Assignments — ${courseLabel(course)} (${bucket})`, `Current total: ${enrollmentScore(course)}`, ""];
	if (list.length === 0) out.push("No assignments.");
	for (const a of list) {
		out.push(`- [${a.id}] ${a.name} — due ${fmtDate(a.due_at)} — ${a.points_possible ?? "-"} pts — ${submissionStatus(a)}`);
		if (withDesc) {
			const d = htmlToMarkdown(a.description);
			if (d) out.push("", d.split("\n").map((l) => `    ${l}`).join("\n"), "");
		}
	}
	return out.join("\n");
}

// ---------- canvas_upcoming ----------

async function upcoming(api: CanvasClient, start?: string, end?: string, cid?: number): Promise<string> {
	const startDate = start ?? new Date().toISOString();
	const endDate = end ?? new Date(new Date(startDate).getTime() + 7 * 86400000).toISOString();
	const courses = cid ? [await api.get(`/courses/${cid}`)] : await activeCourses(api);
	const names = new Map<string, string>(courses.map((c) => [`course_${c.id}`, courseLabel(c)]));
	const items: { at: string; line: string }[] = [];
	for (const codes of chunk([...names.keys()], 10)) {
		for (const type of ["event", "assignment"] as const) {
			const evs = await api.getAll("/calendar_events", { type, "context_codes[]": codes, start_date: startDate, end_date: endDate });
			for (const e of evs) {
				const course = names.get(e.context_code) ?? e.context_name ?? e.context_code;
				if (type === "event") {
					const endT = e.end_at && e.end_at !== e.start_at ? `–${fmtDate(e.end_at).slice(-5)}` : "";
					const loc = e.location_name ? ` @ ${e.location_name}` : "";
					items.push({ at: e.start_at ?? "", line: `- ${fmtDate(e.start_at)}${endT} [${course}] ${e.title}${loc}` });
				} else {
					const a = e.assignment ?? e;
					items.push({ at: a.due_at ?? e.start_at ?? "", line: `- ${fmtDate(a.due_at ?? e.start_at)} [${course}] DUE: ${e.title} (assignment_id: ${a.id})` });
				}
			}
		}
	}
	items.sort((a, b) => a.at.localeCompare(b.at));
	const header = `# Upcoming ${fmtDate(startDate)} → ${fmtDate(endDate)}`;
	return [header, ...(items.length ? items.map((i) => i.line) : ["Nothing scheduled in this range."])].join("\n");
}

// ---------- canvas_files ----------

async function listFiles(api: CanvasClient, cid: number, folder?: string, search?: string): Promise<string> {
	let folders: any[], files: any[];
	try {
		[folders, files] = await Promise.all([
			api.getAll(`/courses/${cid}/folders`),
			api.getAll(`/courses/${cid}/files`, { search_term: search && search.length >= 2 ? search : undefined, sort: "name" }),
		]);
	} catch (err) {
		throw new CanvasError(
			`${(err as Error).message}\nHint: the Files area may be hidden for students. Use canvas_course_content type=modules to find file_ids, then canvas_files action=download.`,
		);
	}
	const fname = new Map<number, string>(folders.map((f) => [f.id, String(f.full_name ?? f.name).replace(/^course files\/?/, "/")]));
	let rows = files.map((f) => ({ f, path: fname.get(f.folder_id) ?? "?" }));
	if (folder) rows = rows.filter((r) => r.path.toLowerCase().includes(folder.toLowerCase()));
	if (rows.length === 0) return "No files found.";
	rows.sort((a, b) => (a.path + a.f.display_name).localeCompare(b.path + b.f.display_name));
	return rows
		.map(({ f, path }) => `- [${f.id}] ${f.display_name} — ${fmtBytes(f.size)} — updated ${fmtDate(f.updated_at)} — folder: ${path || "/"}${f.locked_for_user ? " — locked" : ""}`)
		.join("\n");
}

export interface CachedFile {
	/** Canvas file object (display_name, size, updated_at, content-type, …) */
	file: any;
	/** Absolute path in the Canvas cache */
	path: string;
	isPdf: boolean;
	/** true = the cached copy was already up to date (not downloaded) */
	fresh: boolean;
}

/** Download a Canvas file into the shared Canvas cache (re-downloads only if changed). */
export async function downloadToCache(api: CanvasClient, fileId: number, cid: number): Promise<CachedFile> {
	const file = await api.get(`/files/${fileId}`);
	if (!file.url) throw new CanvasError(`File ${fileId} (${file.display_name}) is locked or has no download URL.`);

	// Cache folder: <courseId>_<courseName>, or just <courseId> if the course isn't accessible.
	let dirName = String(cid);
	try {
		const c = await api.get(`/courses/${cid}`);
		dirName = `${cid}_${safeName(courseLabel(c))}`;
	} catch {}
	const dir = join(CACHE_DIR, dirName);
	mkdirSync(dir, { recursive: true });
	const path = join(dir, safeName(file.display_name ?? file.filename ?? `file_${fileId}`));
	const isPdf = /pdf/i.test(file["content-type"] ?? "") || /\.pdf$/i.test(path);

	const remoteTime = file.updated_at ? new Date(file.updated_at) : new Date();
	const fresh = existsSync(path) && statSync(path).mtime.getTime() >= remoteTime.getTime();
	if (!fresh) {
		const buf = new Uint8Array(await api.download(file.url));
		writeFileSync(path, buf);
		utimesSync(path, remoteTime, remoteTime);
	}
	return { file, path, isPdf, fresh };
}

async function downloadFile(api: CanvasClient, fileId: number, cid: number): Promise<string> {
	const { file, path, isPdf, fresh } = await downloadToCache(api, fileId, cid);
	const txtPath = isPdf ? path.replace(/\.pdf$/i, "") + ".txt" : undefined;
	const out = [`${fresh ? "Cached (up to date)" : "Downloaded"}: ${path}`, `(${fmtBytes(file.size)}, updated ${fmtDate(file.updated_at)})`];
	if (txtPath) {
		if (!fresh || !existsSync(txtPath)) {
			try {
				const { pages: totalPages, text, empty } = pdfAllText(path);
				writeFileSync(txtPath, text, "utf8");
				out.push(`Extracted text (${totalPages} pages): ${txtPath}`);
				if (empty) out.push("Warning: no text found — the PDF is probably scanned images.");
			} catch (err) {
				out.push(`PDF text extraction failed: ${(err as Error).message}`);
			}
		} else out.push(`Extracted text: ${txtPath}`);
		out.push("Note: formulas in extracted PDF text may be garbled.");
	}
	return out.join("\n");
}

export {
	announcements,
	assignments,
	courseLabel,
	discussion,
	discussions,
	downloadFile,
	gradesOverview,
	listCourses,
	listFiles,
	modules,
	page,
	pages,
	syllabus,
	upcoming,
};
