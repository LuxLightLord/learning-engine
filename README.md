# Learning Engine

Local web app that runs the learning-system agents (pi SDK) with agent definitions loaded from the
Obsidian vault (`learning-vault`). Design: `Plans/learning-system.md` and
`Plans/foundation-implementation.md` in the vault.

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
3–5 options, **Vet inte** and a confidence slider (0–100 %, no default). Keys: `1`–`5` pick, `←`/`→`
slider ±10, `Enter` = Svara. Item and level are shown after answering, with **Varför?** for the
explanation. There is no "Fel i frågan" button (removed in step 4): object in the chat after answering.

- Every answered card is stored in `quiz_attempts`. The Quizzer sets levels per item
  (`item_mastery`: känner till / förstår / kan tillämpa, basis tested or inferred; knowing an item
  marks its untested prerequisites as inferred).
- Item notes get `mastery` + `assessed` frontmatter and a generated block under `## Svårigheter`
  (from `item_difficulties`; change it by asking an agent). Text outside the block is kept.
- A run left unfinished (chat closed, Stop) is resumed by the next calibration of the same topic.
  "Nu räcker det" finishes it with a summary (shown in the chat, stored in `calibration_runs`).

## Course graph

The left half of the app shows the **course graph** of the selected subject (the chat is on the right;
drag the divider to resize, « to collapse). Nodes are the subject's topics, laid out left → right by
dependencies; the **start layer** (topics with only prerequisite-role items: the course's outside
prerequisites) is the first, greyed column. Topic edges are derived from item prerequisites.

- A node shows its status colour (grey not started, blue calibrated, amber teaching in progress, green
  done), a three-segment mastery bar (känner till / förstår / kan tillämpa: share of items reached,
  tested + inferred), week(s), exam points (distinct tagged exam parts, all exams) and ⚠ open
  difficulties. **Available** nodes (all prerequisite nodes done) have a blue glow. Nothing is locked.
- A cycle between topics is drawn with its weakest edge **dashed** ("cykel"); that edge is ignored for
  availability. Fix the cause with "Granska grafen".
- The graph refreshes live (`graph_changed` after mastery, difficulty, progress or graph writes).
- Click a node → side panel: items with three level dots (filled = tested, ring = inferred, red = not
  reached), open difficulties, the latest calibration and teaching summaries, and
  **Starta** (resumes an active teaching run; otherwise calibrates if there is no finished
  calibration, else teaches), **Kalibrera om** (Quizzer), **Undervisa** (Teacher, even without a
  calibration), **Markera ej klar** (done nodes) and **Öppna i Obsidian**. Starting replaces the chat
  (with a confirmation if a turn is running); the server sends the first prompt itself
  ("Kalibrera/Undervisa <topic> (<subject>)", shown as a small system line).
- The calibration summary box has **Fortsätt med Teachern**.

## Teacher

Started from the graph (or pick **Teacher** and write "Undervisa Taylorutveckling (TMA976)"). One topic
per teaching run: it proposes a lesson plan for you to approve, then teaches item by item from the
items' sources (`Plans/teaching-flow.md`): an explanation first (it waits for your questions), then MCQ cards
(no confidence slider) and stepwise **exercise cards**, and an item-done box with a drill recommendation.
The topic ends with a tenta check graded by the Grader (**Till tentan**, see below); back in the Teacher
(**Tillbaka till Teachern**) it marks the node done or reopens weak items. The Teacher prompt includes a one-shot example (`examples: [_TeacherExample]`).

- **Exercise card**: the problem, a calculator-style answer field (`x^2/2 + sqrt(x)`, `e^(2x)`,
  `ln x`, `pi`, `oo`, `C1`, …; write `sin(x)cos(x)` with parentheses) with a live rendered
  preview from SymPy, **Existerar ej** for limits, **Vet inte** and **Svara** (needs an answer that
  parses). Keys: `Enter` = Svara. Afterwards: right/wrong, the
  answer, how it was checked (SymPy/AI) and **Visa lösning**.
- Answers are checked by the SymPy helper (`sympy/`): expressions, ODE solutions (substitution +
  number of independent constants, optional initial `conditions` like `y'(0)=0`), tuples/sets, limits
  (incl. ±∞, existerar ej) and intervals. Tests: `python sympy/test_checker.py`.
  Undecidable answers (and `text` answers) show "Rättas…" until the Teacher judges them.
- **Item-done box** after each item: **Drilla <item>** and **Nästa item** (or **Till tentan**), the
  Teacher's recommendation highlighted. Drilla switches the same chat to the Driller at Lätt (the drill
  run gets `teaching_run_id`, migration `0011_teaching_drill.sql`); the drill bar then has **Tillbaka
  till Teachern**. Nästa item / Tillbaka start a **fresh Teacher session** seeded from the run (divider
  "Nytt sammanhang: …"); earlier messages stay visible but are no longer in its context.
- Runs (`teaching_runs`) store the plan, per-item progress, running notes and summaries
  (`teaching_notes`): close the tab any time and press Starta to resume, on either machine. Exercises
  and attempts are stored in `exercises` / `exercise_attempts`; done topics in `topic_progress`.

## Röst (diktering och Tankar)

Speech-to-text in the web app (Swedish). No spoken replies.

- **Setup:** `DEEPGRAM_API_KEY` in `Engine/.env` (console.deepgram.com; also on the laptop, in its own
  `.env`) and migration `0006_thoughts.sql`. Without the key everything else works and the mic shows
  an error toast. Allow mic access in the browser the first time.
- **🎤 in the composer** (next to 📎): dictate into the chat box. Finished phrases are inserted at the
  cursor while you speak; the current phrase is shown in grey. Click again to stop.
- **Tankar (Thoughtbox)** on every open MCQ and exercise card: speak or type your reasoning while you
  solve. It's sent to the agent with the answer (Svara / Vet inte; a running recording is finished
  first) and stored with the attempt (`quiz_attempts.thoughts` / `exercise_attempts.thoughts`). The
  Quizzer and the Teacher use it as evidence and comment briefly when it shows something. Answered
  cards show it under **Dina tankar**.
- **Keys:** `Alt+M` starts recording into the open card's Thoughtbox, or the chat box if no card is
  open, and stops a running recording. `Alt+N` cancels and removes the text of that recording (if you
  typed in the field meanwhile, nothing is removed).
- Audio goes from the browser via the Engine server (`/ws/stt`, the key stays on the server) to
  Deepgram (Nova-3, `language=sv`). Cost: about $0.46 per hour of recording, silence included, so
  stop the mic when you're done. `STT_DEBUG=1` logs the stream on the server console.

## Svensk stavningskontroll

Spelling and grammar help in the **Thoughtbox** and the **chat box**. Nothing is changed automatically:
you see underlines and pick a fix yourself.

- **LanguageTool (desktop):** a local LanguageTool server checks the text ~1 s after you stop typing or
  dictating. Spelling errors get a red wavy underline, grammar errors a blue one (whitespace, typography
  and style are skipped). Click an underlined word to open a popup with the message, up to 3
  suggestions, **Ignorera** (this spot only, until the text there changes) and, for spelling,
  **Lägg till i ordlista**. Escape or a click outside closes it.
- **Install:** download `https://languagetool.org/download/LanguageTool-stable.zip` (~250 MB, needs
  Java 17+) and unzip it so that `E:\Learning\LanguageTool\languagetool-server.jar` exists. Then set
  `LANGUAGETOOL_DIR=E:\Learning\LanguageTool` in `Engine/.env` (optional `LANGUAGETOOL_PORT`, default
  8081).
- **Auto-start:** when the Engine server starts and LanguageTool isn't reachable, it launches it in the
  background (log: `<LANGUAGETOOL_DIR>/server.log`). LanguageTool **keeps running until reboot**: it
  survives Engine restarts and Ctrl+C. It uses ~0.5–1 GB of RAM. To stop it, kill the `java` process.
- **Fallback (e.g. the laptop without LanguageTool):** the fields use the browser's own spellcheck
  (`lang="sv"`). In Chrome turn on Swedish under `chrome://settings/languages` → Spell check (Edge:
  `edge://settings/languages`; Firefox needs the Swedish dictionary add-on). While LanguageTool is
  reachable the browser spellcheck is off in those fields, so you don't get two sets of underlines.
- **Word list:** `Engine/languagetool-words.txt` (one word per line, tracked in git so the laptop gets
  it). Words in it are never flagged, regardless of capitalisation.
- **Privacy:** everything runs locally. Nothing leaves the machine; it's free and has no rate limits.
  Swedish grammar coverage in LanguageTool is modest; spelling is the strong part.

## Drill (Driller)

Drill the items you choose at a level you choose (design: `Plans/drill-mode.md` in the vault). Needs
migration `0010_drill.sql`.

- **Start a drill** (three ways): in a node's side panel, check one or more items, pick the level and press
  **Drilla**; or press **Drilla** in the graph header to open the drill panel (all the course's items by
  topic, start layer first, with "markera alla" per topic and level dots), pick items from any topics and
  press **Starta drill**; or pick **Driller** in the agent picker, which opens that panel (and expands
  the graph) without starting a chat. The server sends the first prompt ("Drilla … · nivå: Medium").
- **Levels:** **Lätt** (one or two steps, simple numbers), **Medium** (a standard textbook exercise),
  **Svår** (several steps or a non-routine twist, may combine prerequisites), **Tenta** (exam level,
  modelled on the item's past exam parts). The selector remembers the last level (`engine.drillDifficulty`,
  Medium the first time).
- **Cards:** mostly exercise cards, MCQ cards for conceptual checks. Every card is newly generated; real
  exam parts are never asked in a drill (only used as models). After a small mistake the Driller asks one
  short follow-up question; after a clear miss it explains the key idea briefly.
- **Drill bar** (above the composer in a Driller chat): the level selector and **Nästa uppgift** (whenever
  the agent is idle; it skips an open follow-up question). A level change applies from the next card. The
  items stay fixed: start a new drill to change them.
- The Driller sets mastery and difficulties like the Teacher; attempts count for the pause reminder. A drill
  run (`drill_runs`) has no summary; a new drill always starts a new run. A saved drill chat can be
  reopened (Chattar / reload) and continued with Nästa uppgift. The picker never remembers Driller as the
  agent for **New chat**.

## Grader (tentakontroll, provtenta, fri rättning)

Grades handwritten work from photos like a strict examiner (design: `Plans/grader.md` in the vault;
migration `0012_grader.sql`). Opus, thinking high.

- **Tentakontroll:** after the topic's last item, **Till tentan** (item-done box, or the box shown when a
  finished run is resumed) switches the same chat to the Grader. It picks 1–2 unseen, non-reserved exam
  problems (or generates one, marked as generated) and shows a **tenta card**: solve on paper, add photos
  per problem (Välj bilder, drag-drop, paste after clicking the area, or 📱 QR) or tick **Vet inte**, then
  **Lämna in**. Each problem gets a **result card** (points per part, comments, feedback, unclear readings,
  Visa transkription / Visa lösning). The summary box has **Tillbaka till Teachern**: `start_teaching`
  shows the graded check and the Teacher decides done or reopen.
- **Provtenta:** **Provtenta** in the graph header opens the panel: the course's reserved exams (problems
  with points, tagged items, "ingår ej?" when no item of the course is tagged, earlier mock results),
  **Hela tentan** or a subset, and the time (exam length from the course's exam format, scaled to the
  chosen points). **Starta** opens a Grader chat with the **mock card**: Start/Paus (the problems are only
  shown while the timer runs; red counter in overtime), **Avsluta skrivningen** → photos per problem (one
  QR, the phone page picks the problem) → **Lämna in** → graded problem by problem, then a total and a
  grade estimate. The timer and phase are stored in Supabase: **Fortsätt** in the panel resumes on either
  machine (photos not yet handed in stay in the browser, so upload them again after a switch).
- **Free chat:** pick **Grader**, attach photos (📎, paste, drop, 📱) and say what it is (a problem, a proof
  of sats X, the course). It tags the items and grades; proofs are graded against the course's proof.
- **Objections:** say in the chat that something was misread or misgraded: a regrade overwrites the stored
  grading and the old card collapses to "omrättad nedan".
- Stored: the transcription and the grading (`graded_problems`), never the photos (they stay only in the
  local saved chat). The Grader sets mastery and difficulties. Tenta checks and free gradings count for the
  pause reminder (max points); mocks don't.
- **📱 Phone upload (QR):** a separate small listener on the LAN (`PHONE_PORT`, default 5175, all
  interfaces) serves **only** the upload page `/p/<token>`; the main app stays on 127.0.0.1. Tokens are
  random, single-target and expire on submit/send, on a chat change or after 30 min (then 404). Photos are
  downscaled (≤ 1568 px, JPEG) and pushed to the browser; nothing is written to disk. The phone must be on
  the same wifi. **Windows firewall:** on the first start Windows asks whether Node may accept
  connections: allow it on **private networks** (if you missed it: Windows Security → Firewall → Allow an
  app, or add an inbound rule for TCP 5175 on private networks). No LAN address → the QR shows "Inget
  lokalt nätverk".

## Memorera (flashcards, FSRS)

Design: `Plans/memorera.md` in the vault; migration `0013_memorize.sql`. Open it with **Memorera** in the header
(a new tab, `/memorera`): the card pane on the left and **its own chat** (CardMaker by default; its open chat is
kept separately from the main tab's, `engine.chat.memorera`).

- **Cards** are generated from the knowledge graph by the **CardMaker**: write "Skapa kort för TMA976" in the
  Memorera chat (or pick CardMaker in the main app). It queues a card batch (one job per topic, `Agent/CardMakerTopic.md`)
  in the jobs panel: press **Start**. Scoped requests ("bara bevisen som krävs", "kort för alla standardutvecklingar")
  are done directly for up to ~3 items, else as jobs that only cover those items/kinds. Card kinds: definitions,
  theorem statements, the ladder for required proofs (formulering → bevisets steg → helt bevis på papper) and
  formulas/methods. Formula cards with a SymPy `check` are validated against their own expected answer.
- **Filter** (instead of decks): courses × topics × kinds (Definitioner / Satser / Bevis / Formler & metoder) and
  **Bara undervisade** (the item is done in a teaching run of the course, or its topic is marked done). Stored in
  Supabase (`app_settings` `memorize`), so it is the same on both machines, as is **Nya kort per dag** (default 10).
- **The card**: self-graded → **Visa svar** (Space), **Referens**, then Igen/Svårt/Bra/Lätt (keys 1–4) with the
  wait per button; SymPy → answer field(s) with preview, **Kontrollera** (Enter) / **Vet inte**, then Rätt
  (Svårt/Bra/Lätt) or Fel (Igen + **Jag hade rätt**); write cards → on paper, **Visa svar**, photos (file / paste
  / drop / 📱) and **Lämna in för rättning** (before or after Visa svar): a fresh Grader chat in this tab grades it
  with the card's earlier gradings in view and proposes a rating. The buttons are locked until the verdict and the
  proposal is highlighted; you press the rating. Under the card: **Pausa kortet till imorgon** (schedule unchanged)
  and **Fel i kortet** (a CardMaker chat about the card).
- **Scheduler** (`server/src/memorize/scheduler.ts`): ts-fsrs, **FSRS-7**, retention 0.90, fuzz on, learning step
  1 min (a card another card builds on: 1 min → 1 h, "recall twice"), relearning 1 min, reviews due at local
  midnight. A ladder card is introduced once the card before it is learned (state Review). The queue is Lin_Alg's:
  reviews and new cards alternate, a due learning card every third slot, then missed cards within 20 min.
  The current card is kept in `sessionStorage`, so a reload keeps it.
- **Fitting** (`server/src/memorize/optimize.ts`, `@open-spaced-repetition/binding`): on Engine start and every 24 h,
  from 1000 reviews, then every +1000 or monthly (≥ 100 new). The fitted parameters are kept only if their log loss
  on the review log is lower than the current ones' (`app_settings` `fsrs`); a failure is shown on the page and
  reviews go on with the old parameters.
- **Översikt**: forecast (7/14/30 days, stacked by card kind, exams marked), the new-card plan per course vs the
  next exam, and the card list with status.
- **Learning state**: reviews only move the schedule; only Grader hand-ins set mastery and difficulties. Reviews
  count for 💧 with the card's points, once per card within the hour; the hand-in grading doesn't count on top.
- Tests without the model: `npx tsx src/memorize/test.ts` (from `server/`).

## Pauspåminnelse

A break reminder (from Lin_Alg): after enough points in the last hour, take a short pause and drink water.

- **Points per card:** every MCQ and exercise card shows what it would be worth on the course exam
  (e.g. "2 p"), set by the Quizzer/Teacher (`ask_mcq` `points`; `ask_exercise` uses the stored points of
  a real exam part, else its `points`). Every **answered** card counts in full, right or wrong;
  "Vet inte" = 0, old cards without points = 0.
- **Header "💧 7/10 p":** points answered in the rolling last hour since your last pause / the threshold.
  Click it to set the threshold ("Pauspåminnelse efter (p inom 1 h)", default 10) or press **Jag har
  tagit en paus** (resets the count).
- When the threshold is reached a **modal** opens: **Jag har tagit en paus** or **Senare** (only closes
  it; the header turns orange with an inline pause button, and the modal opens again only at the next
  crossing after a pause). It doesn't stop the agent.
- Threshold and last pause are stored in Supabase (`app_settings` key `pause`, migration
  `0008_points_pause.sql`), shared by desktop and laptop. Live updates reach only browsers connected to
  the same Engine; the other machine catches up on refresh/reconnect or its next answered card.

## Sparade chattar

Chats are saved locally and survive a restart (design: `Plans/chat-persistence.md` in the vault).

- **Where:** `.sessions/chats/<id>.json` (title, agent, pi session files) + `<id>.events.jsonl` (the UI
  transcript: everything the chat showed, your messages and card answers). The model context is the
  pi session file in `.sessions/`. Local only: not committed, not synced to the other machine.
- **Auto-resume:** after a server restart or a page reload the browser reopens the chat that was open
  (`localStorage` `engine.chat`). The agent keeps its context; the chat looks as before. The agent note
  (prompt, model, tools) is re-read from the vault. **New chat**, an agent switch and a seeded start
  begin a fresh chat. A chat is saved from its first message on; empty chats are not saved.
- **Interrupted turns:** if the Engine (or the page) stopped mid-turn, open cards show as aborted and a
  notice says the last turn was interrupted. Nothing is sent until you write.
- **Chattar** (header): saved chats, newest first, filter by agent, search in titles, click to reopen.
  🗑 deletes a chat **permanently** (transcript + its pi session files).
- The same chat open in two tabs: the newer tab takes over, the older one starts a new chat.

## Graph review and reserved exams

Write "Granska grafen" in an Extractor chat: it queues a standalone graph pass (an import with only a
graph job; press Start in the jobs panel). The graph pass (also at the end of every import) merges
duplicates, fills prerequisites, reviews the structure with `analyze_graph` (topic cycles, misplaced
items, too wide topics, unlinked items; fixed by moving/splitting, never by dropping true
prerequisites) and **reserves exams** for final validation: about a third of the subject's exams, at
most 3 (2 exams → none, 3–5 → 1, 6–8 → 2, 9+ → 3). Reserved exams are hidden from the Quizzer and the
Teacher (they still count in "Mest examinerat" and the node points). Change the choice in the
Extractor chat ("reservera/släpp tentan …"); your choice is never overridden by the graph pass, and an
exam whose parts were used as exercises can't be reserved.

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
  src/teaching/          teaching runs/notes/progress, exercise cards (ask_exercise, judge_exercise),
                         drill runs (drill.ts: start_drill)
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
  src/ws.ts              WebSocket protocol (types in src/protocol.ts)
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
