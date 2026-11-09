# Learning Engine

Local web app that runs the learning-system agents (pi SDK) with agent definitions loaded from the
Obsidian vault (`learning-vault`). Design: `Plans/learning-system.md` and
`Plans/foundation-implementation.md` in the vault.

## Setup on a new machine (desktop/laptop)

Requirements: **Node 24**, **git**, **GitHub CLI** (`gh`), and **pi** installed and logged in
(`~/.pi/agent/auth.json` exists; run `pi` once and log in to Anthropic).
For the Extractor's Canvas tools: a Canvas token in `~/.pi/agent/canvas.json` (run `/canvas-login`
in pi once; the Engine reads the same file).

1. Log in to GitHub: `gh auth login` (HTTPS, authenticate git with your credentials).
2. Clone both repos next to each other, using the same paths as on the other machine:
   ```powershell
   mkdir E:\Learning; cd E:\Learning
   gh repo clone learning-vault Pi_AI
   gh repo clone learning-engine Engine
   ```
3. Create the config (never committed):
   ```powershell
   cd E:\Learning\Engine
   copy .env.example .env
   ```
   Fill in `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` (Supabase dashboard → Project Settings → API).
   Check that `VAULT_PATH` points to the vault.
4. Install: `npm install`
5. Start: `npm run dev`. This starts the server (port `PORT`, default 5174) and the web app
   (http://127.0.0.1:5173), and opens the browser.

Stop with **Ctrl+C**. Pending vault changes are committed and pushed before the server exits.

## Supabase

SQL migrations are in `supabase/migrations/`. Apply each new file by hand in the Supabase
SQL editor, in order. The server uses the service-role key, so tables have RLS enabled and no
public policies.

- `0001_test_records.sql`: Foundation test table.
- `0002_extractor.sql`: subjects, knowledge graph (topics, items, prerequisites), documents,
  sources, past exams, imports and jobs (Step 1, Extractor).
- `0003_quizzer.sql`: calibration runs, quiz attempts, mastery per item × level and difficulties
  (Step 2, Quizzer).

## What happens on start

- `git pull --rebase` in the vault. If it fails (conflict or offline), a warning banner is shown
  and the Engine continues with the local copy.
- The vault is watched. 60 s after the last change, everything is committed
  (`auto-sync from <hostname> <time>`) and pushed. A rejected push does a pull --rebase and
  retries once.
- The knowledge-note index is built (scans `Kunskap/` and `Subjects/` for frontmatter `id`).
- Import jobs left `running` by this machine go back to `queued`. **The job queue is paused**
  until you press Start.

## Extractor and the jobs panel

Pick **Extractor** in the agent picker (header) and write e.g. "Importera TMA976". It saves the
course goal and proposes documents. After you confirm, it queues an import: one background job per
document (or page range) plus a final graph pass.

- The **jobs badge** in the header (e.g. "⚙ 1 körs · 12 i kö · 1 fel") opens the jobs panel:
  the latest import, its jobs with status/errors, **Start/Pausa**, "Försök igen" on failed jobs, and
  the import report. Pause lets the running job finish, then stops.
- Jobs run one at a time, each a fresh headless pi session (`Agent/ExtractorDocument.md` or
  `Agent/ExtractorGraph.md`). Their sessions are saved in `.sessions/jobs/` for debugging.
- On a usage/rate-limit error the job goes back to the queue and the queue pauses (toast). Press
  Start to continue. Dev test without using the model: `JOBS_SIMULATE_LIMIT=1` in `.env`.
- Notes are written to the vault: `Kunskap/<Topic>/…`, `Subjects/<CODE>.md`, originals in
  `Material/<CODE>/`. Frontmatter and the generated blocks (`engine:start/end`) are overwritten;
  change structure through the Extractor chat.
- In an Extractor chat, 📎 also accepts PDFs. Attachments are stored in `Material/_inbox/` (photos
  downscaled) and filed under a subject by the Extractor.

## Quizzer

Pick **Quizzer** and write e.g. "Kalibrera Taylorutveckling". It calibrates one topic of a subject
top-down (the topic's content items, then prerequisites as deep as needed) with multiple-choice cards:
3–5 options, **Vet inte**, a confidence slider (0–100 %, no default) and **Fel i frågan** (flag +
comment). Keys: `1`–`5` pick, `←`/`→` slider ±10, `Enter` = Svara. Item and level are shown after
answering, with **Varför?** for the explanation.

- Every answered/flagged card is stored in `quiz_attempts`. The Quizzer sets levels per item
  (`item_mastery`: känner till / förstår / kan tillämpa, basis tested or inferred; knowing an item
  marks its untested prerequisites as inferred).
- Item notes get `mastery` + `assessed` frontmatter and a generated block under `## Svårigheter`
  (from `item_difficulties`; change it by asking an agent). Text outside the block is kept.
- A run left unfinished (chat closed, Stop) is resumed by the next calibration of the same topic.
  "Nu räcker det" finishes it with a summary (shown in the chat, stored in `calibration_runs`).

## Layout

```
server/   Node + TypeScript (Express + ws, pi SDK)
  dev.mjs                dev runner: restarts the server when src/ files change (chokidar, mtime-based)
  src/config.ts          .env loading/validation
  src/vault/agents.ts    Agent/<Role>.md → agent definition + system prompt
  src/vault/skills.ts    frontmatter skills → Skills/<name>/SKILL.md
  src/vault/sync.ts      git pull/commit/push of the vault
  src/vault/knowledge.ts Kunskap/ + Subjects/ note rendering (one-way from Supabase)
  src/tools/registry.ts  custom tools by name (+ allowed built-in pi tools), per-session context
  src/tools/test.ts      save_test_record / list_test_records
  src/tools/web.ts       fetch_webpage
  src/canvas/            Canvas client + the 5 canvas_* tools (copied from the pi extension)
  src/documents/         PDFs (mupdf text + page images), photos (sharp), read_document
  src/graph/             subjects, knowledge graph, documents, exams (store + tools)
  src/jobs/              job runner, queue_import / job_status / finish_job
  src/mastery/           calibration runs, ask_mcq, set_mastery (+ inference), difficulties
  src/uploads.ts         register_upload;  src/uploadRoute.ts  POST /api/upload
  src/agentSession.ts    pi session from an agent definition
  src/ws.ts              WebSocket protocol (types in src/protocol.ts)
web/      React + Vite chat UI (Markdown + KaTeX, images/PDFs, tool activity, agent picker, jobs panel,
          Quizzer cards)
sympy/    Python/SymPy helper (placeholder)
supabase/migrations/     SQL
.sessions/               local pi chat + job sessions (gitignored, not synced)
.cache/pages/            rendered PDF pages (gitignored, not synced)
```

## Agent definitions (in the vault)

`Agent/<Role>.md`: frontmatter `model` (id, or `provider/id`), `thinking`
(off|minimal|low|medium|high|xhigh|max), `tools` (custom tool names or built-in pi tools:
read, bash, edit, write, grep, find, ls, powershell; built-ins run in the vault folder),
`skills` (names of `Skills/<name>/`; they need the `read` or `bash` tool), `include` (names of
shared rule notes `Agent/<name>.md`, inserted after the role body), `chat` (default true; `false` =
job-only role, hidden from the picker) and `uploads` (`material` = chat attachments are stored in
the vault). The body has two H1 parts: `# Notes` (purpose/rationale for humans and other agents,
never sent) and `# Prompt` (the instructions). Only the text after the first line that is exactly
`# Prompt` is used; a note without it fails to load (shown in the UI). The system prompt is the
`# Prompt` parts of `Agent/_System.md` + role note + included notes, plus `USER.md` (whole), in XML
tags, and it replaces pi's default prompt. A new chat
re-reads the notes. The picker lists `Agent/*.md` not starting with `_` that have a `model` and
no `chat: false`.
