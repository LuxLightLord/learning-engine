# Internals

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
  src/tools/web.ts       fetch_webpage
  src/canvas/            Canvas client + the 5 canvas_* tools (copied from the pi extension)
  src/documents/         PDFs (mupdf text + page images), photos (sharp), read_document
  src/graph/             subjects, knowledge graph, documents, exams (store + tools)
  src/jobs/              job runner, queue_import / job_status / finish_job
  src/mastery/           calibration runs, ask_mcq, set_mastery (+ inference), difficulties, topic scope
  src/teaching/          teaching runs/notes/progress, exercise cards (ask_exercise), give_feedback,
                         drill runs (drill.ts: start_drill), worked examples (examples.ts: show_example,
                         give_example_feedback, answer_step_question; exampleValidate.ts: KaTeX checks;
                         exampleLines.ts: hidden lines, queue, pause rules; exampleTex.ts: \hl/\hlb, shared with web)
  src/grading/           Grader: grading runs, graded problems, mock timer/panel (store) + tools
  src/memorize/          Memorera: cards/filters/state/overview (store), FSRS + queue (scheduler), fitting
                         (optimize), CardMaker + card-grading tools; test.ts = scheduler unit tests
  src/phone.ts           LAN phone upload listener (QR tokens)
  src/graph/course.ts    course graph (nodes, derived edges, cycle-breaking, status) for /api/course-graph
  src/graph/review.ts    analyze_graph, queue_graph_review, list_exams, set_exam_reserved
  src/sympy/checker.ts   client for the SymPy helper (lazy long-lived Python process)
  src/events.ts          graph_changed notifications
  src/uploads.ts         register_upload;  src/uploadRoute.ts  POST /api/upload
  src/agentSession.ts    pi session from an agent definition
  src/ws.ts              WebSocket: one Viewer per tab, routes chat messages (types in src/protocol.ts)
  src/chats/             saved chats (store), saved cards (cards), ChatRuntime = one open chat shared by
                         its tabs (runtime), the open runtimes (registry)
web/      React + Vite UI: course graph (@xyflow/react + dagre) + node panel, chat (Markdown + KaTeX,
          images/PDFs, tool activity, agent picker, jobs panel, MCQ and exercise cards, summary boxes)
sympy/    Python/SymPy answer checker (checker.py, JSON lines over stdin/stdout)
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
