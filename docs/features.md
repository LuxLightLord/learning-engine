# Feature reference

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
items' sources (`Archive/teaching-flow.md`): an explanation first (**Vad säger den** → a **worked example** → Intuition /
Metod / Vanliga fel / Koppling → a muted Källor line; ask questions in the chat), then **Testa mig**
(a button under the chat while the item has no card yet) starts MCQ cards (no confidence slider) and stepwise
**exercise cards**, one card per turn: each gets a **feedback box** that ends with **Fortsätt** for the next card
(chat in between is fine). The item ends with an item-done box with a drill recommendation.
The topic ends with a tenta check graded by the Grader (**Till tentan**, see below); back in the Teacher
(**Tillbaka till Teachern**) it marks the node done or reopens weak items. The Teacher prompt includes a one-shot example (`examples: [_TeacherExample]`).

- **Worked example** (`show_example`; `Archive/worked-examples-plan.md`): a step player in the chat, wider than the
  text column (up to 1200 px; the step list on the left from 1000 px block width, numbered chips when narrower).
  Subgoal steps, a board that fills up (earlier steps dimmed), colour pulses on what changes (`\hl{…}` blue,
  `\hlb{…}` orange), a **Varför?** box per step, **Föregående / Nästa steg / Spela upp / Visa allt** and ←/→ while
  the block has focus. "Skriver exempel…" shows while the call is written; when the example arrives the chat
  scrolls it into view and stops following. Formats: method (steps), theorem (apply it, then counterexamples per
  condition after a section), definition (example and non-example side by side). Every LaTeX string is checked
  with KaTeX first (an error goes back to the agent). Stored in `worked_examples` (migration
  `0016_worked_examples.sql`) per item with your answers; restored after a reload; `get_item` / `start_teaching`
  list an item's earlier examples so the next one differs.
  - **Pauses** lock Nästa steg (and the Varför? box) until answered or **Hoppa över**. *Förklara* (free text, at
    most 2 per example): judged by the Teacher in a hidden turn (no chat bubble; queued as "Väntar på att
    Teachern blir klar…" while a turn runs, Stop cancels it), feedback (Rätt / Delvis rätt / Inte riktigt) under the
    step via `give_example_feedback`; the Engine reminds the Teacher once if it's missing. *Quick choice* (3–4
    options): marked at once, every option explained. Choices and skips go to the Teacher as hidden
    `[Exempel …]` lines before your next prompt (kept in the transcript across restarts). Pauses of examples from
    an earlier session (above a divider) are closed ("Inte besvarad").
  - **Fråga om steget** (💬 under the current step, math as in the other boxes): answered under the step by a
    **side session** (in memory: the main session's entries, model, system prompt and tools, so the prompt cache
    hits; only `answer_step_question` runs there). The main conversation gets one trace line before your next
    prompt. One question at a time per example; works while a turn runs. The server log prints the side
    session's tokens (`step question side session: input …, cacheRead …`).
- **Exercise card**: the problem, a math answer field per part (see **Matte-inmatning**) with a live
  "Tolkat som:" preview from SymPy, **Existerar ej** for limits, **Vet inte** and **Svara** (needs an answer that
  parses). Keys: `Enter` = Svara. Afterwards: right/wrong, the
  answer, how it was checked (SymPy/AI) and **Visa lösning**.
- Answers are checked by the SymPy helper (`sympy/`): expressions, ODE solutions (substitution +
  number of independent constants, optional initial `conditions` like `y'(0)=0`), tuples/sets, limits
  (incl. ±∞, existerar ej) and intervals. Tests: `python sympy/test_checker.py`.
  Undecidable answers (and `text` answers) show "Rättas…" until the Teacher judges them (in `give_feedback`).
- **Feedback box** ("Återkoppling", `give_feedback`; `Archive/conversation-flow-plan.md`): the agent's comment on
  an answered card, never in its thinking. It may ask a **follow-up question** with its own answer field
  (**Svara** / **Hoppa över**; the chat is locked while it waits, Stop closes it as Avbruten; restored after a
  reload). While the feedback isn't done, the card shows the verdict but hides the key and the solution
  ("Facit visas efter återkopplingen."). An objection ("facit är fel") is answered in a new box: the agent may
  change any judgement (also SymPy's, or an MCQ's key), shown as "↻ Bedömningen ändrad: …", and the card and the
  stats follow. If the Driller or the Teacher ends a turn without feedback on a card, the Engine reminds it once
  (a hidden message). The Quizzer's feedback is optional and doesn't stop the calibration.
- **Item-done box** after each item: **Drilla <item>** and **Nästa item** (or **Till tentan**), the
  Teacher's recommendation highlighted. Drilla switches the same chat to the Driller at Lätt (the drill
  run gets `teaching_run_id`, migration `0011_teaching_drill.sql`); the drill bar then has **Tillbaka
  till Teachern**. Nästa item / Tillbaka start a **fresh Teacher session** seeded from the run (divider
  "Nytt sammanhang: …"); earlier messages stay visible but are no longer in its context.
- Runs (`teaching_runs`) store the plan, per-item progress, running notes and summaries
  (`teaching_notes`): close the tab any time and press Starta to resume, on either machine. Exercises
  and attempts are stored in `exercises` / `exercise_attempts`; done topics in `topic_progress`.

## Matte-inmatning

Math is typed WYSIWYG, like in Desmos (design: `Archive/live-math-typing.md` in the vault). Library: MathLive
(fields) and TipTap (the editor around them).

- **Answer fields** (exercise cards, Memorera SymPy cards): the whole field is a math field. `/` makes a
  fraction, `^` goes up, `sqrt` → √, `pi` → π, arrow keys move through the formula. The field sends
  LaTeX; the server converts it to SymPy syntax (`server/src/sympy/latex.ts`, tests:
  `npx tsx src/sympy/latex.test.ts` in `server/`) and the preview shows **Tolkat som:** (SymPy's
  reading) or the parse error. Enter = next field / Svara. Attempts store the LaTeX.
- **Chat box, Tankar (Thoughtbox) and text answers**: a text editor with **inline math boxes**. Open a
  box with `Ctrl+M`, by typing `$` (AltGr+4) or with **∑**; leave it with `→` at its end, `Esc`, `Enter`
  or `$`. A box not being edited shows as rendered math; click it (or move into it with ←/→) to edit.
  A literal dollar: type `$`, then Backspace on the empty box. Pasted text stays plain text (`$…$` in it
  is not converted). Sent and stored as Markdown with `$…$`. In the chat, Enter sends (Enter inside a
  math box only leaves it) and Shift+Enter makes a new line; in Tankar and text answers Enter makes a
  new line.
- **⌨** shows/hides the on-screen math keyboard (hidden by default).
- **Tankar (Thoughtbox)** on every open MCQ and exercise card: type your reasoning while you solve. It's
  sent to the agent with the answer (Svara / Vet inte) and stored with the attempt
  (`quiz_attempts.thoughts` / `exercise_attempts.thoughts`, migration `0006_thoughts.sql`). The Quizzer
  and the Teacher use it as evidence and comment on it in the feedback box when it shows something. Answered cards show
  it under **Dina tankar**.
- **Spelling:** the editors use the browser's own spellcheck (`lang="sv"`). In Chrome turn on Swedish
  under `chrome://settings/languages` → Spell check (Edge: `edge://settings/languages`; Firefox needs
  the Swedish dictionary add-on).

## Drill (Driller)

Drill the items you choose at a level you choose (design: `Archive/drill-mode.md` in the vault). Needs
migration `0010_drill.sql`.

- **Start a drill** (three ways): in a node's side panel, check one or more items, pick the level and press
  **Drilla**; or press **Drilla** in the graph header to open the drill panel (all the course's items by
  topic, start layer first, with "markera alla" per topic and level dots), pick items from any topics and
  press **Starta drill**; or pick **Driller** in the agent picker, which opens that panel (and expands
  the graph) without starting a chat. The server sends the first prompt ("Drilla … · nivå: Medium").
- **Levels:** **Lätt** (one or two steps, simple numbers), **Medium** (a standard textbook exercise),
  **Svår** (several steps or a non-routine twist, may combine prerequisites), **Tenta** (exam level,
  modelled on the item's past exam parts). A new drill from the graph always starts at Medium (Drilla
  from the Teacher at Lätt).
- **Cards:** mostly exercise cards, MCQ cards for conceptual checks. Every card is newly generated; real
  exam parts are never asked in a drill (only used as models). Every card gets a feedback box (see Teacher):
  specific praise when right, a follow-up question after a small mistake, the key idea after a clear miss. Drill cards show their
  level as a coloured chip next to the points (Lätt green, Medium blue, Svår orange, Tenta purple).
- **Drill bar** (above the composer in a Driller chat): the level selector and **Nästa uppgift** (when the
  agent is idle, and also while a follow-up question waits: it skips the question). The feedback's
  recommended level is preselected, with "Rekommenderat: <nivå>. <skäl>" under the bar; you can change it.
  A level change applies from the next card. The
  items stay fixed: start a new drill to change them.
- The Driller sets mastery and difficulties like the Teacher; attempts count for the pause reminder. A drill
  run (`drill_runs`) has no summary; a new drill always starts a new run. A saved drill chat can be
  reopened (Chattar / reload) and continued with Nästa uppgift. The picker never remembers Driller as the
  agent for **New chat**.

## Grader (tentakontroll, provtenta, fri rättning)

Grades handwritten work from photos like a strict examiner (design: `Archive/grader.md` in the vault;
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

Design: `Archive/memorera.md` in the vault; migration `0013_memorize.sql`. Open it with **Memorera** in the header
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
- Once reached, the reminder **stays on** until you press **Jag har tagit en paus**, even after the points
  get older than 1 h; the header then shows max(threshold, live count), e.g. 10/10. Changing the threshold
  re-evaluates it against the live count. This latch lives in browser memory only (lost on reload or on
  the other machine).
- Threshold and last pause are stored in Supabase (`app_settings` key `pause`, migration
  `0008_points_pause.sql`), shared by desktop and laptop. Live updates reach only browsers connected to
  the same Engine; the other machine catches up on refresh/reconnect or its next answered card.

## Sparade chattar

Chats are saved locally and survive a restart (design: `Archive/chat-persistence.md` in the vault).

- **Where:** `.sessions/chats/<id>.json` (title, agent, pi session files) + `<id>.events.jsonl` (the UI
  transcript: everything the chat showed, your messages and card answers). The model context is the
  pi session file in `.sessions/`. Local only: not committed, not synced to the other machine.
- **Auto-resume:** after a server restart or a page reload the browser reopens the chat that was open
  (`localStorage` `engine.chat`). The agent keeps its context; the chat looks as before. The agent note
  (prompt, model, tools) is re-read from the vault. **New chat**, an agent switch and a seeded start
  begin a fresh chat. A chat is saved from its first message on; empty chats are not saved.
- **Open cards survive:** an open card (MCQ, exercise, tenta card) survives a restart or reload and can be
  answered when the chat is reopened; the agent then continues its turn (design: `Archive/card-restore.md`).
- **Leaving a chat never stops it** (design: `Archive/chat-runtime-plan.md`): New chat, opening another chat, a
  graph start, the agent picker, a reload or closing the tab only move *that tab*. A working turn runs to its end
  in the background, and a chat waiting on a card stays open until you answer it. The tab you leave gets a toast
  "'<titel>' fortsätter i bakgrunden". **Only Stop (and deleting the chat) ends a turn.** Such a chat stays in
  memory until its turn ends, Stop, or an Engine restart (then card-restore takes over).
- **Half-written card answers are kept** in this browser (`localStorage` `engine.draft.<cardId>`, R5 of
  `Archive/chat-runtime-plan.md`): an open MCQ card's chosen option, confidence and thoughts, an exercise card's
  answer fields (with math) and thoughts, and a feedback box's follow-up answer come back when you leave the card
  (another chat, reload) and return. **Not photos.** The draft is removed once the card is answered, stopped or
  closed; drafts older than 14 days are pruned when a page loads. Drafts are per browser, not shared between devices.
- **Chat links:** `/?chat=<id>` (also `/memorera?chat=<id>`) opens that chat in the page. The `?chat=` is then
  removed from the address bar; a reload keeps the chat as usual.
- **Interrupted turns:** if the Engine (or the page) stopped mid-turn without such a card, open cards show
  as aborted and a notice says the last turn was interrupted. Nothing is sent until you write.
- **Chattar** (header): saved chats, newest first, filter by agent, search in titles, click to reopen.
  🗑 deletes a chat **permanently** (transcript + its pi session files). A busy chat is marked **arbetar**
  (the agent is writing / running a tool / waiting on the puppet) or **väntar på dig** (an open card), and has
  a **Stop** button (confirm "Stoppa '<titel>'? Öppna kort avbryts."): the same as Stop in the chat, its open
  cards show as Avbruten when you open it (`POST /api/chats/:id/stop`).
- **Background counter** (header, next to Chattar): "1 arbetar · 2 väntar" for busy chats other than the one
  this tab shows (each part only when non-zero; hidden at zero). Click it to open Chattar. "Väntar" also counts
  chats with saved open cards after an Engine restart; when such a chat is reopened and its cards can't be
  restored any more (the turn moved on, or the card's run is finished), the saved cards are removed.
- **The same chat in several tabs**, live: messages, card answers and the agent's output show up in every tab
  that has the chat open, and Stop / the model choice act on the chat for all of them. **Everyone may act; the
  first action counts.** A tab that comes second (e.g. answers a card that was already answered) gets a warning
  toast ("Kortet besvarades redan i en annan flik." / "Agenten svarar redan (i en annan flik).") and nothing is
  written to the chat. A new, empty chat is private to its tab until its first message.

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
