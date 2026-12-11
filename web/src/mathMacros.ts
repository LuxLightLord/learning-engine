/**
 * MathLive-only LaTeX commands (from its DEFAULT_MACROS) that KaTeX doesn't know, e.g. `\differentialD` which MathLive
 * inserts for the d in `∫ … dx`. Two layers:
 * - `normalizeMathLive`: the math fields store standard LaTeX (`\mathrm{d}`), so agents and stored text never see them;
 * - `KATEX_MACROS`: every KaTeX render site still understands them (text stored before the normalization).
 */

const MATHLIVE_MACROS: Record<string, string> = {
	"\\differentialD": "\\mathrm{d}",
	"\\capitalDifferentialD": "\\mathrm{D}",
	"\\exponentialE": "\\mathrm{e}",
	"\\imaginaryI": "\\mathrm{i}",
	"\\imaginaryJ": "\\mathrm{j}",
};

/** For katex.renderToString / rehype-katex `macros`. Returns a fresh object (KaTeX may add \gdef definitions to it). */
export const katexMacros = (): Record<string, string> => ({ ...MATHLIVE_MACROS });

const MACRO_RE = /\\(differentialD|capitalDifferentialD|exponentialE|imaginaryI|imaginaryJ)(?![A-Za-z])/g;

/** Replace MathLive-only commands with standard LaTeX. */
export function normalizeMathLive(latex: string): string {
	return latex.replace(MACRO_RE, (m) => MATHLIVE_MACROS[m]!);
}
