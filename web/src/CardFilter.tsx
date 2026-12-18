import { useEffect, useRef, useState } from "react";
import type { CardGroupInfo, KindGroup, MemorizeFilters, MemorizeSettings, MemorizeState } from "../../server/src/protocol.ts";

async function api<T>(url: string, init?: RequestInit): Promise<T> {
	const r = await fetch(url, init);
	const b = (await r.json().catch(() => ({}))) as T & { error?: string };
	if (!r.ok) throw new Error(b.error ?? `HTTP ${r.status}`);
	return b;
}
const json = (method: string, body: unknown): RequestInit => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

/** Create a card group (POST /api/memorize/groups). */
export const createGroup = (name: string) => api<{ id: string; name: string }>("/api/memorize/groups", json("POST", { name }));

/**
 * Memorera filter (Archive/memorera.md M7): course × topics × card kind, plus "bara undervisade". No decks: the
 * selection is saved in Supabase (app_settings 'memorize'), so it is the same on both machines.
 * Card groups (Archive/card-groups.md): ticked groups are OR'ed with the normal filter; "Använd vanliga filtret"
 * off = only the ticked groups (the other choices are kept, greyed out).
 */
export function CardFilter({
	settings,
	onChange,
	onState,
	onClose,
	refreshKey,
	current,
}: {
	settings: MemorizeSettings;
	onChange: (patch: Partial<MemorizeSettings>) => Promise<void>;
	/** A group change that returns the page state (delete). */
	onState: (s: MemorizeState) => void;
	onClose: () => void;
	/** Bumped when the groups changed elsewhere (the Grupper popover): refetch. */
	refreshKey: number;
	/** The current card id (kept on a group delete). */
	current: string | null;
}) {
	const [filters, setFilters] = useState<MemorizeFilters | undefined>();
	const [error, setError] = useState<string | undefined>();
	const [reload, setReload] = useState(0);
	const [newName, setNewName] = useState("");
	const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
	const courseKey = settings.courses.join(",");

	useEffect(() => {
		let cancelled = false;
		api<MemorizeFilters>("/api/memorize/filters")
			.then((b) => !cancelled && setFilters(b))
			.catch((err: Error) => !cancelled && setError(err.message));
		return () => {
			cancelled = true;
		};
	}, [courseKey, reload, refreshKey]);

	const run = async (f: () => Promise<unknown>) => {
		try {
			setError(undefined);
			await f();
			setReload((r) => r + 1);
		} catch (err) {
			setError((err as Error).message);
		}
	};
	const addGroup = () => {
		const n = newName.trim();
		if (!n) return;
		void run(async () => {
			await createGroup(n);
			setNewName("");
		});
	};
	const saveRename = () => {
		if (!renaming) return;
		const r = renaming;
		const old = filters?.groups.find((g) => g.id === r.id);
		if (!r.name.trim() || r.name.trim() === old?.name) return setRenaming(null);
		void run(async () => {
			await api(`/api/memorize/groups/${r.id}`, json("PATCH", { name: r.name }));
			setRenaming(null);
		});
	};
	const removeGroup = (g: CardGroupInfo) => {
		if (!window.confirm(`Ta bort gruppen ${g.name}? Korten finns kvar.`)) return;
		void run(async () => onState(await api<MemorizeState>(`/api/memorize/groups/${g.id}${current ? `?current=${encodeURIComponent(current)}` : ""}`, { method: "DELETE" })));
	};

	const toggle = <T,>(list: T[], x: T): T[] => (list.includes(x) ? list.filter((y) => y !== x) : [...list, x]);
	const topics = filters?.topics ?? [];
	const allTopics = settings.topics === null;
	const topicChecked = (id: string) => allTopics || settings.topics!.includes(id);
	const setTopic = (id: string) => {
		const cur = allTopics ? topics.map((t) => t.id) : settings.topics!;
		const next = toggle(cur, id);
		void onChange({ topics: next.length === topics.length ? null : next });
	};
	const off = !settings.use_filter;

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
						<div className="muted small">Grupper</div>
						{filters.groups.map((g) =>
							renaming?.id === g.id ? (
								<div key={g.id} className="group-row">
									<input
										autoFocus
										value={renaming.name}
										onChange={(ev) => setRenaming({ id: g.id, name: ev.target.value })}
										onKeyDown={(ev) => {
											if (ev.key === "Enter") saveRename();
											if (ev.key === "Escape") setRenaming(null);
										}}
										onBlur={saveRename}
									/>
								</div>
							) : (
								<div key={g.id} className="group-row">
									<label>
										<input type="checkbox" checked={settings.groups.includes(g.id)} onChange={() => void onChange({ groups: toggle(settings.groups, g.id) })} /> {g.name}{" "}
										<span className="muted small">({g.cards})</span>
									</label>
									<button className="link" title="Byt namn" onClick={() => setRenaming({ id: g.id, name: g.name })}>
										✎
									</button>
									<button className="link" title="Ta bort gruppen (korten finns kvar)" onClick={() => removeGroup(g)}>
										×
									</button>
								</div>
							),
						)}
						<input
							className="group-new"
							placeholder="+ Ny grupp"
							value={newName}
							onChange={(ev) => setNewName(ev.target.value)}
							onKeyDown={(ev) => ev.key === "Enter" && addGroup()}
						/>
					</div>
					<div className="filter-group">
						<label>
							<input type="checkbox" checked={settings.use_filter} onChange={() => void onChange({ use_filter: !settings.use_filter })} /> Använd vanliga filtret
							{off && <span className="muted small"> (av: bara de valda grupperna)</span>}
						</label>
					</div>
					<div className={`filter-sections${off ? " filter-off" : ""}`}>
						<div className="filter-group">
							<div className="muted small">Kurser</div>
							{filters.courses.map((c) => (
								<label key={c.code}>
									<input
										type="checkbox"
										disabled={off}
										checked={settings.courses.includes(c.code)}
										onChange={() => void onChange({ courses: toggle(settings.courses, c.code), topics: null })}
									/>{" "}
									{c.code}
									{c.name ? ` – ${c.name}` : ""} <span className="muted small">({c.cards})</span>
								</label>
							))}
						</div>
						<div className="filter-group">
							<div className="muted small">Korttyper</div>
							{filters.kinds.map((k) => (
								<label key={k.key}>
									<input type="checkbox" disabled={off} checked={settings.kinds.includes(k.key)} onChange={() => void onChange({ kinds: toggle<KindGroup>(settings.kinds, k.key) })} />{" "}
									{k.label} <span className="muted small">({k.cards})</span>
								</label>
							))}
						</div>
						<div className="filter-group">
							<label>
								<input type="checkbox" disabled={off} checked={settings.taught_only} onChange={() => void onChange({ taught_only: !settings.taught_only })} /> Bara undervisade
								<span className="muted small"> (Teachern har gått igenom itemet, eller ämnet är klart)</span>
							</label>
						</div>
						<div className="filter-group">
							<div className="muted small">
								Ämnen{" "}
								<button className="link" onClick={() => void onChange({ topics: null })} disabled={off || allTopics}>
									alla
								</button>{" "}
								<button className="link" onClick={() => void onChange({ topics: [] })} disabled={off}>
									inga
								</button>
							</div>
							{topics.map((t) => (
								<label key={`${t.course}-${t.id}`}>
									<input type="checkbox" disabled={off} checked={topicChecked(t.id)} onChange={() => setTopic(t.id)} /> {t.name}{" "}
									<span className="muted small">
										({t.cards}
										{settings.courses.length > 1 ? ` · ${t.course}` : ""})
									</span>
								</label>
							))}
						</div>
					</div>
				</>
			)}
		</div>
	);
}

/**
 * The Grupper popover under a card (Archive/card-groups.md §4.5): a checkbox per group and "Ny grupp…", which
 * creates the group and adds the card to it. Each change replaces the card's memberships (PUT card-groups).
 */
export function CardGroupsPopover({
	cardId,
	groups,
	onSet,
	onClose,
}: {
	cardId: string;
	/** The card's current group ids. */
	groups: string[];
	/** PUT /api/memorize/card-groups and apply the returned state. */
	onSet: (groupIds: string[]) => Promise<void>;
	onClose: () => void;
}) {
	const [all, setAll] = useState<CardGroupInfo[] | undefined>();
	const [error, setError] = useState<string | undefined>();
	const [newName, setNewName] = useState("");
	const [busy, setBusy] = useState(false);
	const ref = useRef<HTMLDivElement>(null);

	const load = () =>
		api<MemorizeFilters>("/api/memorize/filters")
			.then((f) => setAll(f.groups))
			.catch((err: Error) => setError(err.message));
	useEffect(() => {
		void load();
	}, [cardId]);
	// Close on a click outside or Escape.
	useEffect(() => {
		const down = (ev: MouseEvent) => {
			if (ref.current && !ref.current.contains(ev.target as Node)) onClose();
		};
		const key = (ev: KeyboardEvent) => ev.key === "Escape" && onClose();
		document.addEventListener("mousedown", down);
		document.addEventListener("keydown", key);
		return () => {
			document.removeEventListener("mousedown", down);
			document.removeEventListener("keydown", key);
		};
	}, [onClose]);

	const set = async (ids: string[]) => {
		setBusy(true);
		try {
			setError(undefined);
			await onSet(ids);
			await load();
		} catch (err) {
			setError((err as Error).message);
		} finally {
			setBusy(false);
		}
	};
	const add = async () => {
		const n = newName.trim();
		if (!n || busy) return;
		try {
			setError(undefined);
			const g = await createGroup(n);
			setNewName("");
			await set([...groups, g.id]);
		} catch (err) {
			setError((err as Error).message);
		}
	};

	return (
		<div className="group-popover" ref={ref}>
			{error && <div className="graph-error">⚠ {error}</div>}
			{!all ? (
				<div className="muted">…</div>
			) : (
				<>
					{all.length === 0 && <div className="muted small">Inga grupper än.</div>}
					{all.map((g) => (
						<label key={g.id}>
							<input
								type="checkbox"
								disabled={busy}
								checked={groups.includes(g.id)}
								onChange={() => void set(groups.includes(g.id) ? groups.filter((x) => x !== g.id) : [...groups, g.id])}
							/>{" "}
							{g.name} <span className="muted small">({g.cards})</span>
						</label>
					))}
					<input placeholder="Ny grupp…" value={newName} disabled={busy} onChange={(ev) => setNewName(ev.target.value)} onKeyDown={(ev) => ev.key === "Enter" && void add()} />
				</>
			)}
		</div>
	);
}
