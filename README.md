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
| Teach | **Teacher** | One topic at a time along a lesson plan I approve, grounded in the course's own notes and notation: explanation first, then MCQs and stepwise exercise cards. Answers are checked symbolically with **SymPy** (expressions, ODE solutions, limits, sets, intervals); only undecidable answers fall back to AI judgement. |
| Drill | **Driller** | Freshly generated exercises at a chosen difficulty (easy → exam level) for the items I pick. |
| Grade | **Grader** | Grades **handwritten solutions from photos** (uploaded from the phone via a QR code) like a strict examiner, with points per part. Runs timed **mock exams** on past exams that were reserved and hidden from all teaching agents. |
| Memorize | **CardMaker** | Flashcards generated from the knowledge graph (definitions, theorems, step-by-step proof ladders, formulas), scheduled with FSRS (parameters fitted on my review log) or SM-2. |

Also: a course graph view (topics laid out by dependency, with mastery, exam weight and open difficulties per node),
Swedish speech-to-text for thinking aloud while solving ("Thoughtbox", sent to the agent with the answer), local
spell-checking, a break reminder, and state shared between my desktop and laptop.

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
   [`Plans/learning-system.md`](https://github.com/LuxLightLord/learning-vault-public/blob/main/Plans/learning-system.md)).
2. **Plan**: an implementation plan per step, reviewed and approved by me before any code is written
   ([`Plans/`](https://github.com/LuxLightLord/learning-vault-public/tree/main/Plans)).
3. **Execute**: an agent with fresh context implements the approved plan mechanically; ambiguities go back to me
   as questions rather than guesses ([`AGENTS.md`](https://github.com/LuxLightLord/learning-vault-public/blob/main/AGENTS.md)).
4. **Verify**: I use it for real studying, and feedback becomes the next plan.

Built from 2026-11-03 onward: ~18.5k lines of TypeScript/TSX, ~600 lines of Python, 15 SQL migrations.
It replaces an earlier single-course Streamlit app of mine for linear algebra.

## Tech stack

Node 24 · TypeScript · Express + ws · pi SDK · React 19 + Vite · React Flow + dagre · KaTeX · Supabase (Postgres) ·
Python + SymPy · mupdf · sharp · ts-fsrs · Deepgram (speech-to-text) · LanguageTool (local).

## Repository layout

```
server/      Node/TypeScript server: agent sessions, tools, job queue, Canvas client, PDF processing, scheduler
web/         React UI: course graph, chat with Markdown + math, MCQ/exercise/exam/flashcard cards
sympy/       Python answer checker (JSON lines over stdin/stdout) + tests
supabase/    SQL migrations
docs/        setup, feature reference and internals
```

## Running it

This is a personal tool, not a packaged product: it needs [pi](https://github.com/earendil-works/pi) logged in to
an Anthropic account, a Supabase project, Python with SymPy and a clone of the vault, and it currently assumes my
Windows paths. See [docs/setup.md](docs/setup.md). Feature reference: [docs/features.md](docs/features.md);
internals (layout, agent definitions): [docs/internals.md](docs/internals.md).

## Status

In daily use by one user (me) for one course so far. Planned: a **Planner** role for self-study outside a course.
Tests cover the SymPy checker and the flashcard scheduler; the rest is verified by use.

## License

MIT © 2026 Leo Bergenholtz. See [LICENSE](LICENSE).
