# Triage Copilot — Forge app for Codegeist 2026

A Rovo agent for Jira that triages new issues from Teamwork Graph context, plus
the same actions exposed as an MCP server.

## What it does

1. **Agent (rovo:agent "Triage Copilot")** — open it in Rovo chat on a Jira issue
   and ask it to triage. It reads the issue, finds past similar issues (JQL text
   search), related Confluence pages (remote links + CQL search), recent
   commenters and linked Bitbucket pull requests (Teamwork Graph curated
   queries), then posts a triage comment: likely root-cause area, suggested
   priority with reasons, suggested assignee (from past fixers), and links.
2. **Auto-triage trigger (jira:issueCreated)** — every new Bug or Task gets the
   same triage comment automatically, once (idempotent via a marker).
3. **MCP server (rovo:mcp "Triage Copilot Tools")** — the same three actions as
   tools at `https://mcp.atlassian.com/forge/<appId>`, for Rovo Studio agents
   and external MCP clients (admin must enable external exposure).

## Design decisions

- **No Forge LLM calls.** The triage scoring is deterministic (`src/triage.js`,
  unit-tested): every suggestion carries its reasons, and a triage costs $0.
  Rovo's own model writes the prose from the action JSON. This keeps the
  entry free to run and to demo.
- **Teamwork Graph via curated queries only** (`src/twg.js`): raw Cypher is
  refused for apps; every operation is named `triage_<operation>`; results are
  paged 25 rows at a time with retries, and partial reads are reported as
  "may be incomplete" instead of "nothing there".
- **Actions run as the user** (`api.asUser()`), so the graph only ever returns
  what that person can already see. The trigger runs as the app and uses Jira
  REST only — there is no supported `asApp()` Teamwork Graph path.

## Commands

```bash
npm install
npm test            # unit tests for the triage logic (no login needed)
forge lint          # manifest + handler check (needs forge login first)
forge deploy -e development
forge install -e development --site <site>.atlassian.net --product jira
forge logs -e development
```

Full setup (account, dev site with Rovo, install-link flow for judges):
see `../SETUP_STEPS.md`.
