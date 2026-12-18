# Learning Engine

An AI tutoring system that turns a university course into a knowledge graph, then calibrates, teaches, drills and
grades me through it, all the way to the exam. I built it for my own studies at Chalmers University of Technology
and use it daily for TMA976 (Mathematical Analysis, continuation).

![Course graph and Teacher chat](docs/images/course-graph.png)

> The UI and all learning content are in **Swedish** by design (lectures at Chalmers are in Swedish).
> Code, docs and agent instructions are in English.

## What it does

| Step | Role (AI agent) | What happens |
|---|---|---|
| Extract | **Extractor** | Reads the course's Canvas page, the official syllabus, PDFs (lecture notes, book chapters, ~60 past exams with solutions) and photos of lecture notes. Builds a knowledge graph of topics → items (definitions, theorems, methods) with item-level prerequisites, tags every past exam part with the items it tests, and ranks the most examined items (frequency × points). |
| Calibrate | **Quizzer** | Adaptive multiple-choice quiz, top-down from a topic into its prerequisites, to find my knowledge frontier. Records mastery per item on three levels (knows / understands / applies), tested or inferred. |
| Teach | **Teacher** | One topic at a time along a lesson plan I approve, grounded in the course's own notes and notation: explanation first, with an animated **worked example** (a step player with self-explanation pauses, quick choices and questions per step), then (on **Testa mig**) MCQs and stepwise exercise cards, one per **Fortsätt**. Answers are checked symbolically with **SymPy** (expressions, ODE solutions, limits, sets, intervals); only undecidable answers fall back to AI judgement. |
| Drill | **Driller** | Freshly generated exercises at a chosen difficulty (easy → exam level) for the items I pick; after each card it recommends the next level. |
| Grade | **Grader** | Grades **handwritten solutions from photos** (uploaded from the phone via a QR code) like a strict examiner, with points per part. Runs timed **mock exams** on past exams that were reserved and hidden from all teaching agents. |
| Memorize | **CardMaker** | Flashcards generated from the knowledge graph (definitions, theorems, step-by-step proof ladders, formulas), scheduled with FSRS (parameters fitted on my review log) or SM-2. |

Also: a course graph view (topics laid out by dependency, with mastery, exam weight and open difficulties per node),
Desmos-like math typing in answer fields, the chat and a "Thoughtbox" for thinking aloud while solving (sent to the
agent with the answer), a **feedback box** under every answered card (the agents' comments, a follow-up question with its own answer field, and changed judgements after an objection), a break reminder, and state shared between my desktop and laptop.

| | |
|---|---|
| ![Exercise card](docs/images/exercise-card.png) | ![Memorera](docs/images/memorera.png) |

## Architecture

```mermaid
flowchart LR
  Browser["React web app<br/>(graph, chat, cards)"] <-- WebSocket --> Server
  Phone["Phone<br/>(QR photo upload)"] --> Server
  subgraph Server["Node/TypeScript server"]
    Sessions["pi SDK agent sessions<br/>(one per role)"] --> Tools["Custom tools"]
    Jobs["Background job queue<br/>(headless sessions)"] --> Tools
  end
  Tools --> Supabase[("Supabase / Postgres<br/>structure + learning data")]
  Tools --> Vault["Obsidian vault (git)<br/>prompts + knowledge notes"]
  Tools --> SymPy["Python SymPy<br/>answer checker"]
  Tools --> Canvas["Canvas LMS API"]
  Sessions --> Claude["Claude (Anthropic)"]
```

Key design ideas:

- **Agents are defined in Markdown, not code.** Each role is a note in the Obsidian vault
  ([learning-vault-public](https://github.com/LuxLightLord/learning-vault-public)): frontmatter sets model, thinking
  level and allowed tools; the body has a `# Notes` part (rationale, never sent to the model) and a `# Prompt` part.
  I can tune a prompt in Obsidian and the next chat uses it.
- **Agents change state only through tools.** Every answer, attempt and mastery change goes through a typed tool
  and is logged in Postgres; the agent never writes the database or the notes directly.
- **Split storage.** Supabase holds the structure and raw learning data (single source of truth for both machines);
  the vault holds human-readable notes, generated one-way from the database, with sections that stay mine.
- **Deterministic before AI.** SymPy checks answers when it can; AI judges only what it can't. Grading is a
  separate role from teaching to avoid self-grading bias, and some past exams are reserved, unseen, for a final
  unbiased check.
- **Long imports run as a queue** of fresh headless sessions (one per document, then a graph-merge pass) so no
  context is flooded; the queue pauses itself on rate limits.

## How it was built

I designed the system and wrote the specifications; the code was written by AI coding agents (Claude, running in
the [pi](https://github.com/earendil-works/pi) coding agent) under my direction. The workflow:

1. **Design**: every design question is decided by me and logged (64 decisions so far, with rationale, in
   [`Archive/learning-system.md`](https://github.com/LuxLightLord/learning-vault-public/blob/main/Archive/learning-system.md)).
2. **Plan**: an implementation plan per step, reviewed and approved by me before any code is written
   ([`Plans/`](https://github.com/LuxLightLord/learning-vault-public/tree/main/Plans)).
3. **Execute**: an agent with fresh context implements the approved plan mechanically; ambiguities go back to me
   as questions rather than guesses ([`AGENTS.md`](https://github.com/LuxLightLord/learning-vault-public/blob/main/AGENTS.md)).
4. **Verify**: I use it for real studying, and feedback becomes the next plan.

Built from 2026-11-03 onward: ~18.5k lines of TypeScript/TSX, ~600 lines of Python, 16 SQL migrations.
It replaces an earlier single-course Streamlit app of mine for linear algebra.

## Tech stack

Node 24 · TypeScript · Express + ws · pi SDK · React 19 + Vite · React Flow + dagre · KaTeX · Supabase (Postgres) ·
Python + SymPy · mupdf · sharp · ts-fsrs · MathLive · TipTap.

## Repository layout

```
server/      Node/TypeScript server: agent sessions, tools, job queue, Canvas client, PDF processing, scheduler
web/         React UI: course graph, chat with Markdown + math, MCQ/exercise/exam/flashcard cards
sympy/       Python answer checker (JSON lines over stdin/stdout) + tests
supabase/    SQL migrations
docs/        setup, feature reference and internals
tray/        tray app (PowerShell) + install/uninstall
scripts/     code fingerprints, web build-if-changed
```

## Running it

This is a personal tool, not a packaged product: it needs [pi](https://github.com/earendil-works/pi) logged in to
an Anthropic account, a Supabase project, Python with SymPy and a clone of the vault, and it currently assumes my
Windows paths. See [docs/setup.md](docs/setup.md). Feature reference: [docs/features.md](docs/features.md);
internals (layout, agent definitions): [docs/internals.md](docs/internals.md).

Day to day it runs from a **tray app** (`tray/`, PowerShell, nothing to install): it starts the Engine without a
console (by default with Windows), serves a prebuilt web UI that opens in the browser (or, optionally, as an installed app window, PWA), shows
"Kod ändrad: Starta om" when the code changes, and has a Sandbox submenu. See
[docs/setup.md → Tray app](docs/setup.md#tray-app-desktop-and-laptop).

## Sandbox

A second, isolated Engine for trying prompts, tools, flows and UI without touching the real studies
(`Archive/sandbox-plan.md` in the vault). It runs next to the real one (desktop only) with its own local database
(Supabase in Docker), its own vault clone and its own chats. An orange **SANDBOX** bar is shown on every page.

| | Real | Sandbox |
|---|---|---|
| Start | `npm run dev` | `npm run dev:sandbox` |
| Env file | `.env` | `.env.sandbox` (`ENGINE_ENV=sandbox`) |
| Ports (web / server / phone) | 5173 / 5174 / 5175 | 5183 / 5184 / 5185 |
| Database | Supabase cloud | local Supabase (`http://127.0.0.1:54321`) |
| Vault | `E:\Learning\Pi_AI` (synced) | `E:\Learning\Sandbox\vault` (sync off, push disabled) |
| Chats | `.sessions/` | `.sessions-sandbox/` |

**Setup (once).** Docker Desktop must be running.

1. `npx supabase start` in `Engine/` (the first time downloads the images; `supabase/config.jsonc` is committed).
2. `copy .env.sandbox.example .env.sandbox` and paste the `SERVICE_ROLE_KEY` that `npx supabase status` shows.
3. `npm run sandbox:snapshot`: copies the real data in (see below).

**Everyday use** (in `Engine/`):

- `npm run dev:sandbox`: checks Docker and the local Supabase, then starts the sandbox Engine (http://127.0.0.1:5183).
  The job queue starts paused, as always; the vault is never committed or pushed.
- `npm run sandbox:snapshot`: **reads** the real DB (`supabase db dump` with `SUPABASE_DB_URL` from `.env`, data of
  schema `public`, to `E:\Learning\Sandbox\snapshot\db.sql`), clones or fetches the real vault into
  `E:\Learning\Sandbox\vault` and moves its `snapshot` tag to the real `main`, then resets. One snapshot, overwritten
  each time.
- `npm run sandbox:reset [-- --exp <name>]`: back to the snapshot. The vault clone's branch `sandbox` is hard-reset
  to `snapshot` (uncommitted changes and commits on `sandbox` are lost; the wiped files are listed first;
  `exp/*` branches are kept), optionally `exp/<name>` is merged on top (a conflict aborts the merge and stops), then
  the local DB is recreated from `supabase/migrations` and the snapshot data is loaded. Stop `dev:sandbox` first.
- Prompt experiments: commit them in the vault clone on a branch `exp/<name>`, then `sandbox:reset -- --exp <name>`.
- Code experiments: `npm run sandbox:worktree <name>` makes `E:\Learning\Engine-exp-<name>` on a new branch
  `exp/<name>` from `main` (copies `.env.sandbox`, runs `npm install`); start it with `npm run dev:sandbox` in that
  folder. Only one sandbox Engine at a time (same ports). `npm run sandbox:worktree -- --remove <name>` removes the
  folder (the branch is kept).
- `/playground` (sandbox only): the cards with made-up data in their states (`web/src/playground/`).
- `npx supabase stop` when done (the local Supabase uses a few GB of RAM).

**The puppet loop.** In a sandbox chat, **Modell: Claude / Puppet** picks the model (also mid-chat, when the agent
is idle). A chat remembers its model: reopening it (Chattar, a link, a reload) uses the model it last had; the dropdown
picks the model of new chats and switches the open one. With Puppet, an AI in a terminal plays the agent, with the
real tools and cards:

1. `npm run puppet -- wait` blocks until the next model request and prints what is new since the last reply (user
   messages, tool results), the chat's link and the path of the full request (`E:\Learning\Sandbox\puppet\<id>.json`: system
   prompt, tool definitions, all messages).
2. `npm run puppet -- reply <file.json | ->` answers it:
   ```json
   { "request_id": "…", "text": "…", "tool_calls": [{ "name": "ask_mcq", "args": { } }],
     "prototypes": [{ "title": "Ledtråd", "html": "<button data-action=\"hint\">Visa ledtråd</button>" },
                    { "title": "Kort", "component": "McqCard", "props": { } }] }
   ```
   Tool calls run for real in the sandbox Engine; their results come with the next `wait`. A worked example's
   step question comes as a request marked **SIDE** (a side session): answer it with `answer_step_question`. Prototype blocks show
   free HTML (below) or a component from `web/src/playground/registry.ts`.

**Remote control.** The puppet can also create and drive chats itself (no tab needs to be open; open the printed
link to watch). It never answers cards or presses buttons for you.

- `npm run puppet -- start --teach "TMA976/Potensserier"` (also `--calibrate "<subject>/<topic>"`,
  `--drill "<subject>/<item>[,<item>…]" [--level latt|medium|svar|tenta]`): a new chat with the same seeded start as
  Starta / Kalibrera / Drilla in the graph (names are matched case-insensitively; an unknown one lists candidates).
  `--agent <Role> --prompt "<text>"` starts a role with a message of yours; `--agent <Role> --push reply.json
  [--note "<text>"]` makes a pushed reply the chat's first turn. `--model claude` uses Claude (costs usage even if you
  never open the link); the default is puppet. It prints the chat and its link `http://127.0.0.1:5183/?chat=<id>`.
- `npm run puppet -- push reply.json [--note "<text>"]`: the puppet starts **and** answers a turn (a grey "Puppet" /
  "Puppet: <note>" line in the chat), e.g. to show a new prototype without a message first. The reply is the same
  JSON as for `reply`, without `request_id`. Tool calls run for real and the following requests come to `wait`.
  Refused while the chat is busy or uses Claude.
- `npm run puppet -- model claude|puppet`: switch the chat's model (as the dropdown; open tabs follow).
- `npm run puppet -- state`: the chat's role, model, arbetar / väntar / idle / inte i minnet, tabs, open cards,
  waiting puppet requests, and the other busy chats.
- `push`, `model` and `state` act on the last chat `start` created (`E:\Learning\Sandbox\puppet\last-chat.txt`), or
  `--chat <id>` (an id or a pasted link). Every command prints the chat it acted on.
- Test: `cd server && npx tsx scripts/test-sandbox-control.ts` (against `npm run dev:sandbox`).

**Prototype HTML rules.** The HTML is rendered in a Shadow DOM inside the chat page (no iframe): the app's CSS and
variables (`--text`, `--accent`, …) apply, the block's own `<style>` stays inside it, and its height follows the
content. KaTeX fonts are already loaded by the page (an `@font-face` in the block is ignored).

- Actions: a click on a `[data-action]` element sends `data-value`, else `data-value-from="<name>"` (that math
  editor's value), else the element's value or text; a submitted `<form>` sends its fields as `name=value, …`
  (math editors included, in document order; `data-action` on the form names it, default `submit`). Both come back
  as the user message `[prototyp "<title>"] <action>: <value>`. While a turn runs, clicks are refused (a toast).
- Math text fields: `<math-editor name="svar" placeholder="…" rows="2"></math-editor>` becomes the app's
  MathEditor (Ctrl+M, `$`, ∑; the value is Markdown with `$…$`; Enter makes a new line, a button or form sends).
  Also works for editors a script adds later; the value is kept per name.
- `<script>`s run once per mount, in order, with two variables: `root` (the shadow root: use
  `root.getElementById` / `root.querySelector`, **not** `document`) and `proto`:
  `proto.send(action, value)`, `proto.value(name)` (a math editor's value, `""` before it's mounted),
  `proto.tex(latex, display = false)` (KaTeX HTML with the app's macros, `\htmlClass` allowed),
  `proto.on(target, type, fn)` (a listener removed when the block unmounts).
- Listen to keys on `root` (`proto.on(root, "keydown", …)`), **not** on `document`: a `document` listener would
  also fire while typing in the chat. Scripts run in the app's own window (no isolation); a thrown error shows
  "Prototypen kraschade: …" in the block.
- `/playground` → *Prototyp (HTML)* has a sample block.

The chat shows "väntar på puppet…" while a turn runs, and a warning toast when a request comes in and no
`puppet wait` is listening. Stop cancels the request. There is no timeout.

**Safety.** The sandbox only ever *reads* the real database (the dump in `sandbox:snapshot`). The Engine refuses to
start in sandbox mode if `SUPABASE_URL` isn't local or `VAULT_PATH` is the real vault (the `VAULT_PATH` of `.env`);
the vault clone has sync off and its push URL set to `DISABLED`.

## License

MIT © 2026 Leo Bergenholtz. See [LICENSE](LICENSE).
