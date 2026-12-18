import { memo } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { EXAMPLE_MACROS, exampleTrust } from "../../server/src/teaching/exampleTex.ts";
import { katexMacros } from "./mathMacros.ts";

/** remark-math only understands $…$ / $$…$$; also accept \(…\) and \[…\]. */
function normalizeMath(src: string): string {
	return src
		.replace(/\\\[([\s\S]+?)\\\]/g, (_m, inner: string) => `\n$$\n${inner.trim()}\n$$\n`)
		.replace(/\\\(([\s\S]+?)\\\)/g, (_m, inner: string) => `$${inner.trim()}$`);
}

/** inline: paragraphs become spans (labels, chips). */
const INLINE: Components = { p: ({ children }) => <span>{children}</span> };

/**
 * Memoized: re-parsing markdown + KaTeX on every parent render (e.g. each keystroke in the chat box) is slow.
 * example: the worked-example player's math (\hl / \hlb highlights, Archive/worked-examples-plan.md); inline: no paragraphs.
 */
export const Markdown = memo(function Markdown({ text, example, inline }: { text: string; example?: boolean; inline?: boolean }) {
	const katexOpts = example ? { macros: { ...katexMacros(), ...EXAMPLE_MACROS }, trust: exampleTrust, strict: false } : { macros: katexMacros() };
	const md = (
		<ReactMarkdown remarkPlugins={[remarkGfm, remarkMath]} rehypePlugins={[[rehypeKatex, katexOpts]]} components={inline ? INLINE : undefined}>
			{normalizeMath(text)}
		</ReactMarkdown>
	);
	return inline ? <span className="md md-inline">{md}</span> : <div className="md">{md}</div>;
});
