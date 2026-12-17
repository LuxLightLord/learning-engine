/**
 * Sandbox prototype block of a puppet reply (Plans/sandbox-plan.md step 4).
 * - html: free HTML in a sandboxed <iframe sandbox="allow-scripts"> with the app's CSS. A built-in script sends clicks on
 *   [data-action] elements and submitted forms to the page, which sends them as a user prompt:
 *   [prototyp "<title>"] <action>: <value>
 * - component: a playground component by name (web/src/playground/registry.ts); an unknown name is an error box.
 */
import { Component, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { registry } from "./playground/registry.ts";
import type { PrototypePart } from "./useEngine.ts";

/** The app's CSS as text (same-origin stylesheets: styles.css, KaTeX, …). */
function appCss(): string {
	const out: string[] = [];
	for (const sheet of [...document.styleSheets]) {
		try {
			for (const rule of [...sheet.cssRules]) out.push(rule.cssText);
		} catch {
			// cross-origin sheet: skip
		}
	}
	return out.join("\n");
}

/** Runs inside the frame: actions and the content height go to the parent with postMessage. */
const FRAME_SCRIPT = `
(() => {
	const send = (msg) => parent.postMessage({ source: "engine-prototype", ...msg }, "*");
	const value = (el) => el.getAttribute("data-value") ?? (el.value !== undefined && el.value !== "" ? String(el.value) : (el.textContent || "").trim());
	document.addEventListener("click", (ev) => {
		const el = ev.target instanceof Element ? ev.target.closest("[data-action]") : null;
		if (!el || el.tagName === "FORM") return;
		ev.preventDefault();
		send({ type: "action", action: el.getAttribute("data-action"), value: value(el) });
	});
	document.addEventListener("submit", (ev) => {
		ev.preventDefault();
		const form = ev.target;
		const fields = [...new FormData(form).entries()].map(([k, v]) => k + "=" + (typeof v === "string" ? v : "[fil]"));
		send({ type: "action", action: form.getAttribute("data-action") || "submit", value: fields.join(", ") });
	});
	const height = () => send({ type: "height", height: Math.ceil(document.documentElement.scrollHeight) });
	new ResizeObserver(height).observe(document.documentElement);
	addEventListener("load", height);
})();
`;

function HtmlPrototype({ part, onAction }: { part: Extract<PrototypePart, { html: string }>; onAction: (text: string) => void }) {
	const frame = useRef<HTMLIFrameElement>(null);
	const [height, setHeight] = useState(120);
	const srcDoc = useMemo(
		() =>
			`<!doctype html><html><head><meta charset="utf-8"><style>${appCss().replace(/<\/style/gi, "<\\/style")}</style><style>html,body{height:auto;margin:0;padding:8px;background:transparent}</style></head><body>${part.html}<script>${FRAME_SCRIPT}</script></body></html>`,
		[part.html],
	);
	useEffect(() => {
		const onMessage = (ev: MessageEvent) => {
			if (ev.source !== frame.current?.contentWindow) return;
			const d = ev.data as { source?: string; type?: string; action?: unknown; value?: unknown; height?: unknown };
			if (d?.source !== "engine-prototype") return;
			if (d.type === "height" && typeof d.height === "number") setHeight(Math.min(Math.max(d.height, 40), 2000));
			else if (d.type === "action") onAction(`[prototyp "${part.title}"] ${String(d.action ?? "")}: ${String(d.value ?? "")}`);
		};
		window.addEventListener("message", onMessage);
		return () => window.removeEventListener("message", onMessage);
	}, [onAction, part.title]);
	return <iframe ref={frame} className="prototype-frame" sandbox="allow-scripts" srcDoc={srcDoc} style={{ height }} title={part.title} />;
}

/** A component that throws on bad props shows an error box instead of breaking the chat. */
export class PrototypeBoundary extends Component<{ children: ReactNode }, { error?: string }> {
	state: { error?: string } = {};
	static getDerivedStateFromError(err: unknown) {
		return { error: err instanceof Error ? err.message : String(err) };
	}
	render() {
		return this.state.error ? <div className="msg error">Komponenten kraschade: {this.state.error}</div> : this.props.children;
	}
}

export function PrototypeView({ part, onAction }: { part: PrototypePart; onAction: (text: string) => void }) {
	let body;
	if ("html" in part) body = <HtmlPrototype part={part} onAction={onAction} />;
	else {
		const entry = registry[part.component];
		body = entry ? (
			<PrototypeBoundary>{entry.render(part.props ?? {})}</PrototypeBoundary>
		) : (
			<div className="msg error">
				Okänd komponent <code>{part.component}</code>. Finns: {Object.keys(registry).join(", ") || "(inga)"}.
			</div>
		);
	}
	return (
		<div className="prototype">
			<div className="prototype-title">Prototyp · {part.title}</div>
			{body}
		</div>
	);
}
