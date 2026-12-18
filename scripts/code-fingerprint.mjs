// Code fingerprints (Archive/desktop-app-plan.md steps 3 and 6): a hash of path + mtime + size of every file in a
// group, without reading the contents (fast). Used by
//   - web:build-if-changed (the "web" group vs web/dist/.build-stamp),
//   - the Engine's /api/health codeVersion (both groups at its start),
//   - the tray ("Kod ändrad": `node scripts/code-fingerprint.mjs` prints the current ones as JSON).
import { createHash } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** What each fingerprint covers (paths relative to the Engine root; folders recursively). */
export const GROUPS = {
	server: ["server/src", "package-lock.json"],
	web: ["web/src", "web/public", "web/index.html", "web/vite.config.ts", "web/package.json"],
};

function walk(abs, out) {
	let st;
	try {
		st = statSync(abs);
	} catch {
		return; // missing (e.g. no web/public yet)
	}
	if (st.isDirectory()) {
		for (const name of readdirSync(abs).sort()) walk(path.join(abs, name), out);
	} else {
		out.push(`${path.relative(ROOT, abs).replace(/\\/g, "/")}|${Math.round(st.mtimeMs)}|${st.size}`);
	}
}

/** The fingerprint of one group ("server" | "web"). */
export function fingerprint(group) {
	const lines = [];
	for (const rel of GROUPS[group]) walk(path.join(ROOT, rel), lines);
	return createHash("sha1").update(lines.join("\n")).digest("hex").slice(0, 16);
}

/** Both groups. */
export function codeVersion() {
	return { server: fingerprint("server"), web: fingerprint("web") };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	console.log(JSON.stringify(codeVersion()));
}
