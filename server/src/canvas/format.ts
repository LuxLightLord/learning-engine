/**
 * Formatting helpers: HTML -> Markdown, dates, truncation.
 * Copied from the pi extension ~/.pi/agent/extensions/canvas/format.ts.
 */

import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, truncateHead } from "@earendil-works/pi-coding-agent";
import { gfm } from "@joplin/turndown-plugin-gfm";
import domino from "@mixmark-io/domino";
import TurndownService from "turndown";

const turndown = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced", bulletListMarker: "-" });
turndown.use(gfm); // Markdown tables

// Canvas equation editor: <img class="equation_image" data-equation-content="LaTeX">
turndown.addRule("canvasEquation", {
	filter: (node) =>
		node.nodeName === "IMG" &&
		((node as any).getAttribute("class") ?? "").includes("equation_image"),
	replacement: (_content, node) => {
		const el = node as any;
		const tex = el.getAttribute("data-equation-content") ?? (el.getAttribute("alt") ?? "").replace(/^LaTeX:\s*/, "");
		return tex ? `$${tex}$` : "";
	},
});
turndown.remove(["script", "style"]);

/**
 * Expand rowspan/colspan so every table row has the same columns
 * (spanned cells are copied into each row/column they cover).
 */
function expandTableSpans(doc: any): void {
	for (const table of Array.from(doc.querySelectorAll("table")) as any[]) {
		const rows = Array.from(table.querySelectorAll("tr")) as any[];
		const pending: { row: number; col: number; html: string; tag: string }[] = [];
		rows.forEach((tr, r) => {
			// expand colspan in this row
			for (const cell of Array.from(tr.children) as any[]) {
				const cs = Number.parseInt(cell.getAttribute("colspan") ?? "1", 10);
				cell.removeAttribute("colspan");
				for (let i = 1; i < cs && i < 50; i++) {
					const copy = doc.createElement(cell.tagName.toLowerCase());
					copy.innerHTML = cell.innerHTML;
					cell.after(copy);
				}
			}
			// insert cells spanned from rows above
			for (const p of pending.filter((p) => p.row === r).sort((a, b) => a.col - b.col)) {
				const copy = doc.createElement(p.tag);
				copy.innerHTML = p.html;
				const ref = tr.children[p.col];
				if (ref) tr.insertBefore(copy, ref);
				else tr.appendChild(copy);
			}
			// register rowspans of this row
			(Array.from(tr.children) as any[]).forEach((cell, c) => {
				const rs = Number.parseInt(cell.getAttribute("rowspan") ?? "1", 10);
				cell.removeAttribute("rowspan");
				for (let i = 1; i < rs && r + i < rows.length; i++) {
					pending.push({ row: r + i, col: c, html: cell.innerHTML, tag: cell.tagName.toLowerCase() });
				}
			});
		});
	}
}

export function htmlToMarkdown(html: string | null | undefined): string {
	if (!html) return "";
	try {
		if (!/<table/i.test(html)) return turndown.turndown(html).trim();
		const doc = domino.createDocument(`<!doctype html><html><body>${html}</body></html>`);
		expandTableSpans(doc);
		return turndown.turndown(doc.body).trim();
	} catch {
		return html.replace(/<[^>]+>/g, "").trim();
	}
}

const dateFmt = new Intl.DateTimeFormat("sv-SE", {
	timeZone: "Europe/Stockholm",
	year: "numeric",
	month: "2-digit",
	day: "2-digit",
	hour: "2-digit",
	minute: "2-digit",
	weekday: "short",
});

/** Date in Swedish local time, e.g. "tis 2026-11-03 14:00". */
export function fmtDate(iso: string | null | undefined): string {
	if (!iso) return "-";
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return iso;
	const parts = Object.fromEntries(dateFmt.formatToParts(d).map((p) => [p.type, p.value]));
	return `${parts.weekday} ${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

export function fmtBytes(n: number | undefined): string {
	return n === undefined ? "?" : formatSize(n);
}

/** Truncate tool output to pi's limits and tell the agent when it happened. */
export function truncate(text: string): string {
	const t = truncateHead(text, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
	if (!t.truncated) return t.content;
	return (
		t.content +
		`\n\n[Output truncated: ${t.outputLines} of ${t.totalLines} lines (${formatSize(t.outputBytes)} of ${formatSize(t.totalBytes)}). Narrow the request (e.g. a single page/item, a date range, or a search term).]`
	);
}

/** Safe filesystem name segment. */
export function safeName(s: string): string {
	return s
		.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
		.replace(/\s+/g, " ")
		.trim()
		.replace(/[. ]+$/, "")
		.slice(0, 100) || "_";
}
