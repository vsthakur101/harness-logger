# harness-logger

See exactly what your AI coding harness sends to the model: the system prompt, tool definitions, attached files, history, tool results and your message, request by request, in a live dashboard on `localhost`. It also shows what wastes tokens and can leave it out for you.

Supported harnesses: **GitHub Copilot Chat in VS Code** and **Claude Code**.

- [Quick start](#quick-start)
- [How it works](#how-it-works): architecture, a request's path, components, storage
- [Connecting each harness](#connecting-each-harness)
- [What you see](#what-you-see)
- [Advisor and trim rules](#advisor-and-trim-rules)
- [Commands](#commands)
- [Privacy](#privacy) · [Limits](#limits) · [Requirements](#requirements) · [Development](#development)

## Quick start

Needs Node.js 22.13 or later. Try it with one command:

```bash
npx harness-logger
```

Or install it to keep the `harness-logger` command around:

```bash
npm install -g harness-logger
harness-logger
```

It starts the logger, connects VS Code and opens the dashboard at <http://127.0.0.1:4545>. Then send a message in Copilot Chat. On macOS, quit VS Code completely and reopen it once, so the Chat panel's agent picks up the logger too; `start` tells you when that's needed. Press `Ctrl+C` to stop: your VS Code settings are put back.

For Claude Code, leave the logger running and start Claude Code through it in another terminal:

```bash
harness-logger claude
```

Arguments are passed through, for example `harness-logger claude --continue`.

## How it works

harness-logger is a small local HTTP server with two jobs. It is a **pass-through proxy** that your harness talks to instead of the model API, and it serves the **dashboard** that shows what went through. Nothing is installed into VS Code or Claude Code: each harness is pointed at `127.0.0.1` with a setting or an environment variable it already supports.

### Architecture

```
  Your machine                                                     Internet
 ┌─────────────────────────────────────────────────────────────┐
 │                                                             │
 │  ┌──────────────────┐  overrideCapiUrl                      │
 │  │ VS Code          │  setting                              │
 │  │ Copilot Chat     ├────────┐                              │
 │  └──────────────────┘        │                              │
 │                              ▼                              │
 │  ┌──────────────────┐   ┌──────────────────────────────┐    │   ┌─────────────────┐
 │  │ Claude Code      ├──▶│ harness-logger               │    │   │ Copilot API     │
 │  │ (terminal)       │   │ 127.0.0.1:4545               │    │ ┌▶│ githubcopilot   │
 │  └──────────────────┘   │                              │    │ │ └─────────────────┘
 │   ANTHROPIC_BASE_URL    │  /copilot/* ─┐               │    │ │
 │                         │  /claude/*  ─┴▶ Adapters     │    │ │ ┌─────────────────┐
 │                         │                  │           │    │ ├▶│ Anthropic API   │
 │                         │                  ▼           │    │ │ │ anthropic.com   │
 │                         │   Trim rules ─▶ Proxy ◀──────┼────┼─┘ └─────────────────┘
 │                         │   (optional)     │  forwards,│    │     answers stream
 │                         │                  │  streams  │    │     back through
 │                         │                  ▼  back     │    │     the proxy
 │                         │   Parsers ─▶ Secret scan     │    │
 │                         │                  │           │    │
 │                         │                  ▼           │    │
 │                         │   Store (SQLite) ─▶ Analysis │    │
 │                         │                  │  Advisor  │    │
 │                         │                  ▼           │    │
 │                         │   JSON API + live events     │    │
 │                         └──────────────┬───────────────┘    │
 │                                        │ dashboard          │
 │  ┌──────────────────┐                  │                    │
 │  │ Your browser     │◀─────────────────┘                    │
 │  └──────────────────┘                                       │
 │                                                             │
 │  ~/.harness-logger/  logs.sqlite · prefs.json · state.json  │
 └─────────────────────────────────────────────────────────────┘
```

Only the forwarded model request leaves your machine, and it goes to the destination it was already going to. The logger listens on `127.0.0.1` only.

### A request's path

```
 Harness              harness-logger                                Model API
    │                       │                                           │
    │ 1. POST /copilot/...  │                                           │
    │──────────────────────▶│ 2. pick the adapter by path prefix,       │
    │                       │    classify the call (your turn,          │
    │                       │    agent step or background call)         │
    │                       │                                           │
    │                       │ 3. trim rules on? read the body, apply    │
    │                       │    them, keep the original for Compare    │
    │                       │    (on any error, send the original)      │
    │                       │                                           │
    │                       │ 4. forward with the same headers and body │
    │                       │──────────────────────────────────────────▶│
    │                       │                                           │
    │                       │ 5. the answer streams back                │
    │ 6. each chunk is      │◀──────────────────────────────────────────│
    │    passed on as it    │    and is copied to the dashboard's       │
    │    arrives            │    live view                              │
    │◀──────────────────────│                                           │
    │                       │ 7. when the answer ends: parse request    │
    │                       │    and answer, count tokens, scan for     │
    │                       │    secrets, redact auth headers, save     │
    │                       │    to SQLite, notify open dashboards      │
```

The harness never waits for the logger's bookkeeping: chunks are passed on as they arrive, and parsing and saving happen after the answer is complete. If the logger can't parse something, the request still goes through and is logged raw.

### Components

| Part | Source | What it does |
| --- | --- | --- |
| CLI | `src/cli.ts`, `src/commands.ts` | Checks the Node version, runs commands, starts and stops the server, prints status. |
| Harness connectors | `src/vscode.ts`, `src/agenthost.ts` | Writes and restores the Copilot setting in each VS Code user `settings.json`, with a backup. On macOS, sets the Chat agent's environment with `launchctl`. |
| Adapters | `src/adapters/` | One per harness: where to forward, which headers matter, how to tell your turns from agent steps and background calls. |
| Proxy | `src/proxy.ts` | Forwards requests, streams answers back, applies trim rules, declines WebSocket upgrades so Copilot sends the full context over HTTP. |
| Parsers | `src/parsers/` | Read OpenAI Chat Completions, OpenAI Responses and Anthropic Messages, streamed or not. Split the context into system prompt, tools, attached files, earlier turns, tool results and your message. |
| Secret scanner | `src/secrets.ts`, `src/redact.ts` | Finds credentials in what was sent and masks them; strips auth headers before anything is stored. |
| Store | `src/store.ts` | SQLite through Node's built-in `node:sqlite`: one row per request, plus de-duplicated system prompts and tool definitions for the Tools and Prompts pages. Applies the clean-up settings. |
| Analysis | `src/usage.ts`, `src/catalog.ts`, `src/advisor.ts`, `src/search.ts` | Usage stats, tool and prompt history, the Advisor's findings, scoped search. |
| Trim rules | `src/trim.ts` | Removes unused tools, shortens old tool output, drops repeated files, in a way that keeps the prompt cache working. |
| Server | `src/server.ts`, `src/live.ts` | The JSON API, live events (Server-Sent Events) for the dashboard, and the dashboard files. |
| Dashboard | `ui/` | Plain JavaScript, no framework. Built with DOM calls only, so logged content is never interpreted as HTML. |

### Storage

Everything lives in `~/.harness-logger/` (or the folder in `HARNESS_LOGGER_HOME`):

| File | Holds |
| --- | --- |
| `logs.sqlite` | Every logged request: redacted headers, body, answer, parsed summary, token counts, secret findings. For trimmed requests, also the body the harness sent. |
| `prefs.json` | Clean-up settings and trim rules. |
| `state.json` | The running logger's port and process id, and what `start` changed, so `stop` and `restore` can undo it. |
| `settings.backup.json` | A copy of your VS Code `settings.json` from before the first change (`settings.insiders.backup.json` for Insiders). |

The replay token is never written here: it is held in memory only and is gone when the logger stops.

### Package layout

The npm package holds a minified, code-split build and nothing else. `dist/cli.js` is a tiny loader that checks your Node version and then loads the main chunk; `dist/ui/` holds the dashboard as one minified script and one stylesheet. There are no runtime dependencies to install.

## Connecting each harness

### Copilot

VS Code's built-in Copilot reads one setting from your **user** settings:

```json
"github.copilot.advanced.debug.overrideCapiUrl": "http://127.0.0.1:4545/copilot"
```

With it set, Copilot sends its model requests to the logger instead of straight to the Copilot API. The logger forwards each request unchanged to the real API (`api.<your plan>.githubcopilot.com`, detected from your session), streams the answer back to VS Code as it arrives, and logs both sides.

- **No certificates and no system proxy.** Plain HTTP on `127.0.0.1` only.
- **Live.** Copilot picks up the setting without a reload.
- **Restored on exit.** `start` sets the setting (and backs up your `settings.json` to `~/.harness-logger/`); `Ctrl+C` or `harness-logger stop` puts back exactly what was there.
- **Full context every turn.** For some models Copilot prefers a stateful WebSocket that only sends new messages each turn. The logger declines it, so Copilot falls back to HTTP and sends the whole context window on every request.

**The Chat panel needs one VS Code restart.** In recent VS Code versions the Chat panel's agent runs in a separate process that doesn't read that setting. On macOS, `start` also sets `VSCODE_AGENT_HOST_CAPI_URL_OVERRIDE` and `COPILOT_API_URL` with `launchctl setenv`, which that process reads when VS Code starts. So after the first `start`, quit VS Code completely (Cmd+Q) and open it again. `harness-logger status` shows whether the Chat agent is routed. `stop` removes the variables again; quit and reopen VS Code once more afterwards so Chat talks to GitHub directly.

### Claude Code

Claude Code reads `ANTHROPIC_BASE_URL`. `harness-logger claude` runs `claude` with it set to `http://127.0.0.1:4545/claude`; nothing else on your machine changes. The logger forwards requests to `https://api.anthropic.com` unchanged (your API key or subscription login included, redacted in the log). You can also set the variable yourself, for example in an IDE terminal. Use `--claude-upstream <url>` on `start` to forward somewhere else.

## What you see

**One request**

- **Conversations** in the sidebar, grouped by their first message; each one lists every request the harness made (agent loops make several per turn).
- **Context bar**: how the input tokens split across system prompt, tool definitions, attached context (`<attachments>`, `<context>`, `<editorContext>`…), earlier turns, tool results and your message. It uses the real token count from the API's `usage` and splits it in proportion to text size.
- **Context tab**: system prompt, every tool with its schema, every message with the harness's tagged blocks folded, the response (text, reasoning, tool calls), and request settings.
- **What changed**: what this request added or dropped compared with the previous one.
- **Raw request / Raw response / Headers**: exactly what went over the wire, with auth tokens redacted. Headers come with a summary (your turn or background, client, editor, repository), your Copilot quota, and an explanation of each header.
- **Live answers**: while the model is writing, the request shows as *streaming* and its answer, reasoning and tool calls appear as they arrive.

**One conversation**

- **Turn timeline**: every model call made in answer to one message from you, as a waterfall: time to first token, writing time, tools asked for, and the gaps where your machine ran those tools.
- **Context growth**: one stacked column per model call, showing how the context window fills up and where the harness trimmed or summarised it.

**Everything**

- **Usage page**: model calls, tokens sent and received per day, how much was served from cache, time to first token and tokens per second by model, and your Copilot premium-request quota over time.
- **Tools page**: every tool a harness offered the model, what its definition costs on each call, how often it was offered and actually called, and each version of its definition.
- **Prompts page**: each distinct system prompt and tool set, when it first and last appeared, and a diff against the previous version.
- **Compare**: any two requests side by side: where the tokens went, and line diffs of the system prompt, tools, messages, settings and the answer.
- **Secret scanner**: each request is checked for credentials (API keys, tokens, private keys, passwords in connection strings and `.env`-style files). Conversations that sent one get a warning listing what was found and where, masked. The values were still sent; the warning tells you what to rotate.
- **Filters and scoped search**: filter by model, tool used, failures, secrets, replays and date, and search just one part of the request (your messages, attached context, tool results, earlier turns, system prompt, tools or responses), with highlighted matches.

**Actions**

- **Copy as curl**: any request as a ready-to-run command. The token becomes `$COPILOT_TOKEN` or `$ANTHROPIC_API_KEY` for you to fill in.
- **Replay**: send a request again, optionally with a different model or an edited body, and compare the answers. It uses the token from the harness's most recent request, held **in memory only**; it always asks first and uses your quota.
- **Storage**: see how big the log is, delete a conversation, and set automatic clean-up (keep 7/30/90 days or 1 year, and/or a size limit) on the Usage page.
- Background calls (title generation, summaries, model lists) are hidden by default; tick **Background** to see them. You can also pause capture, and export one conversation or everything as JSON or Markdown.

Keys: `j`/`k` next/previous request, `J`/`K` next/previous conversation, `/` search.

## Advisor and trim rules

```
 Logged requests ──▶ Advisor (read-only) ──▶ findings, and how to fix
                                             each one in the tool itself
                                                     │
                                                     │ "Make a trim rule"
                                                     ▼
 New request ──▶ trim rule ── Off ──────────────────────▶ sent unchanged
                            ├─ Dry run ─▶ measure only ─▶ sent unchanged
                            └─ On ──────▶ leave out,    ─▶ sent trimmed
                                          keep original
                                          for Compare
```

The **Advisor** finds context that costs tokens without helping, and says how to change it in the tool itself:

- tools that are offered but never (or almost never) called, grouped by MCP server
- large tool output that keeps being sent in later messages
- files attached again although they're already in the conversation
- files attached often but probably never used
- big or growing instruction files (`CLAUDE.md`, `copilot-instructions.md`)
- conversations near the context limit
- prompt-cache misses, and why they happened (idle gap, tools or system prompt changed)

Each finding shows tokens per request and in total, the requests where it happens, and concrete fixes (for example the tools picker in Copilot Chat, or `claude --disallowedTools`). The request view shows the same notes for a single request. The Advisor only reads your log.

**Trim rules (optional)** let the logger leave out what the Advisor found, before the request reaches the model. Make one from a finding with one click:

- **Leave out tools**: tools you never use.
- **Shorten old tool output**: output from earlier turns, replaced by a one-line note.
- **Leave out repeated files**: a file attached again with the same content.

New rules start in **dry run**, which changes nothing and only shows what would have been left out. They are built to be safe:

- A tool the conversation already used, or that the request asks for, is never removed.
- Each conversation keeps the same removals, and old output is shortened in blocks of 4 turns, so the prompt cache keeps working.
- If anything goes wrong, the original request is sent. Replays are never trimmed.
- Requests that were changed get a "trimmed" badge. You can compare them with what the harness sent, which the log keeps.
- **Test on a request…** replays a real request with the rule applied, so you can compare the answers first. This uses your quota.
- The **Trim rules on** button in the top bar switches all rules off at once, and so does `harness-logger start --no-trim`.

## Commands

| Command | What it does |
| --- | --- |
| `harness-logger` or `harness-logger start` | Start the logger, connect VS Code, open the dashboard |
| `harness-logger stop` | Stop it and restore VS Code settings |
| `harness-logger status` | Is it running, how many requests, is VS Code connected |
| `harness-logger doctor` | Check the setup and say what to fix |
| `harness-logger restore` | Restore VS Code settings only |
| `harness-logger export [--conversation <id>] [--format json\|md] [--out file]` | Export logs |
| `harness-logger clear` | Delete all logs |
| `harness-logger claude [args]` | Run Claude Code with its requests going through the logger |

`start` options:

| Option | Default | What it does |
| --- | --- | --- |
| `--port <n>` | `4545` | Port for the proxy and the dashboard |
| `--no-open` | | Don't open the browser |
| `--no-vscode` | | Print the VS Code setting instead of changing it |
| `--upstream <url>` | detected | Force the real Copilot API base URL |
| `--claude-upstream <url>` | `https://api.anthropic.com` | Where Claude Code requests go |
| `--no-trim` | | Turn all trim rules off for this run |

### If Copilot Chat stops working

If the logger was killed without cleaning up (for example, the machine crashed), Copilot still points at it and its requests fail. Run:

```bash
harness-logger restore
```

or delete the `github.copilot.advanced.debug.overrideCapiUrl` line from your VS Code user settings. On macOS, `restore` also removes the launch environment variables; quit and reopen VS Code afterwards.

## Privacy

- Listens on `127.0.0.1` only; the dashboard refuses requests addressed to any other host name.
- `Authorization`, cookies and API-key headers are redacted before anything is written. For replays, the newest token of each harness is held in memory while the logger runs and is gone when it stops.
- Changes from the dashboard (replay, delete, settings, trim rules) are only accepted as JSON requests from the dashboard's own origin, so other web pages can't trigger them.
- Nothing is sent anywhere except the request's own destination. There is no telemetry.
- Logs contain your prompts and code. `harness-logger clear` deletes them.

## Limits

- Only Copilot traffic that goes through the Copilot API is captured. Inline code completions use a different endpoint and aren't included. Bring-your-own-key models (your own OpenAI or Anthropic key) talk to those providers directly.
- The setting is an undocumented Copilot debug option. A future VS Code release could rename or remove it; `doctor` will show that nothing is arriving.
- Remote windows (SSH, WSL, containers) run Copilot on the remote host, so they need the logger running there.

## Requirements

- Node.js 22.13 or later (it uses Node's built-in SQLite, so there's nothing to compile). Check with `node --version`.
- VS Code with GitHub Copilot, and/or Claude Code.
- macOS, Windows or Linux. VS Code is connected automatically on all three; on macOS the Chat panel's agent is set up too. On Windows and Linux, `start` prints the few environment variables to set before launching `code` for it.

## Development

```bash
npm install
npm test        # type-checks and builds, bundles, then runs the tests
npm run dev     # readable build in build/, started without opening a browser
npm run bundle  # the published build in dist/
```

There are two builds:

- `build/` is plain `tsc` output, readable, used by `npm run dev` and the tests.
- `dist/` is what gets published: `scripts/bundle.mjs` uses esbuild to bundle and minify the server into a small loader plus a code chunk, and the dashboard into one minified script and stylesheet. No source maps are shipped.

`npm pack` and `npm publish` always rebuild `dist/` first, and `npm publish` runs the tests. Try a package on another machine with `npx ./harness-logger-<version>.tgz`.

Adding a harness means adding an adapter in `src/adapters/` (upstream URL, metadata headers, request kinds). The parsers already handle OpenAI Chat Completions, OpenAI Responses and Anthropic Messages.

## License

MIT. The published build includes [jsonc-parser](https://github.com/microsoft/node-jsonc-parser) (MIT, Copyright Microsoft).
