/** The 5 read-only Canvas tools, same names and behaviour as the pi extension. */

import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { ok, stringEnum } from "../tools/util.ts";
import { CanvasError } from "./api.ts";
import { announcements, assignments, client, discussion, discussions, downloadFile, gradesOverview, listCourses, listFiles, modules, page, pages, syllabus, upcoming } from "./canvas.ts";

export const canvasCourses = defineTool({
	name: "canvas_courses",
	label: "Canvas courses",
	description: "List the user's Chalmers Canvas courses (id, name, code, term). Active courses by default; include_past adds completed ones. Read-only.",
	promptSnippet: "List the user's Canvas courses (ids needed by the other canvas_* tools)",
	parameters: Type.Object({
		include_past: Type.Optional(Type.Boolean({ description: "Also list completed/past courses (default false)" })),
	}),
	async execute(_id, params, signal) {
		return ok(await listCourses(client(signal), params.include_past ?? false));
	},
});

export const canvasCourseContent = defineTool({
	name: "canvas_course_content",
	label: "Canvas content",
	description:
		"Read content of a Canvas course. type: modules (structure with item ids/links), pages (list), page (one page as Markdown; id = page url slug), syllabus, announcements (optional since = ISO date), discussions (list), discussion (one topic with replies; id = discussion id). Output truncated to 50KB/2000 lines. Read-only.",
	promptSnippet: "Read Canvas course modules, pages, syllabus, announcements and discussions",
	parameters: Type.Object({
		course_id: Type.Number({ description: "Canvas course id (from canvas_courses)" }),
		type: stringEnum(["modules", "pages", "page", "syllabus", "announcements", "discussions", "discussion"] as const),
		id: Type.Optional(Type.String({ description: "Page url slug (type=page) or discussion id (type=discussion)" })),
		since: Type.Optional(Type.String({ description: "ISO date; only announcements posted after this (type=announcements)" })),
	}),
	async execute(_id, p, signal) {
		const api = client(signal);
		const needId = () => {
			if (!p.id) throw new CanvasError(`type=${p.type} requires 'id'.`);
			return p.id;
		};
		switch (p.type) {
			case "modules": return ok(await modules(api, p.course_id));
			case "pages": return ok(await pages(api, p.course_id));
			case "page": return ok(await page(api, p.course_id, needId()));
			case "syllabus": return ok(await syllabus(api, p.course_id));
			case "announcements": return ok(await announcements(api, p.course_id, p.since));
			case "discussions": return ok(await discussions(api, p.course_id));
			case "discussion": return ok(await discussion(api, p.course_id, needId()));
		}
	},
});

export const canvasAssignments = defineTool({
	name: "canvas_assignments",
	label: "Canvas assignments",
	description:
		"List assignments of a Canvas course with due dates, points, submission status and the user's score/grade, plus the course's current total. Without course_id: current total grade for every active course. Read-only.",
	promptSnippet: "List Canvas assignments, deadlines, submission status and grades",
	parameters: Type.Object({
		course_id: Type.Optional(Type.Number({ description: "Canvas course id. Omit for a grade overview of all active courses." })),
		bucket: Type.Optional(stringEnum(["upcoming", "past", "overdue", "unsubmitted", "all"] as const, { description: "Filter (default all)" })),
		include_description: Type.Optional(Type.Boolean({ description: "Include assignment descriptions as Markdown (default false)" })),
	}),
	async execute(_id, p, signal) {
		const api = client(signal);
		if (p.course_id === undefined) return ok(await gradesOverview(api));
		return ok(await assignments(api, p.course_id, p.bucket ?? "all", p.include_description ?? false));
	},
});

export const canvasUpcoming = defineTool({
	name: "canvas_upcoming",
	label: "Canvas upcoming",
	description:
		"Calendar events and assignment due dates in a date range (default: now to +7 days), across all active courses or one course. Times in Swedish local time. Read-only.",
	promptSnippet: "List upcoming Canvas calendar events and deadlines in a date range",
	parameters: Type.Object({
		start_date: Type.Optional(Type.String({ description: "ISO date/time (default now)" })),
		end_date: Type.Optional(Type.String({ description: "ISO date/time (default start + 7 days)" })),
		course_id: Type.Optional(Type.Number({ description: "Limit to one course (default all active courses)" })),
	}),
	async execute(_id, p, signal) {
		return ok(await upcoming(client(signal), p.start_date, p.end_date, p.course_id));
	},
});

export const canvasFiles = defineTool({
	name: "canvas_files",
	label: "Canvas files",
	description:
		"List or download Canvas course files. Always needs course_id. action=list: optional folder substring filter, optional search term). action=download needs file_id and course_id (the course the file belongs to; for links /courses/<course_id>/files/<file_id> take it from the link, which may differ from the current course): saves to ~/.pi/agent/canvas-cache/<courseId>_<courseName>/ (re-downloads only if changed) and, for PDFs, writes extracted text to a .txt next to it. Returns local paths; use read on them. Read-only.",
	promptSnippet: "List and download Canvas course files (PDFs also get extracted .txt)",
	parameters: Type.Object({
		action: stringEnum(["list", "download"] as const),
		course_id: Type.Number({ description: "Course id (list: course to list; download: course the file belongs to)" }),
		folder: Type.Optional(Type.String({ description: "list: only files whose folder path contains this text" })),
		search: Type.Optional(Type.String({ description: "list: file name search term (min 2 chars)" })),
		file_id: Type.Optional(Type.Number({ description: "download: Canvas file id" })),
	}),
	async execute(_id, p, signal) {
		const api = client(signal);
		if (p.action === "list") {
			return ok(await listFiles(api, p.course_id, p.folder, p.search));
		}
		if (p.file_id === undefined) throw new CanvasError("action=download requires file_id.");
		return ok(await downloadFile(api, p.file_id, p.course_id));
	},
});

export const CANVAS_TOOLS = [canvasCourses, canvasCourseContent, canvasAssignments, canvasUpcoming, canvasFiles];
