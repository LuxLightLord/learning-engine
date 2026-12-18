/**
 * The MathEditor's document ⇄ Markdown text (Archive/live-math-typing.md, L3). Works on TipTap's JSON:
 * paragraphs and hard breaks → "\n", an inlineMath node → `$latex$` (empty boxes dropped), a literal `$` in text → `\$`.
 * The parser does the reverse (split on unescaped `$`; an unclosed `$` stays text) so a field can be set from a string.
 */

export type DocJSON = { type: "doc"; content: ParagraphJSON[] };
export type ParagraphJSON = { type: "paragraph"; content?: InlineJSON[] };
export type InlineJSON = { type: "text"; text: string } | { type: "hardBreak" } | { type: "inlineMath"; attrs: { latex: string } };

/** Loose shape of editor.getJSON() (TipTap's JSONContent). */
type AnyJSON = { type?: string; text?: string; attrs?: Record<string, unknown>; content?: AnyJSON[] };

export function serializeDoc(doc: AnyJSON): string {
	return (doc.content ?? [])
		.map((par) =>
			(par.content ?? [])
				.map((n) => {
					if (n.type === "text") return (n.text ?? "").replace(/\$/g, "\\$");
					if (n.type === "hardBreak") return "\n";
					if (n.type === "inlineMath") {
						const latex = String(n.attrs?.latex ?? "").trim();
						return latex ? `$${latex}$` : "";
					}
					return "";
				})
				.join(""),
		)
		.join("\n");
}

/** Inline content of one line. */
function parseLine(line: string): InlineJSON[] {
	const out: InlineJSON[] = [];
	let text = "";
	const flush = () => {
		if (text) out.push({ type: "text", text });
		text = "";
	};
	let i = 0;
	while (i < line.length) {
		const ch = line[i]!;
		if (ch === "\\" && line[i + 1] === "$") {
			text += "$";
			i += 2;
			continue;
		}
		if (ch === "$") {
			let j = i + 1;
			while (j < line.length && !(line[j] === "$" && line[j - 1] !== "\\")) j++;
			if (j < line.length) {
				const latex = line.slice(i + 1, j).trim();
				if (latex) {
					flush();
					out.push({ type: "inlineMath", attrs: { latex } });
				}
				i = j + 1;
				continue;
			}
		}
		text += ch;
		i++;
	}
	flush();
	return out;
}

export function parseMarkdown(text: string): DocJSON {
	return {
		type: "doc",
		content: text.split("\n").map((line) => {
			const content = parseLine(line);
			return content.length ? { type: "paragraph", content } : { type: "paragraph" };
		}),
	};
}
