// End-to-end tests against a mock Copilot API. Run with: npm test
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "harness-logger-test-"));
process.env.HARNESS_LOGGER_HOME = tmp;
const settingsFile = path.join(tmp, "settings.json");
process.env.HARNESS_LOGGER_VSCODE_SETTINGS = settingsFile;

const { Store } = await import("../dist/store.js");
const { createServer } = await import("../dist/server.js");
const { createCopilotAdapter } = await import("../dist/adapters/copilot.js");
const { createClaudeAdapter } = await import("../dist/adapters/claude.js");
const { scanExchange } = await import("../dist/secrets.js");
const { connectVSCode, disconnectVSCode, COPILOT_CAPI_KEY } = await import("../dist/vscode.js");

const sse = (events) => events.map((e) => (e.event ? `event: ${e.event}\n` : "") + `data: ${typeof e === "string" ? e : JSON.stringify(e.data ?? e)}\n\n`).join("");

let upstream, upstreamUrl, app, base, store;
const seenAuth = [];

before(async () => {
  upstream = http.createServer((req, res) => {
    seenAuth.push(req.headers.authorization);
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.url === "/models") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ data: [{ id: "gpt-test" }] }));
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (req.url === "/chat/completions") {
        res.write(sse([{ choices: [{ index: 0, delta: { content: "Hello " } }] }]));
        setTimeout(() => {
          res.write(sse([{ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "read_file", arguments: '{"path":' } }] } }] }]));
          res.write(sse([{ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"a.ts"}' } }] }, finish_reason: "tool_calls" }] }]));
          res.write(sse([{ choices: [], usage: { prompt_tokens: 1000, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 800 } } }]));
          res.end("data: [DONE]\n\n");
        }, 30);
      } else if (req.url === "/responses") {
        res.end(
          sse([
            { event: "response.output_text.delta", data: { type: "response.output_text.delta", delta: "Hi" } },
            {
              event: "response.completed",
              data: {
                type: "response.completed",
                response: { status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "Hi there" }] }], usage: { input_tokens: 500, output_tokens: 5 } },
              },
            },
          ])
        );
      } else if (req.url === "/v1/messages") {
        res.end(
          sse([
            { data: { type: "message_start", message: { usage: { input_tokens: 10, cache_read_input_tokens: 290 } } } },
            { data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
            { data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Claude says hi" } } },
            { data: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } } },
          ])
        );
      } else {
        res.end();
      }
    });
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;

  store = new Store(path.join(tmp, "test.sqlite"));
  const port = 45000 + Math.floor(Math.random() * 1000);
  app = createServer({ port, host: "127.0.0.1", adapters: [createCopilotAdapter({ upstream: upstreamUrl }), createClaudeAdapter({ upstream: upstreamUrl })], store });
  await app.listen();
  base = `http://127.0.0.1:${port}`;
});

after(async () => {
  await app.close();
  store.close();
  upstream.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const copilotHeaders = (extra = {}) => ({
  "content-type": "application/json",
  authorization: "Bearer tid=abc;proxy-ep=proxy.individual.githubcopilot.com;sku=x",
  "openai-intent": "conversation-agent",
  "x-initiator": "user",
  "x-interaction-id": "int-1",
  ...extra,
});

const chatBody = (turns) => ({
  model: "gpt-test",
  stream: true,
  temperature: 0,
  tools: [{ type: "function", function: { name: "read_file", description: "Read a file", parameters: { type: "object" } } }],
  messages: [
    { role: "system", content: "You are an AI programming assistant." },
    ...turns,
  ],
});

test("streams chat completions through unchanged and logs the parsed exchange", async () => {
  const body = chatBody([
    {
      role: "user",
      content: "<attachments><attachment path=\"a.ts\">const x = 1;</attachment></attachments>\n<userRequest>Refactor the auth hook</userRequest>",
    },
  ]);
  const res = await fetch(`${base}/copilot/chat/completions`, { method: "POST", headers: copilotHeaders(), body: JSON.stringify(body) });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.match(text, /Hello /);
  assert.match(text, /\[DONE\]/);
  await new Promise((r) => setTimeout(r, 50));

  assert.ok(seenAuth.at(-1).startsWith("Bearer tid=abc"), "auth header must reach the real API");
  const [summary] = store.list();
  const rec = store.get(summary.id);
  assert.equal(rec.kind, "chat");
  assert.equal(rec.model, "gpt-test");
  assert.equal(rec.intent, "conversation-agent");
  assert.equal(rec.title, "Refactor the auth hook");
  assert.equal(rec.reqHeaders.authorization, "Bearer [redacted]");
  assert.ok(!JSON.stringify(rec).includes("tid=abc"), "token must never be stored");
  const ex = rec.parsed;
  assert.equal(ex.response.text, "Hello ");
  assert.deepEqual(ex.response.toolCalls, [{ name: "read_file", args: '{"path":"a.ts"}', callId: "call_1" }]);
  assert.equal(ex.usage.input, 1000);
  assert.equal(ex.usage.cached, 800);
  assert.equal(ex.tokensEstimated, false);
  assert.ok(ex.breakdown.attachments.tokens > 0, "attachments are counted separately");
  assert.ok(ex.breakdown.user.tokens > 0);
  const sum = Object.values(ex.breakdown).reduce((s, v) => s + v.tokens, 0);
  assert.ok(Math.abs(sum - 1000) <= 6, `breakdown should add up to real input tokens, got ${sum}`);
});

test("groups follow-up turns into the same conversation", async () => {
  const turn1 = { role: "user", content: "<userRequest>Refactor the auth hook</userRequest>" };
  const body = chatBody([
    turn1,
    { role: "assistant", content: "", tool_calls: [{ id: "call_1", function: { name: "read_file", arguments: '{"path":"a.ts"}' } }] },
    { role: "tool", tool_call_id: "call_1", content: "const x = 1;" },
    { role: "user", content: "<context>date</context><userRequest>Now add tests</userRequest>" },
  ]);
  await (await fetch(`${base}/copilot/chat/completions`, { method: "POST", headers: copilotHeaders({ "x-interaction-id": "int-2" }), body: JSON.stringify(body) })).text();
  await new Promise((r) => setTimeout(r, 50));
  const chats = store.list().filter((s) => s.kind === "chat");
  assert.equal(chats.length, 2);
  assert.equal(chats[0].conversation, chats[1].conversation, "same first message => same conversation");
  const rec = store.get(chats[0].id);
  assert.equal(rec.title, "Now add tests");
  assert.ok(rec.parsed.breakdown.toolResults.tokens > 0);
  assert.ok(rec.parsed.breakdown.history.tokens > 0);
});

test("parses the Responses API and Anthropic Messages formats", async () => {
  await (
    await fetch(`${base}/copilot/responses`, {
      method: "POST",
      headers: copilotHeaders(),
      body: JSON.stringify({ model: "gpt-5-test", stream: true, instructions: "Be helpful", input: [{ role: "user", content: [{ type: "input_text", text: "<userRequest>hey</userRequest>" }] }] }),
    })
  ).text();
  await (
    await fetch(`${base}/copilot/v1/messages`, {
      method: "POST",
      headers: copilotHeaders(),
      body: JSON.stringify({ model: "claude-test", stream: true, system: [{ type: "text", text: "sys" }], messages: [{ role: "user", content: [{ type: "text", text: "<userRequest>yo</userRequest>" }] }] }),
    })
  ).text();
  await new Promise((r) => setTimeout(r, 50));
  const recs = store.list().slice(0, 2).map((s) => store.get(s.id));
  const anth = recs.find((r) => r.model === "claude-test");
  const resp = recs.find((r) => r.model === "gpt-5-test");
  assert.equal(resp.parsed.api, "openai-responses");
  assert.equal(resp.parsed.response.text, "Hi there");
  assert.equal(resp.parsed.usage.input, 500);
  assert.equal(resp.parsed.system[0].text, "Be helpful");
  assert.equal(anth.parsed.api, "anthropic-messages");
  assert.equal(anth.parsed.response.text, "Claude says hi");
  assert.equal(anth.parsed.usage.input, 300, "cache reads count toward input");
  assert.equal(anth.parsed.response.finishReason, "end_turn");
});

test("Chat agent shape: trailing reminder message, background calls by x-interaction-type", async () => {
  const body = {
    model: "mai-code-2-flash",
    stream: true,
    instructions: "You are the GitHub Copilot CLI agent.",
    tools: [{ type: "function", name: "view", description: "View a file", parameters: { type: "object" } }],
    input: [
      { role: "user", content: [{ type: "input_text", text: "<system_reminder>Workspace is /repo</system_reminder>" }] },
      { role: "user", content: [{ type: "input_text", text: "<current_datetime>2026-12-14</current_datetime>\nHi\n<system_reminder>Be brief</system_reminder>" }] },
      { role: "user", content: [{ type: "input_text", text: "<system_reminder>Available skills: ...</system_reminder>" }] },
    ],
  };
  await (await fetch(`${base}/copilot/responses`, { method: "POST", headers: copilotHeaders({ "x-interaction-type": "conversation-user", "x-interaction-id": "agent-1" }), body: JSON.stringify(body) })).text();
  await (
    await fetch(`${base}/copilot/chat/completions`, {
      method: "POST",
      headers: copilotHeaders({ "x-interaction-type": "conversation-background", "x-initiator": "agent" }),
      body: JSON.stringify(chatBody([{ role: "user", content: "Please write a brief title for the following request: Hi" }])),
    })
  ).text();
  await new Promise((r) => setTimeout(r, 50));
  const [bg, main] = store.list().slice(0, 2).map((s) => store.get(s.id));
  assert.equal(bg.intent, "conversation-background");
  assert.equal(main.intent, "conversation-user");
  assert.equal(main.title, "Hi");
  const ex = main.parsed;
  assert.ok(ex.breakdown.user.tokens > 0, "what you typed counts as your message");
  const cats = ex.messages.map((m) => [...new Set(m.parts.map((p) => p.category))].join("+"));
  assert.deepEqual(cats, ["history", "attachments+user", "attachments"]);
});

test("non-chat calls are logged as other kinds", async () => {
  const res = await fetch(`${base}/copilot/models`, { headers: copilotHeaders() });
  assert.deepEqual(await res.json(), { data: [{ id: "gpt-test" }] });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(store.list()[0].kind, "models");
});

test("declines WebSocket upgrades so Copilot falls back to HTTP", async () => {
  const port = Number(new URL(base).port);
  const reply = await new Promise((resolve) => {
    const s = net.connect(port, "127.0.0.1", () => {
      s.write("GET /copilot/responses HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: x\r\nSec-WebSocket-Version: 13\r\n\r\n");
    });
    let buf = "";
    s.on("data", (d) => (buf += d));
    s.on("close", () => resolve(buf));
  });
  assert.match(reply, /^HTTP\/1.1 501/);
  const status = await (await fetch(`${base}/api/status`)).json();
  assert.equal(status.webSocketsDeclined, 1);
});

test("dashboard API refuses non-localhost Host headers", async () => {
  const res = await new Promise((resolve) => {
    http.get(`${base}/api/requests`, { headers: { host: "evil.example.com" } }, resolve);
  });
  assert.equal(res.statusCode, 403);
  res.resume();
});

test("serves the dashboard and exports markdown", async () => {
  const html = await (await fetch(base)).text();
  assert.match(html, /harness-logger/);
  const md = await (await fetch(`${base}/api/export?format=md`)).text();
  assert.match(md, /Refactor the auth hook/);
});

test("VS Code settings: connect keeps comments, disconnect restores exactly", () => {
  const original = `// my settings\n{\n    "editor.fontSize": 14, // keep me\n    "files.autoSave": "afterDelay",\n}\n`;
  fs.writeFileSync(settingsFile, original);
  const [r] = connectVSCode("http://127.0.0.1:4545/copilot");
  assert.ok(r.ok, r.message);
  const connected = fs.readFileSync(settingsFile, "utf8");
  assert.match(connected, /keep me/);
  assert.match(connected, new RegExp(`"${COPILOT_CAPI_KEY.replace(/\./g, "\\.")}": "http://127.0.0.1:4545/copilot"`));
  connectVSCode("http://127.0.0.1:4545/copilot"); // idempotent
  disconnectVSCode();
  const restored = fs.readFileSync(settingsFile, "utf8");
  assert.ok(!restored.includes(COPILOT_CAPI_KEY));
  assert.match(restored, /keep me/);
  assert.match(restored, /"files.autoSave": "afterDelay"/);
});

test("VS Code settings: a value you had before is put back", () => {
  fs.writeFileSync(settingsFile, `{ "${COPILOT_CAPI_KEY}": "https://my-own-proxy" }`);
  connectVSCode("http://127.0.0.1:4545/copilot");
  disconnectVSCode();
  assert.match(fs.readFileSync(settingsFile, "utf8"), /https:\/\/my-own-proxy/);
});

const settle = () => new Promise((r) => setTimeout(r, 60));

test("secret scanner finds real-looking credentials and skips placeholders", () => {
  const ghToken = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
  const text = [
    `token: ${ghToken}`,
    "DATABASE_URL=postgres://app:s3cr3tPass9@db.internal:5432/app",
    "STRIPE_SECRET_KEY=sk_live_" + "51Habcdefghijklmnopqrstu",
    "API_KEY=your_api_key_here",
    "const key = process.env.OPENAI_API_KEY",
    "PASSWORD=changeme123",
    "DB_PASSWORD=Tr0ub4dor3x9",
  ].join("\n");
  const found = scanExchange(undefined, text);
  const types = found.map((f) => f.type).sort();
  assert.deepEqual(types, ["Credential in config", "GitHub token", "Password in connection string", "Stripe live key"].sort());
  for (const f of found) assert.ok(!text.includes(f.masked) || f.masked.length < 12, "values are masked");
  assert.ok(found.every((f) => f.masked.includes("•")));
});

test("flags secrets sent in a prompt, with where they were found", async () => {
  const body = chatBody([
    { role: "user", content: '<attachments><attachment path=".env">AWS_ACCESS_KEY_ID=AKIAABCDEFGHIJKLMNOP</attachment></attachments>\n<userRequest>Why does deploy fail?</userRequest>' },
  ]);
  await (await fetch(`${base}/copilot/chat/completions`, { method: "POST", headers: copilotHeaders({ "x-interaction-id": "int-secret" }), body: JSON.stringify(body) })).text();
  await settle();
  const s = store.list().find((x) => x.title === "Why does deploy fail?");
  assert.equal(s.secrets, 1);
  const rec = store.get(s.id);
  assert.equal(rec.secrets[0].type, "AWS access key");
  assert.equal(rec.secrets[0].category, "attachments");
  assert.ok(!rec.secrets[0].masked.includes("AKIAABCDEFGHIJKLMNOP"));
});

test("live events stream the answer before the request is saved", async () => {
  const events = [];
  const ctrl = new AbortController();
  const stream = await fetch(`${base}/api/events`, { signal: ctrl.signal });
  const reader = stream.body.getReader();
  const reading = (async () => {
    let buf = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += new TextDecoder().decode(value);
        const parts = buf.split("\n\n");
        buf = parts.pop();
        for (const p of parts) {
          const ev = /^event: (.*)$/m.exec(p)?.[1];
          const data = /^data: (.*)$/m.exec(p)?.[1];
          if (ev && data) events.push({ ev, data: JSON.parse(data) });
        }
      }
    } catch {}
  })();
  await settle();
  const body = chatBody([{ role: "user", content: "<userRequest>Stream please</userRequest>" }]);
  await (await fetch(`${base}/copilot/chat/completions`, { method: "POST", headers: copilotHeaders({ "x-interaction-id": "int-live" }), body: JSON.stringify(body) })).text();
  await new Promise((r) => setTimeout(r, 200));
  ctrl.abort();
  await reading;
  const start = events.find((e) => e.ev === "live-start");
  assert.ok(start, "live-start was sent");
  assert.equal(start.data.live, true);
  assert.equal(start.data.title, "Stream please");
  const deltas = events.filter((e) => e.ev === "live-delta" && e.data.id === start.data.id);
  assert.equal(deltas.map((d) => d.data.text ?? "").join(""), "Hello ");
  assert.deepEqual(deltas.flatMap((d) => d.data.tools ?? []), ["read_file"]);
  const done = events.find((e) => e.ev === "request" && e.data.id === start.data.id);
  assert.ok(done, "final request event has the same id");
  assert.ok(!done.data.live);
  assert.ok(events.indexOf(done) > events.indexOf(deltas.at(-1)), "deltas arrive before the final record");
});

test("calls in one agent tool loop share a turn; a new message starts a new turn", async () => {
  const ask = { role: "user", content: "<userRequest>Fix the flaky test</userRequest>" };
  const call = { role: "assistant", content: "", tool_calls: [{ id: "c1", function: { name: "read_file", arguments: "{}" } }] };
  const result = { role: "tool", tool_call_id: "c1", content: "file text" };
  const send = (msgs) => fetch(`${base}/copilot/chat/completions`, { method: "POST", headers: copilotHeaders({ "x-interaction-id": `i-${Math.random()}` }), body: JSON.stringify(chatBody(msgs)) }).then((r) => r.text());
  await send([ask]);
  await send([ask, call, result]);
  await send([ask, call, result, { role: "assistant", content: "Done" }, { role: "user", content: "<userRequest>Thanks, now commit</userRequest>" }]);
  await settle();
  const conv = store.list().find((x) => x.title === "Fix the flaky test").conversation;
  const items = store.list().filter((x) => x.conversation === conv).sort((a, b) => a.ts - b.ts);
  assert.equal(items.length, 3);
  assert.ok(items[0].turn);
  assert.equal(items[0].turn, items[1].turn);
  assert.notEqual(items[1].turn, items[2].turn);
  assert.deepEqual(items[0].toolCalls, ["read_file"]);
  assert.ok(items[1].breakdown.toolResults > 0);
});

test("Claude Code requests are logged under their own harness", async () => {
  const body = {
    model: "claude-test",
    stream: true,
    max_tokens: 100,
    system: [{ type: "text", text: "You are Claude Code." }],
    tools: [{ name: "Bash", description: "Run a command", input_schema: { type: "object" } }],
    messages: [{ role: "user", content: [{ type: "text", text: "<system-reminder>ctx</system-reminder>" }, { type: "text", text: "List the files" }] }],
  };
  const headers = { "content-type": "application/json", "x-api-key": "sk-ant-api03-secretsecretsecret", "anthropic-version": "2023-06-01", "x-app": "cli" };
  const res = await fetch(`${base}/claude/v1/messages`, { method: "POST", headers, body: JSON.stringify(body) });
  assert.match(await res.text(), /Claude says hi/);
  await fetch(`${base}/claude/v1/messages`, { method: "POST", headers, body: JSON.stringify({ ...body, tools: undefined, messages: [{ role: "user", content: "Write a 3 word title" }] }) }).then((r) => r.text());
  await settle();
  const claude = store.list().filter((x) => x.harness === "claude").sort((a, b) => a.ts - b.ts);
  assert.equal(claude.length, 2);
  assert.equal(claude[0].title, "List the files");
  assert.equal(claude[0].intent, "main");
  assert.equal(claude[1].intent, "background");
  assert.equal(claude[0].inputTokens, 300);
  const rec = store.get(claude[0].id);
  assert.notEqual(rec.reqHeaders["x-api-key"], headers["x-api-key"]);
  assert.ok(!JSON.stringify(rec.reqHeaders).includes("secretsecret"), "API key is never stored");
});

test("usage report adds up tokens per day and per model", async () => {
  const u = await (await fetch(`${base}/api/usage?days=7`)).json();
  const chats = store.list().filter((s) => s.kind === "chat");
  assert.equal(u.totals.requests, chats.length);
  assert.equal(u.totals.input, chats.reduce((a, s) => a + (s.inputTokens ?? 0), 0));
  assert.equal(u.days.reduce((a, d) => a + d.requests, 0), chats.length);
  assert.ok(u.models.some((m) => m.model === "claude-test" && m.harness === "claude"));
  assert.ok(u.totals.secrets >= 1);
  const onlyClaude = await (await fetch(`${base}/api/usage?days=7&harness=claude`)).json();
  assert.equal(onlyClaude.totals.requests, 2);
});
