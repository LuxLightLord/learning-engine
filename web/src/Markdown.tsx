import { memo } from "react";
import ReactMarkdown from "react-markdown";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { katexMacros } from "./mathMacros.ts";

/** remark-math only understands $…$ / $$…$$; also accept \(…\) and \[…\]. */
function normalizeMath(src: string): string {
	return src
		.replace(/\\\[([\s\S]+?)\\\]/g, (_m, inner: string) => `\n$$\n${inner.trim()}\n$$\n`)
		.replace(/\\\(([\s\S]+?)\\\)/g, (_m, inner: string) => `$${inner.trim()}$`);
}

/** Memoized: re-parsing markdown + KaTeX on every parent render (e.g. each keystroke in the chat box) is slow. */
export const Markdown = memo(function Markdown({ text }: { text: string }) {
	return (
		<div className="md">
			<ReactMarkdown remarkPlugins={[remarkGfm, remarkMath]} rehypePlugins={[[rehypeKatex, { macros: katexMacros() }]]}>
				{normalizeMath(text)}
			</ReactMarkdown>
		</div>
	);
});
