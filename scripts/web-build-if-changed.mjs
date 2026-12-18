// npm run web:build-if-changed (Archive/desktop-app-plan.md step 3): builds web/dist only when the web code changed
// since the last build (web/dist/.build-stamp holds the "web" fingerprint of that build).
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ROOT, fingerprint } from "./code-fingerprint.mjs";

const dist = path.join(ROOT, "web", "dist");
const stampFile = path.join(dist, ".build-stamp");
const hash = fingerprint("web");
const stamp = existsSync(stampFile) ? readFileSync(stampFile, "utf8").trim() : "";

if (stamp === hash && existsSync(path.join(dist, "index.html"))) {
	console.log(`[web] build is up to date (${hash}).`);
	process.exit(0);
}
console.log(`[web] building (${stamp ? `${stamp} → ${hash}` : "no build yet"})…`);
const t0 = Date.now();
const r = spawnSync("npm run build -w web", { cwd: ROOT, stdio: "inherit", shell: true });
if (r.status !== 0) {
	console.error(`[web] build failed (exit code ${r.status}).`);
	process.exit(r.status || 1);
}
writeFileSync(stampFile, `${hash}\n`);
console.log(`[web] built in ${((Date.now() - t0) / 1000).toFixed(1)} s.`);
