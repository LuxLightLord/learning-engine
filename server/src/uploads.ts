/** register_upload (plan C7): files inbox uploads under a subject as one document. */
import { existsSync, mkdirSync, renameSync } from "node:fs";
import path from "node:path";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { IMAGE_EXT, INBOX_DIR, safeFileName, subjectMaterialDir, uniqueName, vaultAbs } from "./documents/material.ts";
import { pdfPageCount } from "./documents/pdf.ts";
import { type DocumentRow, getSubject, q } from "./graph/store.ts";
import { supabase } from "./supabase.ts";
import { ok, stringEnum, ToolError } from "./tools/util.ts";
import { renderNotes } from "./vault/knowledge.ts";

export const registerUpload = defineTool({
	name: "register_upload",
	label: "Register upload",
	description:
		"File uploaded attachments (paths in Material/_inbox/ from 'Bifogade filer') under a subject and register them as ONE document: either one PDF, or a set of photos in page order (e.g. all photos of one lecture). Moves them to Material/<CODE>/uploads/.",
	parameters: Type.Object({
		paths: Type.Array(Type.String(), { minItems: 1, description: "Inbox paths: one PDF, or one or more photos in page order" }),
		subject: Type.String({ description: "Course code" }),
		kind: stringEnum(["lecture_notes", "book", "exam", "exam_solutions", "course_page", "photos", "other"] as const, {
			description: "Document kind (photos of lecture notes: photos)",
		}),
		title: Type.String({ description: 'Short title, e.g. "Föreläsning 9/11 (foton)"' }),
	}),
	async execute(_id, p) {
		const s = await getSubject(p.subject);
		for (const rel of p.paths) {
			if (!rel.replace(/\\/g, "/").startsWith(`${INBOX_DIR}/`)) throw new ToolError(`Not an inbox path: ${rel}`);
			if (!existsSync(vaultAbs(rel))) throw new ToolError(`File not found: ${rel}`);
		}
		const pdfs = p.paths.filter((x) => /\.pdf$/i.test(x));
		const images = p.paths.filter((x) => IMAGE_EXT.test(x));
		if (pdfs.length && images.length) throw new ToolError("Register a PDF and photos as separate documents.");
		if (pdfs.length > 1) throw new ToolError("One PDF per document: call register_upload once per PDF.");
		if (pdfs.length + images.length !== p.paths.length) throw new ToolError("Only PDFs and photos can be registered.");

		const baseRel = subjectMaterialDir(s.code, "uploads");
		const baseAbs = vaultAbs(baseRel);
		mkdirSync(baseAbs, { recursive: true });
		let materialPath: string;
		let pageCount: number;
		if (pdfs.length) {
			const name = uniqueName(baseAbs, path.posix.basename(pdfs[0].replace(/\\/g, "/")));
			materialPath = `${baseRel}/${name}`;
			renameSync(vaultAbs(pdfs[0]), vaultAbs(materialPath));
			pageCount = pdfPageCount(vaultAbs(materialPath));
		} else {
			const folder = uniqueName(baseAbs, safeFileName(p.title));
			materialPath = `${baseRel}/${folder}`;
			mkdirSync(vaultAbs(materialPath), { recursive: true });
			images.forEach((img, i) => {
				const name = `${String(i + 1).padStart(2, "0")} ${path.posix.basename(img.replace(/\\/g, "/"))}`;
				renameSync(vaultAbs(img), vaultAbs(`${materialPath}/${name}`));
			});
			pageCount = images.length;
		}
		const doc = await q<DocumentRow>(
			supabase
				.from("documents")
				.insert({ subject_id: s.id, kind: p.kind, title: p.title, origin: "upload", material_path: materialPath, page_count: pageCount })
				.select("*")
				.single(),
			"documents",
		);
		await renderNotes({ subjects: [s.id] });
		return ok(`Registered ${doc.title} [${doc.id}] (${doc.kind}, ${pageCount} ${pdfs.length ? "pages" : "photos"}) at ${materialPath}.`);
	},
});
