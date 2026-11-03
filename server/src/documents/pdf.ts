import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import * as mupdf from "mupdf";
import { ENGINE_ROOT } from "../config.ts";

/** Render cache for page images (gitignored, not synced). */
export const PAGE_CACHE_DIR = path.join(ENGINE_ROOT, ".cache", "pages");
const RENDER_DPI = 150;

/** Keep the most recently opened PDF in memory (jobs read the same document repeatedly). */
let cached: { key: string; doc: mupdf.Document } | undefined;

function fileKey(absPath: string): string {
	const st = statSync(absPath);
	return createHash("sha1").update(`${path.resolve(absPath)}|${st.size}|${st.mtimeMs}`).digest("hex").slice(0, 16);
}

function open(absPath: string): { key: string; doc: mupdf.Document } {
	const key = fileKey(absPath);
	if (cached?.key === key) return cached;
	const doc = mupdf.Document.openDocument(readFileSync(absPath), "application/pdf");
	cached = { key, doc };
	return cached;
}

export function pdfPageCount(absPath: string): number {
	return open(absPath).doc.countPages();
}

/** Text of one page (1-based). */
export function pdfPageText(absPath: string, page: number): string {
	const { doc } = open(absPath);
	const p = doc.loadPage(page - 1);
	try {
		return p.toStructuredText("preserve-whitespace").asText();
	} finally {
		p.destroy();
	}
}

/** All pages as "--- Page n ---" blocks (used for canvas_files' .txt next to a download). */
export function pdfAllText(absPath: string): { pages: number; text: string; empty: boolean } {
	const n = pdfPageCount(absPath);
	const parts: string[] = [];
	let empty = true;
	for (let i = 1; i <= n; i++) {
		const t = pdfPageText(absPath, i);
		if (t.trim()) empty = false;
		parts.push(`--- Page ${i} ---\n${t}`);
	}
	return { pages: n, text: parts.join("\n\n"), empty };
}

/** PNG of one page (1-based) at 150 dpi, cached under .cache/pages/<file hash>/. */
export function renderPdfPage(absPath: string, page: number): Buffer {
	const { key, doc } = open(absPath);
	const dir = path.join(PAGE_CACHE_DIR, key);
	const file = path.join(dir, `p${page}.png`);
	if (existsSync(file)) return readFileSync(file);
	const p = doc.loadPage(page - 1);
	try {
		const scale = RENDER_DPI / 72;
		const pix = p.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false, true);
		const png = Buffer.from(pix.asPNG());
		pix.destroy();
		mkdirSync(dir, { recursive: true });
		writeFileSync(file, png);
		return png;
	} finally {
		p.destroy();
	}
}
