/**
 * Worked examples (Archive/worked-examples-plan.md): the TeX rules shared by the server's validation and the web's player
 * (pure, no imports; the web imports this file directly). In step LaTeX `\hl{…}` marks what changes (blue) and
 * `\hlb{…}` a second thing (orange); both become `\htmlClass{hl-a|hl-b}{…}`, and KaTeX trusts only those two classes.
 */

/** KaTeX macros of the player (merged with the app's own macros on the web). */
export const EXAMPLE_MACROS: Readonly<Record<string, string>> = {
	"\\hl": "\\htmlClass{hl-a}{#1}",
	"\\hlb": "\\htmlClass{hl-b}{#1}",
};

/** KaTeX `trust`: only `\htmlClass` with the two highlight classes. */
export function exampleTrust(ctx: { command: string; class?: string }): boolean {
	return ctx.command === "\\htmlClass" && (ctx.class === "hl-a" || ctx.class === "hl-b");
}

/** Commands the model must not write itself (`\hl` / `\hlb` are the only way to colour). */
export const FORBIDDEN_TEX = /\\(htmlClass|htmlId|htmlStyle|htmlData|href|url|includegraphics)(?![A-Za-z])/;

/** The math segments of a prose text (Markdown with `$…$` / `$$…$$`; `\$` is a literal dollar). */
export function proseMath(text: string): { tex: string; display: boolean }[] {
	const out: { tex: string; display: boolean }[] = [];
	const re = /(?<!\\)\$\$([\s\S]+?)(?<!\\)\$\$|(?<!\\)\$((?:\\\$|[^$])+?)(?<!\\)\$/g;
	for (const m of text.matchAll(re)) {
		if (m[1] !== undefined) out.push({ tex: m[1], display: true });
		else if (m[2] !== undefined) out.push({ tex: m[2], display: false });
	}
	return out;
}
