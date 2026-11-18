import type { KindGroup, MemorizeOverview } from "../../server/src/protocol.ts";

/** Forecast of scheduled reviews per day, stacked by card kind, with the exams of the chosen courses marked (plain SVG). */

export const GROUP_COLORS: Record<KindGroup, string> = { definition: "#4c78a8", statement: "#f58518", proof: "#e45756", formula: "#54a24b" };
export const GROUP_LABEL: Record<KindGroup, string> = { definition: "Definitioner", statement: "Satser", proof: "Bevis", formula: "Formler & metoder" };
const GROUPS: KindGroup[] = ["definition", "statement", "proof", "formula"];

export function ForecastChart({ data }: { data: MemorizeOverview }) {
	const W = 640;
	const H = 220;
	const pad = { l: 28, r: 8, t: 18, b: 46 };
	const n = data.forecast.length;
	const bw = (W - pad.l - pad.r) / n;
	const totals = data.forecast.map((f) => GROUPS.reduce((s, g) => s + (f.counts[g] ?? 0), 0));
	const max = Math.max(1, ...totals);
	const y = (v: number) => pad.t + (H - pad.t - pad.b) * (1 - v / max);
	const examDays = new Map<string, string[]>();
	for (const e of data.exams) examDays.set(e.day, [...(examDays.get(e.day) ?? []), e.course]);
	const ticks = max <= 5 ? Array.from({ length: max + 1 }, (_, i) => i) : [0, Math.round(max / 2), max];
	return (
		<div className="forecast">
			<svg viewBox={`0 0 ${W} ${H}`} width="100%" role="img" aria-label="Prognos över repetitioner">
				{ticks.map((t) => (
					<g key={t}>
						<line x1={pad.l} x2={W - pad.r} y1={y(t)} y2={y(t)} stroke="#333" strokeWidth={0.5} />
						<text x={pad.l - 4} y={y(t) + 3} fontSize={9} fill="#888" textAnchor="end">
							{t}
						</text>
					</g>
				))}
				{data.forecast.map((f, i) => {
					const x = pad.l + i * bw;
					const exam = examDays.get(f.day);
					let acc = 0;
					return (
						<g key={i}>
							{exam && (
								<>
									<rect x={x} y={pad.t} width={bw} height={H - pad.t - pad.b} fill="#d62728" opacity={0.15} />
									<text x={x + bw / 2} y={pad.t - 6} fontSize={9} fill="#ff6b6b" fontWeight="bold" textAnchor="middle">
										Tenta {exam.join(", ")}
									</text>
								</>
							)}
							{GROUPS.map((g) => {
								const v = f.counts[g] ?? 0;
								if (!v) return null;
								const y0 = y(acc + v);
								const h = y(acc) - y0;
								acc += v;
								return (
									<rect key={g} x={x + bw * 0.12} y={y0} width={bw * 0.76} height={h} fill={GROUP_COLORS[g]}>
										<title>
											{f.day}: {GROUP_LABEL[g]} {v}
										</title>
									</rect>
								);
							})}
							{totals[i]! > 0 && (
								<text x={x + bw / 2} y={y(totals[i]!) - 3} fontSize={9} fill="#ccc" textAnchor="middle">
									{totals[i]}
								</text>
							)}
							<text x={x + bw / 2} y={H - pad.b + 10} fontSize={8.5} fill="#999" textAnchor="end" transform={`rotate(-45 ${x + bw / 2} ${H - pad.b + 10})`}>
								{f.day}
							</text>
						</g>
					);
				})}
			</svg>
			<div className="forecast-legend">
				{GROUPS.map((g) => (
					<span key={g}>
						<span className="swatch" style={{ background: GROUP_COLORS[g] }} /> {GROUP_LABEL[g]}
					</span>
				))}
			</div>
		</div>
	);
}
