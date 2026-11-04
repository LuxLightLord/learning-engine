// Dev runner: starts the server and restarts it when a file in src/ really changes.
// Replaces `node --watch`, which on Windows also restarts on file *reads* (e.g. when pi lazily
// imports modules at the first prompt), killing open chats and running jobs.
// chokidar compares modification times, so reads/scans don't trigger a restart.
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { watch } from "chokidar";

const here = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.join(here, "src");
let child;
let restarting = false;
let stopping = false;
let timer;

function start() {
	child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], { cwd: here, stdio: "inherit" });
	child.on("exit", (code) => {
		child = undefined;
		if (stopping) process.exit(code ?? 0);
		if (restarting) {
			restarting = false;
			start();
		} else {
			console.log(`[dev] server exited (code ${code}). Waiting for file changes before restarting…`);
		}
	});
}

function restart(file) {
	console.log(`[dev] ${path.relative(here, file)} changed, restarting server…`);
	if (!child) return start();
	restarting = true;
	child.kill();
}

watch(srcDir, { ignoreInitial: true, awaitWriteFinish: { stabilityThreshold: 200 } }).on("all", (_event, file) => {
	clearTimeout(timer);
	timer = setTimeout(() => restart(file), 300);
});

// Ctrl+C reaches the child too (same console); give it time to flush the vault sync, then exit.
for (const sig of ["SIGINT", "SIGTERM"]) {
	process.on(sig, () => {
		if (!child) process.exit(0);
		stopping = true;
		setTimeout(() => child?.kill(), 15_000).unref();
	});
}

start();
