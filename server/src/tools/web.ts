import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { htmlToMarkdown } from "../canvas/format.ts";
import { ok, ToolError } from "./util.ts";

const TIMEOUT_MS = 30_000;
const MAX_DOWNLOAD_BYTES = 5 * 1024 * 1024;

/** Main content of an HTML page: <main>/<article> if present, else <body>. */
function mainHtml(html: string): string {
	const pick = (tag: string) => html.match(new RegExp(`<${tag}[\\s>][\\s\\S]*?</${tag}>`, "i"))?.[0];
	return pick("main") ?? pick("article") ?? pick("body") ?? html;
}

/** fetch_webpage (D23): any https URL, GET only, HTML → Markdown, truncated like the Canvas tools. */
export const fetchWebpage = defineTool({
	name: "fetch_webpage",
	label: "Fetch webpage",
	description:
		"Fetch a web page (https only, GET) and return it as Markdown, e.g. the official course syllabus (kursplan) on chalmers.se. Output truncated to 50KB/2000 lines. Non-HTML text is returned as is; binary files are not supported.",
	parameters: Type.Object({
		url: Type.String({ description: "Absolute https:// URL" }),
	}),
	async execute(_id, p, signal) {
		let url: URL;
		try {
			url = new URL(p.url);
		} catch {
			throw new ToolError(`Invalid URL: ${p.url}`);
		}
		if (url.protocol !== "https:") throw new ToolError("Only https:// URLs are allowed.");

		const timeout = AbortSignal.timeout(TIMEOUT_MS);
		const res = await fetch(url, {
			method: "GET",
			redirect: "follow",
			headers: { Accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5", "User-Agent": "learning-engine/1.0" },
			signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		});
		if (!res.ok) throw new ToolError(`HTTP ${res.status} ${res.statusText} for ${url}`);
		const finalUrl = res.url || url.toString();
		if (!finalUrl.startsWith("https:")) throw new ToolError(`Redirected to a non-https URL: ${finalUrl}`);

		const type = res.headers.get("content-type") ?? "";
		const len = Number(res.headers.get("content-length") ?? 0);
		if (len > MAX_DOWNLOAD_BYTES) throw new ToolError(`Page too large (${len} bytes).`);
		const isHtml = /html|xml/i.test(type);
		if (!isHtml && !/^text\/|json/i.test(type)) {
			throw new ToolError(`Unsupported content type "${type}" (only HTML/text pages are supported).`);
		}
		const body = await res.text();
		if (body.length > MAX_DOWNLOAD_BYTES) throw new ToolError("Page too large.");

		const title = isHtml ? (body.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.trim() ?? "") : "";
		const md = isHtml ? htmlToMarkdown(mainHtml(body)) : body;
		return ok(`# ${title || finalUrl}\n(${finalUrl})\n\n${md || "(empty page)"}`);
	},
});
