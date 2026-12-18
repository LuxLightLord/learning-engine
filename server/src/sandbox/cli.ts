/**
 * Sandbox commands (Archive/sandbox-plan.md), run from the Engine root:
 *
 *   npm run dev:sandbox                      checks Docker + local Supabase, then `npm run dev` with ENGINE_ENV=sandbox
 *   npm run sandbox:snapshot                 READ-ONLY dump of the real DB + fetch of the real vault, then reset
 *   npm run sandbox:reset [-- --exp <name>]  vault clone + local DB back to the snapshot (optionally + exp/<name>)
 *   npm run sandbox:worktree <name>          Engine worktree E:\Learning\Engine-exp-<name> on a new branch exp/<name> from main
 *   npm run sandbox:worktree -- --remove <name>   removes that folder (the branch is kept)
 *
 * The real database is only ever read, by `supabase db dump` in snapshot. Everything else targets the local Supabase.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import postgres from "postgres";
import {
	CliError,
	ROOT,
	SANDBOX_VAULT,
	SNAPSHOT_DIR,
	SNAPSHOT_FILE,
	checkLocalSupabase,
	fail,
	git,
	mainCheckout,
	portInUse,
	readEnvFile,
	runLive,
	sandboxEnv,
} from "./env.ts";

/** The real vault (origin of the clone; read only, by git fetch). */
const REAL_VAULT = "E:\\Learning\\Pi_AI";
const SNAPSHOT_INFO = path.join(SNAPSHOT_DIR, "info.json");
const SUPABASE_JS = path.join(ROOT, "node_modules", "supabase", "dist", "supabase.js");
const MIGRATIONS = path.join(ROOT, "supabase", "migrations");

/** Run the Supabase CLI (node script, no shell: the DB URL with its password is passed as one argument). */
function supabaseCli(args: string[]): Promise<void> {
	if (!existsSync(SUPABASE_JS)) fail(`The Supabase CLI isn't installed (${SUPABASE_JS}). Run npm install in Engine/.`);
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [SUPABASE_JS, ...args], { cwd: ROOT, stdio: "inherit", windowsHide: true });
		child.on("error", reject);
		child.on("exit", (code) => (code === 0 ? resolve() : reject(new CliError(`supabase ${args[0]} ${args[1] ?? ""} failed (exit code ${code}).`))));
	});
}

const isLocalDbUrl = (url: string) => /^postgres(ql)?:\/\/[^@]*@(127\.0\.0\.1|localhost)[:/]/i.test(url);

/** The local Postgres of the sandbox (SUPABASE_DB_URL in .env.sandbox; must be local). */
function localDbUrl(): string {
	const url = sandboxEnv().SUPABASE_DB_URL?.trim();
	if (!url) fail("SUPABASE_DB_URL is missing in .env.sandbox (local: postgresql://postgres:postgres@127.0.0.1:54322/postgres).");
	if (!isLocalDbUrl(url)) fail("SUPABASE_DB_URL in .env.sandbox must be the local Supabase (127.0.0.1 / localhost).");
	return url;
}

/** The sandbox Engine must be stopped (reset rewrites its DB and vault). */
async function requireEngineStopped(): Promise<void> {
	const port = Number(sandboxEnv().PORT ?? "5184");
	if (await portInUse(port)) fail(`The sandbox Engine is running (port ${port}). Stop dev:sandbox first.`);
}

function arg(args: string[], name: string): string | undefined {
	const i = args.indexOf(name);
	if (i < 0) return undefined;
	const v = args[i + 1];
	if (!v || v.startsWith("--")) fail(`${name} needs a value.`);
	return v;
}

async function dev(): Promise<void> {
	await checkLocalSupabase();
	console.log("SANDBOX: Docker and the local Supabase are running. Starting the sandbox Engine…");
	await runLive("npm", ["run", "dev"], { cwd: ROOT, env: { ...process.env, ENGINE_ENV: "sandbox" } });
}

async function snapshot(): Promise<void> {
	await checkLocalSupabase();
	await requireEngineStopped();

	// 1. READ-ONLY dump of the real DB (pg_dump in Docker via the Supabase CLI).
	const realEnvFile = path.join(await mainCheckout(), ".env");
	if (!existsSync(realEnvFile)) fail(`Missing ${realEnvFile} (SUPABASE_DB_URL of the real DB).`);
	const realDb = readEnvFile(realEnvFile).SUPABASE_DB_URL?.trim();
	if (!realDb) fail("SUPABASE_DB_URL is missing in .env (needed to read the real DB).");
	mkdirSync(SNAPSHOT_DIR, { recursive: true });
	const tmp = `${SNAPSHOT_FILE}.tmp`;
	rmSync(tmp, { force: true });
	console.log("▸ Dumping the real DB (read only, data of schema public)…");
	// schema_migrations is excluded: reset records the local migration files itself.
	await supabaseCli(["db", "dump", `--remote=${realDb}`, "--data-only", "--schema", "public", "--exclude", "public.schema_migrations", "--file", tmp]);
	if (!existsSync(tmp)) fail("The dump wrote no file.");
	renameSync(tmp, SNAPSHOT_FILE);

	// 2. Vault: clone (push disabled) or fetch from the local real vault; tag snapshot = origin/main.
	if (!existsSync(SANDBOX_VAULT)) {
		console.log(`▸ Cloning ${REAL_VAULT} → ${SANDBOX_VAULT}…`);
		mkdirSync(path.dirname(SANDBOX_VAULT), { recursive: true });
		await git(path.dirname(SANDBOX_VAULT), "clone", REAL_VAULT, SANDBOX_VAULT);
		await git(SANDBOX_VAULT, "remote", "set-url", "--push", "origin", "DISABLED");
	} else {
		console.log("▸ Fetching the real vault…");
		await git(SANDBOX_VAULT, "fetch", "origin");
	}
	const pushUrl = (await git(SANDBOX_VAULT, "remote", "get-url", "--push", "origin")).trim();
	if (pushUrl !== "DISABLED") fail(`The vault clone's push URL is "${pushUrl}", expected DISABLED. Fix it: git remote set-url --push origin DISABLED`);
	await git(SANDBOX_VAULT, "tag", "-f", "snapshot", "origin/main");
	const commit = (await git(SANDBOX_VAULT, "log", "-1", "--format=%h %s", "snapshot")).trim();
	writeFileSync(SNAPSHOT_INFO, `${JSON.stringify({ created_at: new Date().toISOString(), vault_commit: commit }, null, 2)}\n`);
	console.log(`✓ Snapshot taken (vault ${commit}).`);

	// 3. Reset onto it.
	await reset([]);
}

async function reset(args: string[]): Promise<void> {
	const exp = arg(args, "--exp");
	if (exp !== undefined && !/^[\w.-]+$/.test(exp)) fail(`Invalid experiment name "${exp}".`);
	await checkLocalSupabase();
	await requireEngineStopped();
	if (!existsSync(SNAPSHOT_FILE) || !existsSync(SANDBOX_VAULT)) fail("No snapshot yet. Run npm run sandbox:snapshot first.");
	const dbUrl = localDbUrl();
	const v = (...a: string[]) => git(SANDBOX_VAULT, ...a);
	if ((await v("tag", "--list", "snapshot")).trim() !== "snapshot") fail("The vault clone has no snapshot tag. Run npm run sandbox:snapshot.");
	if (exp) {
		try {
			await v("rev-parse", "--verify", "--quiet", `refs/heads/exp/${exp}`);
		} catch {
			fail(`The vault clone has no branch exp/${exp}.`);
		}
	}

	// 1. Vault: what is wiped, then hard reset of branch sandbox to the snapshot.
	const dirty = (await v("status", "--porcelain", "--untracked-files=all")).trimEnd();
	const head = (await v("rev-parse", "--abbrev-ref", "HEAD")).trim();
	const lost =
		head === "sandbox" ? (await v("log", "--oneline", "--no-merges", "snapshot..HEAD", "--not", "--glob=refs/heads/exp/*")).trim() : "";
	if (dirty || lost) {
		console.log("▸ Wiped from the vault clone:");
		if (dirty) for (const l of dirty.split("\n")) console.log(`   ${l}`);
		if (lost) for (const l of lost.split("\n")) console.log(`   commit ${l}`);
	} else console.log("▸ Vault clone: nothing to wipe.");
	await v("checkout", "-f", "-B", "sandbox", "snapshot");
	await v("reset", "--hard", "snapshot");
	await v("clean", "-fd");

	// 2. Optional experiment branch on top.
	if (exp) {
		console.log(`▸ Merging exp/${exp}…`);
		try {
			await v("merge", "--no-edit", `exp/${exp}`);
		} catch (err) {
			await v("merge", "--abort").catch(() => undefined);
			fail(`Merging exp/${exp} onto the snapshot failed (conflict?). The merge was aborted; the vault is at the snapshot and the DB was NOT reset.\n${(err as Error).message}`);
		}
	}

	// 3. DB: recreate the local schema from supabase/migrations, then load the snapshot data.
	console.log("▸ Resetting the local DB (supabase db reset, local)…");
	await supabaseCli(["db", "reset", "--no-seed"]);
	console.log("▸ Loading the snapshot data…");
	const sql = postgres(dbUrl, { ssl: false, max: 1, onnotice: () => undefined });
	const counts: { table: string; rows: number }[] = [];
	try {
		await sql.unsafe(`create table if not exists public.schema_migrations (
  name text primary key,
  applied_at timestamptz not null default now()
);
alter table public.schema_migrations enable row level security;`);
		const files = readdirSync(MIGRATIONS).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
		if (files.length) await sql`insert into public.schema_migrations ${sql(files.map((name) => ({ name })))} on conflict do nothing`;
		const tables = (await sql<{ tablename: string }[]>`select tablename from pg_tables where schemaname = 'public' and tablename <> 'schema_migrations'`).map((t) => t.tablename);
		const dump = readFileSync(SNAPSHOT_FILE, "utf8");
		try {
			await sql.begin(async (tx) => {
				if (tables.length) await tx.unsafe(`truncate ${tables.map((t) => `public."${t}"`).join(", ")} cascade`);
				await tx.unsafe(dump);
			});
		} catch (err) {
			fail(`Loading the snapshot failed and was rolled back (schema drift between the real DB and supabase/migrations?):\n${(err as Error).message}`);
		}
		for (const t of tables) {
			const [{ n }] = await sql.unsafe<{ n: string }[]>(`select count(*)::text as n from public."${t}"`);
			counts.push({ table: t, rows: Number(n) });
		}
	} finally {
		await sql.end({ timeout: 5 });
	}

	// 4. Summary.
	const info = existsSync(SNAPSHOT_INFO) ? (JSON.parse(readFileSync(SNAPSHOT_INFO, "utf8")) as { created_at?: string; vault_commit?: string }) : {};
	counts.sort((a, b) => b.rows - a.rows);
	console.log("");
	console.log(`✓ Sandbox reset to the snapshot of ${info.created_at ? new Date(info.created_at).toLocaleString("sv-SE") : "?"} (vault ${info.vault_commit ?? "?"})`);
	console.log(`  Experiment: ${exp ? `exp/${exp}` : "none"}`);
	console.log("  Rows (largest tables):");
	for (const c of counts.slice(0, 12)) console.log(`    ${c.table.padEnd(28)} ${c.rows}`);
	console.log(`  (${counts.length} tables, ${counts.reduce((s, c) => s + c.rows, 0)} rows in total)`);
}

/** Engine worktree for a code experiment (only one sandbox Engine runs at a time: same ports). */
async function worktree(args: string[]): Promise<void> {
	const remove = args[0] === "--remove";
	const name = remove ? args[1] : args[0];
	if (!name || !/^[\w.-]+$/.test(name)) fail("Usage: npm run sandbox:worktree <name>  |  npm run sandbox:worktree -- --remove <name>");
	const main = await mainCheckout();
	const dir = path.join(path.dirname(main), `Engine-exp-${name}`);
	if (remove) {
		if (!existsSync(dir)) fail(`${dir} doesn't exist.`);
		console.log(`▸ Removing the worktree ${dir}…`);
		await git(main, "worktree", "remove", dir);
		console.log(`✓ Removed. The branch exp/${name} is kept (merge it, or delete it with git branch -D exp/${name}).`);
		return;
	}
	if (existsSync(dir)) fail(`${dir} already exists.`);
	console.log(`▸ git worktree add ${dir} -b exp/${name} main…`);
	await git(main, "worktree", "add", dir, "-b", `exp/${name}`, "main");
	const envFrom = path.join(main, ".env.sandbox");
	if (existsSync(envFrom)) writeFileSync(path.join(dir, ".env.sandbox"), readFileSync(envFrom));
	else console.log(`⚠ ${envFrom} doesn't exist: create .env.sandbox in the worktree yourself.`);
	console.log("▸ npm install…");
	await runLive("npm", ["install"], { cwd: dir });
	const port = Number(sandboxEnv().PORT ?? "5184");
	console.log("");
	console.log(`✓ Worktree ready: ${dir} (branch exp/${name})`);
	console.log(`  Start it: cd ${dir}; npm run dev:sandbox`);
	console.log("  Only one sandbox Engine at a time (same ports): stop the one in Engine/ first.");
	if (await portInUse(port)) console.log(`  ⚠ A sandbox Engine is running now (port ${port}).`);
	console.log(`  Done: merge exp/${name} into main, then npm run sandbox:worktree -- --remove ${name}`);
}

const [cmd, ...rest] = process.argv.slice(2);
try {
	if (cmd === "dev") await dev();
	else if (cmd === "snapshot") await snapshot();
	else if (cmd === "reset") await reset(rest);
	else if (cmd === "worktree") await worktree(rest);
	else throw new CliError(`Unknown command "${cmd ?? ""}". Use dev, snapshot, reset or worktree.`);
} catch (err) {
	console.error(`✗ ${(err as Error).message}`);
	process.exit(1);
}
