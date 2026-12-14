# harness-logger

See exactly what your AI coding harness sends to the model: the system prompt, tool definitions, attached files, history, tool results and your message, request by request, in a live dashboard on `localhost`.

Supported harnesses: **GitHub Copilot Chat in VS Code** and **Claude Code**.

Try it with one command (needs Node.js 22.13 or later):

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

- **Conversations** in the sidebar, grouped by their first message; each one lists every request Copilot made (agent loops make several per turn).
- **Context bar**: how the input tokens split across system prompt, tool definitions, attached context (`<attachments>`, `<context>`, `<editorContext>`…), earlier turns, tool results and your message. It uses the real token count from the API's `usage` and splits it in proportion to text size.
- **Context tab**: system prompt, every tool with its schema, every message with Copilot's tagged blocks folded, the response (text, reasoning, tool calls), and request settings.
- **What changed**: what this request added or dropped compared with the previous one.
- **Raw request / Raw response / Headers**: exactly what went over the wire. Auth tokens are redacted.
- **Live answers**: while the model is writing, the request shows as *streaming* and its answer, reasoning and tool calls appear as they arrive.
- **Turn timeline**: every model call made in answer to one message from you, as a waterfall. You can see how long each call waited for its first token, how long it wrote, which tools it asked for, and the gaps where your machine ran those tools.
- **Context growth**: one stacked column per model call, showing how the context window fills up across a conversation and where the harness trimmed or summarised it.
- **Usage page**: model calls, tokens sent and received per day, how much was served from cache, time to first token and tokens per second by model, and your Copilot premium-request quota over time. Filter by time range and harness.
- **Secret scanner**: each request is checked for credentials (API keys, tokens, private keys, passwords in connection strings and `.env`-style files). Conversations that sent one get a warning, and the request lists what was found and where, masked. The values were still sent; the warning tells you what to rotate.
- **Headers**: a summary of the request (your turn or background, client, editor, repository), your Copilot quota, and every header grouped and explained.
- **Compare**: pick any two requests, from one conversation or two, and see them side by side: where the tokens went, and line diffs of the system prompt, tool definitions, messages, settings and the answer.
- **Tools page**: every tool a harness offered the model, what its definition costs in tokens on each call, how often it was offered and actually called, and each version of its definition. Tools that cost tokens but are never called are flagged.
- **Prompts page**: each distinct system prompt and tool set a harness sent in your turns, when it first and last appeared, and a diff against the previous version.
- **Filters and scoped search**: filter calls by model, tool used, failures, secrets, replays and date, and search just one part of the request (your messages, attached context, tool results, earlier turns, system prompt, tool definitions or responses). Matches are highlighted, with Next and Previous.
- **Copy as curl**: any request as a ready-to-run command. The token becomes `$COPILOT_TOKEN` or `$ANTHROPIC_API_KEY` for you to fill in.
- **Replay**: send a request again, optionally with a different model or an edited body, and compare the new answer with the original. It uses the token from the harness's most recent request, which the logger keeps **in memory only** (never on disk) for this; it always asks first and uses your quota.
- **Storage**: see how big the log is, delete a single conversation, and set automatic clean-up (keep 7/30/90 days or 1 year, and/or a size limit), on the Usage page.
- **Advisor**: finds context that costs tokens without helping, and says how to change it in the tool itself. It checks for:
  - tools that are offered but never (or almost never) called, grouped by MCP server
  - large tool output that keeps being sent in later messages
  - files attached again although they're already in the conversation
  - files attached often but probably never used
  - big or growing instruction files (`CLAUDE.md`, `copilot-instructions.md`)
  - conversations near the context limit
  - prompt-cache misses, and why they happened (idle gap, tools or system prompt changed)

  Each finding shows tokens per request and in total, the requests where it happens, and concrete fixes (for example the tools picker in Copilot Chat, or `claude --disallowedTools`). The request view shows the same notes for a single request. The Advisor only reads your log: it never changes what is sent.
- Background calls (title generation, summaries, model lists) are hidden by default; tick **Background calls** to see them.
- Search across everything, filter by harness, pause capture, export a conversation as JSON or Markdown.

Keys: `j`/`k` next/previous request, `J`/`K` next/previous conversation, `/` search.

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

`start` options: `--port <n>` (default 4545), `--no-open`, `--no-vscode` (print the setting instead of changing it), `--upstream <url>` (force the real Copilot API base URL), `--claude-upstream <url>` (where Claude Code requests go; default `https://api.anthropic.com`).

## If Copilot Chat stops working

If the logger was killed without cleaning up (for example, the machine crashed), Copilot still points at it and its requests fail. Run:

```bash
harness-logger restore
```

or delete the `github.copilot.advanced.debug.overrideCapiUrl` line from your VS Code user settings. On macOS, `restore` also removes the launch environment variables; quit and reopen VS Code afterwards.

## Privacy

- Listens on `127.0.0.1` only; the dashboard refuses requests addressed to any other host name.
- `Authorization`, cookies and API-key headers are redacted before anything is written. For replays, the newest token of each harness is held in memory while the logger runs and is gone when it stops.
- Changes from the dashboard (replay, delete, settings) are only accepted as JSON requests from the dashboard's own origin, so other web pages can't trigger them.
- Clean-up settings live in `~/.harness-logger/prefs.json`.
- Logs live in `~/.harness-logger/logs.sqlite` (override with `HARNESS_LOGGER_HOME`). Nothing is sent anywhere except the request's own destination.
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
npm test        # builds, then runs end-to-end tests against a mock API
npm run dev     # build and start without opening a browser
```

To check the package before publishing, `npm pack` builds a tarball you can try on another machine with `npx ./harness-logger-<version>.tgz`. `npm publish` runs the build and tests first.

Adding a harness means adding an adapter in `src/adapters/` (upstream URL, metadata headers, request kinds). The parsers already handle OpenAI Chat Completions, OpenAI Responses and Anthropic Messages.

## License

MIT
