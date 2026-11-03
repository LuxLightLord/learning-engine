# Learning Engine

Local web app that runs the learning-system agents (pi SDK) with agent definitions loaded from the
Obsidian vault (`learning-vault`). Design: `Plans/learning-system.md` and
`Plans/foundation-implementation.md` in the vault.

## Setup on a new machine (desktop/laptop)

Requirements: **Node 24**, **git**, **GitHub CLI** (`gh`), and **pi** installed and logged in
(`~/.pi/agent/auth.json` exists; run `pi` once and log in to Anthropic).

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

## What happens on start

- `git pull --rebase` in the vault. If it fails (conflict or offline), a warning banner is shown
  and the Engine continues with the local copy.
- The vault is watched. 60 s after the last change, everything is committed
  (`auto-sync from <hostname> <time>`) and pushed. A rejected push does a pull --rebase and
  retries once.

## Layout

```
server/   Node + TypeScript (Express + ws, pi SDK)
  src/config.ts          .env loading/validation
  src/vault/agents.ts    Agent/<Role>.md → agent definition + system prompt
  src/vault/skills.ts    frontmatter skills → Skills/<name>/SKILL.md
  src/vault/sync.ts      git pull/commit/push of the vault
  src/tools/registry.ts  custom tools by name (+ allowed built-in pi tools)
  src/tools/test.ts      save_test_record / list_test_records
  src/agentSession.ts    pi session from an agent definition
  src/ws.ts              WebSocket protocol (types in src/protocol.ts)
web/      React + Vite chat UI (Markdown + KaTeX, images, tool activity)
sympy/    Python/SymPy helper (placeholder)
supabase/migrations/     SQL
.sessions/               local pi chat sessions (gitignored, not synced)
```

## Agent definitions (in the vault)

`Agent/<Role>.md`: frontmatter `model` (id, or `provider/id`), `thinking`
(off|minimal|low|medium|high|xhigh|max), `tools` (custom tool names or built-in pi tools:
read, bash, edit, write, grep, find, ls, powershell; built-ins run in the vault folder),
`skills` (names of `Skills/<name>/`; they need the `read` or `bash` tool). The body holds the
role instructions. The system prompt is `Agent/_System.md` + role body + `USER.md` (in XML
tags), and it replaces pi's default prompt. A new chat re-reads the notes.
