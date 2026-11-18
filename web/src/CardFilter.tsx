import { useEffect, useState } from "react";
import type { KindGroup, MemorizeFilters, MemorizeSettings } from "../../server/src/protocol.ts";

/**
 * Memorera filter (Plans/memorera.md M7): course × topics × card kind, plus "bara undervisade". No decks: the
 * selection is saved in Supabase (app_settings 'memorize'), so it is the same on both machines.
 */
export function CardFilter({
	settings,
	onChange,
	onClose,
}: {
	settings: MemorizeSettings;
	onChange: (patch: Partial<MemorizeSettings>) => Promise<void>;
	onClose: () => void;
}) {
	const [filters, setFilters] = useState<MemorizeFilters | undefined>();
	const [error, setError] = useState<string | undefined>();
	const courseKey = settings.courses.join(",");

	useEffect(() => {
		let cancelled = false;
		fetch("/api/memorize/filters")
			.then(async (r) => {
				const b = (await r.json()) as MemorizeFilters & { error?: string };
				if (!r.ok) throw new Error(b.error ?? `HTTP ${r.status}`);
				if (!cancelled) setFilters(b);
			})
			.catch((err: Error) => !cancelled && setError(err.message));
		return () => {
			cancelled = true;
		};
	}, [courseKey]);

	const toggle = <T,>(list: T[], x: T): T[] => (list.includes(x) ? list.filter((y) => y !== x) : [...list, x]);
	const topics = filters?.topics ?? [];
	const allTopics = settings.topics === null;
	const topicChecked = (id: string) => allTopics || settings.topics!.includes(id);
	const setTopic = (id: string) => {
		const cur = allTopics ? topics.map((t) => t.id) : settings.topics!;
		const next = toggle(cur, id);
		void onChange({ topics: next.length === topics.length ? null : next });
	};

	return (
		<div className="card-filter">
			<div className="card-filter-head">
				<strong>Filter</strong>
				<button className="icon" onClick={onClose} title="Stäng">
					×
				</button>
			</div>
			{error && <div className="graph-error">⚠ {error}</div>}
			{!filters ? (
				<div className="muted">…</div>
			) : (
				<>
					<div className="filter-group">
						<div className="muted small">Kurser</div>
						{filters.courses.map((c) => (
							<label key={c.code}>
								<input type="checkbox" checked={settings.courses.includes(c.code)} onChange={() => void onChange({ courses: toggle(settings.courses, c.code), topics: null })} />{" "}
								{c.code}
								{c.name ? ` – ${c.name}` : ""} <span className="muted small">({c.cards})</span>
							</label>
						))}
					</div>
					<div className="filter-group">
						<div className="muted small">Korttyper</div>
						{filters.kinds.map((k) => (
							<label key={k.key}>
								<input type="checkbox" checked={settings.kinds.includes(k.key)} onChange={() => void onChange({ kinds: toggle<KindGroup>(settings.kinds, k.key) })} /> {k.label}{" "}
								<span className="muted small">({k.cards})</span>
							</label>
						))}
					</div>
					<div className="filter-group">
						<label>
							<input type="checkbox" checked={settings.taught_only} onChange={() => void onChange({ taught_only: !settings.taught_only })} /> Bara undervisade
							<span className="muted small"> (Teachern har gått igenom itemet, eller ämnet är klart)</span>
						</label>
					</div>
					<div className="filter-group">
						<div className="muted small">
							Ämnen{" "}
							<button className="link" onClick={() => void onChange({ topics: null })} disabled={allTopics}>
								alla
							</button>{" "}
							<button className="link" onClick={() => void onChange({ topics: [] })}>
								inga
							</button>
						</div>
						{topics.map((t) => (
							<label key={`${t.course}-${t.id}`}>
								<input type="checkbox" checked={topicChecked(t.id)} onChange={() => setTopic(t.id)} /> {t.name}{" "}
								<span className="muted small">
									({t.cards}
									{settings.courses.length > 1 ? ` · ${t.course}` : ""})
								</span>
							</label>
						))}
					</div>
				</>
			)}
		</div>
	);
}
