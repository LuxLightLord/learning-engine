/**
 * Sandbox mode (Archive/sandbox-plan.md): GET /api/health says sandbox: true. Every page shows the orange SANDBOX bar.
 * The answer is asked once per page load (retried until the server answers).
 */
import { useEffect, useState } from "react";

let known: boolean | undefined;
let pending: Promise<boolean> | undefined;

function fetchSandbox(): Promise<boolean> {
	pending ??= new Promise<boolean>((resolve) => {
		const attempt = () =>
			fetch("/api/health")
				.then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
				.then((b: { sandbox?: boolean }) => {
					known = b.sandbox === true;
					resolve(known);
				})
				.catch(() => window.setTimeout(attempt, 2000));
		attempt();
	});
	return pending;
}

/** undefined until the server answered. */
export function useSandbox(): boolean | undefined {
	const [sandbox, setSandbox] = useState(known);
	useEffect(() => {
		if (known === undefined) void fetchSandbox().then(setSandbox);
	}, []);
	return sandbox;
}

/** The thin orange bar on top of every page (and "SANDBOX · " in the tab title). */
export function SandboxBar() {
	const sandbox = useSandbox();
	useEffect(() => {
		if (!sandbox) return;
		document.body.classList.add("sandbox");
		if (!document.title.startsWith("SANDBOX")) document.title = `SANDBOX · ${document.title}`;
	}, [sandbox]);
	return sandbox ? <div className="sandbox-bar">SANDBOX</div> : null;
}
