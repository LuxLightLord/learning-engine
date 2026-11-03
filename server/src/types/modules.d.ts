// Untyped / oddly typed dependencies.
declare module "@joplin/turndown-plugin-gfm" {
	import type TurndownService from "turndown";
	export const gfm: TurndownService.Plugin;
}
declare module "@mixmark-io/domino" {
	const domino: { createDocument(html?: string, force?: boolean): any };
	export default domino;
}
