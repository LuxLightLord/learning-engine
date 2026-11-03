import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { getDocument } from "../graph/store.ts";
import { ok, stringEnum, ToolError } from "../tools/util.ts";
import { IMAGE_EXT, photoSetFiles, vaultAbs } from "./material.ts";
import { pdfPageCount, pdfPageText, renderPdfPage } from "./pdf.ts";

export const MAX_IMAGES_PER_CALL = 8;

/** "1-3,7" → [1,2,3,7] (1-based, within 1..max). */
export function parsePages(spec: string, max: number): number[] {
	const out = new Set<number>();
	for (const part of spec.split(",").map((s) => s.trim()).filter(Boolean)) {
		const m = part.match(/^(\d+)(?:\s*-\s*(\d+))?$/);
		if (!m) throw new ToolError(`Invalid page spec "${part}" (use e.g. "1-3,7").`);
		const a = Number(m[1]);
		const b = m[2] ? Number(m[2]) : a;
		if (a < 1 || b < a || b > max) throw new ToolError(`Pages ${part} out of range (document has ${max} pages).`);
		for (let i = a; i <= b; i++) out.add(i);
	}
	return [...out].sort((x, y) => x - y);
}

const mimeOf = (file: string) => {
	const ext = path.extname(file).toLowerCase();
	if (ext === ".png") return "image/png";
	if (ext === ".webp") return "image/webp";
	if (ext === ".gif") return "image/gif";
	return "image/jpeg";
};

/** Image files of a photo document: a single image file, or a folder (photo set). */
function photoFiles(abs: string): string[] | undefined {
	if (!existsSync(abs)) return undefined;
	if (statSync(abs).isDirectory()) return photoSetFiles(abs);
	return IMAGE_EXT.test(abs) ? [abs] : undefined;
}

export const readDocument = defineTool({
	name: "read_document",
	label: "Read document",
	description: `Read pages of a registered document (PDF or photos). as=text returns the extracted text per page (math may be garbled); as=image returns page images (exact; max ${MAX_IMAGES_PER_CALL} pages per call). Photo documents always come back as images (one image per photo/page). Pages are 1-based, e.g. "1-3,7".`,
	parameters: Type.Object({
		document_id: Type.String({ description: "Document id (from list_documents or the job prompt)" }),
		pages: Type.Optional(Type.String({ description: 'Pages, e.g. "1-3,7". Default: all pages for text (output is truncated), required for images when the document has more than 8 pages.' })),
		as: Type.Optional(stringEnum(["text", "image"] as const, { description: "text (default) or image" })),
	}),
	async execute(_id, p) {
		const doc = await getDocument(p.document_id);
		if (!doc.material_path) throw new ToolError("This document has no stored file.");
		const abs = vaultAbs(doc.material_path);
		if (!existsSync(abs)) throw new ToolError(`File missing in the vault: ${doc.material_path}`);

		const photos = photoFiles(abs);
		if (photos) {
			if (photos.length === 0) throw new ToolError("The photo set is empty.");
			const pages = p.pages ? parsePages(p.pages, photos.length) : photos.map((_, i) => i + 1);
			if (pages.length > MAX_IMAGES_PER_CALL) {
				throw new ToolError(`Too many pages (${pages.length}); max ${MAX_IMAGES_PER_CALL} images per call. Read it in parts.`);
			}
			return {
				content: [
					{ type: "text" as const, text: `${doc.title}: photo ${pages.join(", ")} of ${photos.length}` },
					...pages.map((n) => ({ type: "image" as const, data: readFileSync(photos[n - 1]).toString("base64"), mimeType: mimeOf(photos[n - 1]) })),
				],
				details: undefined,
			};
		}

		if (!/\.pdf$/i.test(abs)) throw new ToolError(`Unsupported file type: ${doc.material_path}`);
		const count = pdfPageCount(abs);
		if (p.as === "image") {
			if (!p.pages && count > MAX_IMAGES_PER_CALL) {
				throw new ToolError(`The document has ${count} pages; give "pages" (max ${MAX_IMAGES_PER_CALL} images per call).`);
			}
			const pages = p.pages ? parsePages(p.pages, count) : Array.from({ length: count }, (_, i) => i + 1);
			if (pages.length > MAX_IMAGES_PER_CALL) {
				throw new ToolError(`Too many pages (${pages.length}); max ${MAX_IMAGES_PER_CALL} images per call.`);
			}
			return {
				content: [
					{ type: "text" as const, text: `${doc.title}: page ${pages.join(", ")} of ${count} (as images)` },
					...pages.map((n) => ({ type: "image" as const, data: renderPdfPage(abs, n).toString("base64"), mimeType: "image/png" })),
				],
				details: undefined,
			};
		}
		const pages = p.pages ? parsePages(p.pages, count) : Array.from({ length: count }, (_, i) => i + 1);
		const text = pages.map((n) => `--- Sida ${n} ---\n${pdfPageText(abs, n)}`).join("\n\n");
		return ok(`${doc.title} (${count} sidor)\n\n${text}`);
	},
});
