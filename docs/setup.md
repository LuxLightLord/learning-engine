# Setup

Local web app that runs the learning-system agents (pi SDK) with agent definitions loaded from the
Obsidian vault (`learning-vault`). Design: `Archive/learning-system.md` and
`Archive/foundation-implementation.md` in the vault.

## Setup on a new machine (desktop/laptop)

Requirements: **Node 24**, **git**, **GitHub CLI** (`gh`), and **pi** installed and logged in
(`~/.pi/agent/auth.json` exists; run `pi` once and log in to Anthropic).
For the Extractor's Canvas tools: a Canvas token in `~/.pi/agent/canvas.json` (run `/canvas-login`
in pi once; the Engine reads the same file).
For the Teacher's exercise checking: **Python ≥ 3.10** on PATH and `pip install sympy` (set `PYTHON`
in `.env` if the interpreter isn't called `python`).

1. Log in to GitHub: `gh auth login` (HTTPS, authenticate git with your credentials).
2. Clone both repos next to each other, using the same paths as on the other machine:
   ```powershell
   mkdir E:\Learning; cd E:\Learning
   gh repo clone learning-vault Pi_AI
   gh repo clone learning-engine Engine
   ```
   Others: clone
   [learning-vault-public](https://github.com/LuxLightLord/learning-vault-public) as the vault and fill in `USER.md`.
3. Create the config (never committed):
   ```powershell
   cd E:\Learning\Engine
   copy .env.example .env
   ```
   Fill in `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` (Supabase dashboard → Project Settings → API).
   Check that `VAULT_PATH` points to the vault.
4. Install: `npm install`
5. Start: `npm run dev`. This starts the server (port `PORT`, default 5174) and the web app
   (http://127.0.0.1:5173), and opens the browser. Or install the tray app (below) and start it from there.

Stop with **Ctrl+C** (or close the console window). Pending vault changes are committed and pushed before the
server exits.

## Tray app (desktop and laptop)

A tray icon (Windows PowerShell 5.1, nothing to install) that runs the Engine without a console, by default with
Windows, and opens the UI in the browser or as an app window (`Archive/desktop-app-plan.md` and
`Archive/open-in-browser-plan.md` in the vault).

**Install (once per machine):** `powershell -ExecutionPolicy Bypass -File tray\install.ps1` in `Engine/`. It creates
the Start menu shortcut **Learning Engine (start)** (starts the tray if needed and opens the app) and the Startup
shortcut (tray menu *Starta med Windows*, on by default). `tray\uninstall.ps1` removes both. Settings per machine:
`tray/settings.json` (gitignored: `devMode`, `startWithWindows`, `openInBrowser`).

**Browser tab or app window:** with *Öppna i webbläsare* checked (the default), the tray's *Öppna* (also the
double-click, the Start menu shortcut and Sandbox ▸ Öppna) opens the UI in a tab in the Windows default browser.
Unchecked, it opens the installed app, without it Chrome/Edge `--app`, else the default browser. To install the app
(once per machine, only needed for the app window): with the Engine running, open http://127.0.0.1:5173 in Chrome or
Edge → *Install app* (the install icon in the address bar). The sandbox (http://127.0.0.1:5183) installs as its own orange app,
**Learning Engine SANDBOX**.

**The menu:** Öppna (also a double-click) · Starta / Stoppa / Starta om · *Kod ändrad: Starta om* · Dev-läge ·
Starta med Windows · Öppna i webbläsare · Visa logg · Sandbox ● / ○ ▸ (Starta, Stoppa, Öppna, Snapshot, Reset ▸ Clean / `exp/*`; only
where `.env.sandbox` exists) · Avsluta. Icon: grey = stopped, yellow = starting / stopping / vault syncing or vault
warning, green = running, red = error (with a notification). A blue dot = the code changed since the Engine started.

- **Production mode (default):** the web is built in advance (`npm run web:build-if-changed`, only when `web/`
  changed; ~3 s) and the Engine serves it on 5173 itself (`WEB_MODE=prod`); the API stays on 5174.
- **Dev-läge:** the server + Vite with hot reload on 5173, as `npm run dev` but without the server's auto-restart.
  Switching offers a restart. The sandbox follows the same setting.
- **Code changes never restart the Engine by themselves.** The tray shows *Kod ändrad: Starta om* (any change in
  production mode; server changes only in Dev-läge); a click rebuilds the web if needed and restarts. Open chats
  reconnect and resume.
- **Stopping** (Stoppa, Starta om, Avsluta, Windows logoff/shutdown) uses `POST /api/shutdown` (local only, header
  `X-Engine-Shutdown: 1`), the same as Ctrl+C: chats are saved and the vault is pushed. After 15 s the process tree
  is killed (a warning in the log). *Avsluta* also stops a running sandbox (Engine + `supabase stop`).
- **Always-on vault:** besides the pull at start, the vault is pulled every 5 min. The job queue still starts paused.
- **Sandbox ▸ Starta** starts Docker Desktop if needed (left running), `supabase start`, then the sandbox Engine;
  **Stoppa** stops the Engine and Supabase. **Snapshot / Reset** stop the sandbox Engine if it runs, start Docker +
  Supabase if needed, run `npm run sandbox:snapshot` / `sandbox:reset [-- --exp <name>]`, notify *klar* /
  *misslyckades (se logg)*, then start the Engine again if it ran (or stop Supabase again if they started it).
  Worktree sandboxes (`sandbox:worktree`) are still started by hand.
- **An Engine started by hand** (`npm run dev`) is taken over by the tray (green; Stoppa stops it).

**Logs:** `Engine/.logs/engine.log` and `sandbox.log` (gitignored); a new file per start, the previous one is kept
as `.1`. Tray errors are written to `engine.log` as `[tray] ERROR …`.

**Troubleshooting**
- *Nothing happens / script blocked:* the shortcuts run `powershell -ExecutionPolicy Bypass`; if a policy (GPO) or an
  antivirus blocks hidden PowerShell, run `powershell -ExecutionPolicy Bypass -File tray\tray.ps1` in a console to
  see the error.
- *Red: "port 5173 är upptagen":* another program (often a leftover `npm run dev` / Vite) listens on the port. Stop
  it (`netstat -ano | findstr :5173` → `taskkill /PID <pid> /T /F`) and press Starta.
- *Red: "kunde inte starta (se logg)":* see *Visa logg* (e.g. a missing `.env`, a failed web build).
- A cold start takes ~5 s (loading the pi SDK blocks the server; the page appears when it is done). With *Starta med
  Windows* the Engine is already running when you open the app.

## Supabase

SQL migrations are in `supabase/migrations/`. The server uses the service-role key, so tables have
RLS enabled and no public policies.

**Applying migrations:** `npm run migrate` (needs `SUPABASE_DB_URL` in `.env`: Supabase → Connect →
Session pooler connection string with the database password; the service-role key can't run DDL).
Applied files are recorded in `public.schema_migrations`.

- `npm run migrate`: status (applied / pending); changes nothing.
- `npm run migrate -- --show`: status + the SQL of the pending files.
- `npm run migrate -- --apply`: applies the pending files in order, each in its own transaction with
  its record; stops at the first error (that file is rolled back).
- `npm run migrate -- --baseline NNNN`: records the files up to NNNN as applied **without running
  them** (once, for a database migrated by hand; done for 0009 on 2026-11-13).
- Without `SUPABASE_DB_URL`, paste a file into the Supabase SQL editor instead and record it with
  `insert into public.schema_migrations (name) values ('NNNN_name.sql');`.


- `0001_test_records.sql`: Foundation test table (dropped again by 0005).
- `0002_extractor.sql`: subjects, knowledge graph (topics, items, prerequisites), documents,
  sources, past exams, imports and jobs (Step 1, Extractor).
- `0003_quizzer.sql`: calibration runs, quiz attempts, mastery per item × level and difficulties
  (Step 2, Quizzer).
- `0004_teacher.sql`: reserved exams, teaching runs + notes, topic progress, exercises + attempts,
  teaching-run links on quiz attempts / mastery / difficulties (Step 4, course graph + Teacher).
- `0005_drop_test_records.sql`: drops the Foundation test table (Assistant role removed).
- `0006_thoughts.sql`: thoughts (Thoughtbox) on quiz and exercise attempts.
- `0007_drop_hints.sql`: drops the exercise hints (`exercises.hints`, `exercise_attempts.hints_used`).
- `0008_points_pause.sql`: points per card (`exercises.points`, `quiz_attempts.points`) + `app_settings`
  for the pause reminder.
- `0009_exercise_parts.sql`: exercise cards with 1+ answer parts (`exercises.answer_parts` replaces
  `answer_spec` / `answer_display`; `exercise_attempts.parts` holds the per-part answers and results).
- `0010_drill.sql`: drill mode: `drill_runs` (items, start level, time) and `drill_run_id` links on
  exercises, exercise/quiz attempts, mastery and difficulties, plus the level per card
  (`exercises.difficulty`, `quiz_attempts.difficulty`).
- `0011_teaching_drill.sql`: `drill_runs.teaching_run_id` (a drill started from the Teacher's item-done box).
- `0012_grader.sql`: the Grader: `grading_runs` (tenta check / mock / free; mock timer and phase) and
  `graded_problems` (transcription, points per part, feedback, unclear readings), plus `grading_run_id`
  links on mastery and difficulties.
- `0013_memorize.sql`: Memorera: `cards` (prompt/answer/reference, SymPy check, write, ladder `after_id`, points, FSRS
  state, pause) and `card_reviews` (the full review log), card batches in the job queue (`imports.kind`, `jobs.kind
  = 'cards'`, `jobs.topic_id`, `jobs.card_scope`), grading runs of kind `card` and `graded_problems.card_id`.

## What happens on start

- The server listens first (port `PORT`, and `WEB_PORT` in production mode); the heavy part (the pi SDK, routes,
  jobs) is loaded right after (`[engine] ready in X ms`). Until then `/api/*` answers 503 and the chat WebSocket waits.
- `git pull --rebase` in the vault, in the background (status "syncing"), and then every 5 min. If it fails
  (conflict or offline), a warning banner is shown and the Engine continues with the local copy.
- The vault is watched. 60 s after the last change, everything is committed
  (`auto-sync from <hostname> <time>`) and pushed. A rejected push does a pull --rebase and
  retries once.
- The knowledge-note index is built (scans `Kunskap/` and `Subjects/` for frontmatter `id`), and rebuilt after a
  pull that brought changes.
- Import jobs left `running` by this machine go back to `queued`. **The job queue is paused**
  until you press Start.
