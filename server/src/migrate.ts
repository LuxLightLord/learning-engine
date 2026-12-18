/**
 * Migration runner: applies supabase/migrations/*.sql to the Supabase Postgres database directly
 * (SUPABASE_DB_URL in .env; the service-role key can't run DDL). Applied files are recorded in
 * public.schema_migrations. Each file runs in its own transaction together with its record, and the
 * run stops at the first error.
 *
 *   npm run migrate                   status: applied and pending files (changes nothing)
 *   npm run migrate -- --show         status + the SQL of the pending files
 *   npm run migrate -- --apply        apply all pending files, in order
 *   npm run migrate -- --baseline 0009  record files up to 0009 as applied WITHOUT running them
 *                                     (once, for a database migrated by hand)
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const DIR = path.join(ROOT, "supabase", "migrations");
/** Sandbox mode (ENGINE_ENV=sandbox): .env.sandbox and the local Supabase (Archive/sandbox-plan.md). */
const SANDBOX = process.env.ENGINE_ENV === "sandbox";
const ENV = path.join(ROOT, SANDBOX ? ".env.sandbox" : ".env");

function fail(msg: string): never {
	console.error(`✗ ${msg}`);
	process.exit(1);
}

if (existsSync(ENV)) process.loadEnvFile(ENV);
const url = process.env.SUPABASE_DB_URL?.trim();
if (!url) fail(`SUPABASE_DB_URL is missing in ${path.basename(ENV)} (Supabase dashboard → Connect → Session pooler connection string with the DB password).`);
const local = /^postgres(ql)?:\/\/[^@]*@(127\.0\.0\.1|localhost)[:/]/i.test(url);
if (SANDBOX && !local) fail("SANDBOX: SUPABASE_DB_URL in .env.sandbox must be the local Supabase (127.0.0.1 / localhost).");
if (SANDBOX) console.log("SANDBOX: local Supabase");

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const show = args.includes("--show");
const bi = args.indexOf("--baseline");
const baseline = bi >= 0 ? args[bi + 1] : undefined;
if (bi >= 0 && !/^\d{4}$/.test(baseline ?? "")) fail("--baseline needs a 4-digit migration number, e.g. --baseline 0009.");
if (apply && baseline) fail("Use --apply and --baseline in separate runs.");

const files = readdirSync(DIR)
	.filter((f) => /^\d{4}_.+\.sql$/.test(f))
	.sort();

const sql = postgres(url, { ssl: local ? false : "require", prepare: false, max: 1, onnotice: () => undefined });

try {
	const [{ exists }] = await sql<{ exists: boolean }[]>`select to_regclass('public.schema_migrations') is not null as exists`;
	if (!exists) {
		if (!baseline) {
			fail(
				"public.schema_migrations doesn't exist yet. Run once with --baseline <last applied number> (e.g. --baseline 0009) to record the migrations you applied by hand.",
			);
		}
		await sql.unsafe(`create table public.schema_migrations (
  name text primary key,
  applied_at timestamptz not null default now()
);
alter table public.schema_migrations enable row level security;`);
		console.log("Created public.schema_migrations.");
	}

	const applied = new Set((await sql<{ name: string }[]>`select name from public.schema_migrations`).map((r) => r.name));
	const unknown = [...applied].filter((n) => !files.includes(n));
	if (unknown.length) console.log(`⚠ Recorded but not in ${path.relative(ROOT, DIR)}: ${unknown.join(", ")}`);

	if (baseline) {
		const upTo = files.filter((f) => f.slice(0, 4) <= baseline && !applied.has(f));
		if (upTo.length) await sql`insert into public.schema_migrations ${sql(upTo.map((name) => ({ name })))}`;
		console.log(upTo.length ? `Recorded as applied (not run): ${upTo.join(", ")}` : `Nothing to record up to ${baseline}.`);
		upTo.forEach((f) => applied.add(f));
	}

	const pending = files.filter((f) => !applied.has(f));
	// A gap (a pending file older than an applied one) usually means a hand-applied file that isn't recorded.
	const newestApplied = files.filter((f) => applied.has(f)).at(-1);
	const gaps = newestApplied ? pending.filter((f) => f < newestApplied) : [];

	console.log(`Applied: ${files.filter((f) => applied.has(f)).length}/${files.length}${newestApplied ? ` (newest ${newestApplied})` : ""}`);
	console.log(pending.length ? `Pending: ${pending.join(", ")}` : "Pending: none");
	if (gaps.length) fail(`Pending files older than an applied one: ${gaps.join(", ")}. Check them by hand before applying anything.`);

	if (show) for (const f of pending) console.log(`\n----- ${f} -----\n${readFileSync(path.join(DIR, f), "utf8").trim()}`);

	if (apply) {
		for (const f of pending) {
			const text = readFileSync(path.join(DIR, f), "utf8");
			try {
				await sql.begin(async (tx) => {
					await tx.unsafe(text);
					await tx`insert into public.schema_migrations (name) values (${f})`;
				});
			} catch (err) {
				fail(`${f} failed and was rolled back: ${(err as Error).message}`);
			}
			console.log(`✓ Applied ${f}`);
		}
		if (!pending.length) console.log("Nothing to apply.");
	} else if (pending.length && !show) {
		console.log("Run with --show to see the SQL, --apply to apply.");
	}
} finally {
	await sql.end({ timeout: 5 });
}
