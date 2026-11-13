import { useEffect, useState } from "react";
import type { ChatSummary } from "../../server/src/protocol.ts";

const SEARCH_DEBOUNCE_MS = 200;

interface Props {
	agents: string[];
	/** The open saved chat (highlighted). */
	currentId: string | null;
	onOpen: (id: string) => void;
	onClose: () => void;
}

/** "YYYY-MM-DD HH:MM" in local time. */
function when(iso: string): string {
	return new Date(iso).toLocaleString("sv-SE", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

/** Saved chats: filter by agent, search titles, reopen, delete. */
export function ChatsPanel({ agents, currentId, onOpen, onClose }: Props) {
	const [agent, setAgent] = useState("");
	const [query, setQuery] = useState("");
	const [q, setQ] = useState("");
	const [chats, setChats] = useState<ChatSummary[] | undefined>();
	const [error, setError] = useState<string | undefined>();
	const [version, setVersion] = useState(0);

	useEffect(() => {
		const t = window.setTimeout(() => setQ(query.trim()), SEARCH_DEBOUNCE_MS);
		return () => window.clearTimeout(t);
	}, [query]);

	useEffect(() => {
		let cancelled = false;
		const params = new URLSearchParams();
		if (agent) params.set("agent", agent);
		if (q) params.set("q", q);
		fetch(`/api/chats?${params}`)
			.then(async (r) => {
				const body = await r.json();
				if (!r.ok) throw new Error(body.error ?? `HTTP ${r.status}`);
				return (body as { chats: ChatSummary[] }).chats;
			})
			.then((c) => !cancelled && (setChats(c), setError(undefined)))
			.catch((e) => !cancelled && setError((e as Error).message));
		return () => {
			cancelled = true;
		};
	}, [agent, q, version]);

	const remove = async (c: ChatSummary) => {
		if (!window.confirm(`Radera chatten "${c.title}"? Det går inte att ångra.`)) return;
		try {
			const r = await fetch(`/api/chats/${encodeURIComponent(c.id)}`, { method: "DELETE" });
			if (!r.ok && r.status !== 404) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${r.status}`);
		} catch (e) {
			setError((e as Error).message);
		}
		setVersion((v) => v + 1);
	};

	return (
		<div className="jobs-overlay" onClick={onClose}>
			<aside className="jobs-panel" onClick={(e) => e.stopPropagation()}>
				<div className="jobs-head">
					<strong>Chattar</strong>
					<span className="muted" />
					<button onClick={onClose} title="Stäng">
						×
					</button>
				</div>
				<div className="chats-filters">
					<select value={agent} onChange={(e) => setAgent(e.target.value)}>
						<option value="">Alla</option>
						{agents.map((a) => (
							<option key={a} value={a}>
								{a}
							</option>
						))}
					</select>
					<input type="search" placeholder="Sök i titlar" value={query} onChange={(e) => setQuery(e.target.value)} />
				</div>
				{error && <div className="msg error">{error}</div>}
				{chats && chats.length === 0 && !error && <div className="muted">Inga sparade chattar.</div>}
				<ul className="jobs-list">
					{chats?.map((c) => (
						<li key={c.id} className={`job chat-row ${c.id === currentId ? "current" : ""}`}>
							<button
								className="chat-open"
								onClick={() => {
									onOpen(c.id);
									onClose();
								}}
							>
								<span className="muted">
									{when(c.updated_at)} · {c.agent} ·{" "}
								</span>
								<span className="chat-title">{c.title}</span>
							</button>
							<button className="chat-delete" onClick={() => void remove(c)} title="Radera">
								🗑
							</button>
						</li>
					))}
				</ul>
			</aside>
		</div>
	);
}
