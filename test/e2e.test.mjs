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

const { Store } = await import("../build/store.js");
const { createServer } = await import("../build/server.js");
const { createCopilotAdapter } = await import("../build/adapters/copilot.js");
const { createClaudeAdapter } = await import("../build/adapters/claude.js");
const { scanExchange } = await import("../build/secrets.js");
const { connectVSCode, disconnectVSCode, COPILOT_CAPI_KEY } = await import("../build/vscode.js");

const sse = (events) => events.map((e) => (e.event ? `event: ${e.event}\n` : "") + `data: ${typeof e === "string" ? e : JSON.stringify(e.data ?? e)}\n\n`).join("");

let upstream, upstreamUrl, app, base, store;
const seenAuth = [];
const seenBodies = [];

before(async () => {
  upstream = http.createServer((req, res) => {
    seenAuth.push(req.headers.authorization);
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seenBodies.push({ url: req.url, body, length: req.headers["content-length"] });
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

const postJson = (path, body, headers = {}) => fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

test("tool catalog and prompt history track versions per harness", async () => {
  const send = (tools, sys) =>
    fetch(`${base}/copilot/chat/completions`, {
      method: "POST",
      headers: copilotHeaders({ "x-interaction-id": `v-${Math.random()}` }),
      body: JSON.stringify({ model: "gpt-test", stream: true, tools, messages: [{ role: "system", content: sys }, { role: "user", content: "<userRequest>Version check</userRequest>" }] }),
    }).then((r) => r.text());
  const t = (name, description) => ({ type: "function", function: { name, description, parameters: { type: "object" } } });
  await send([t("read_file", "Read a file"), t("grep_search", "Search")], "Prompt version one.");
  await send([t("read_file", "Read a file, carefully"), t("grep_search", "Search")], "Prompt version two.");
  await settle();
  const cat = await (await fetch(`${base}/api/tools?harness=copilot`)).json();
  const read = cat.tools.find((x) => x.name === "read_file");
  assert.ok(read.versions.length >= 2, "a changed definition is a new version");
  assert.ok(read.called >= 1, "calls are counted from responses");
  const grep = cat.tools.find((x) => x.name === "grep_search");
  assert.ok(grep.offered >= 2);
  const hist = await (await fetch(`${base}/api/prompts?harness=copilot`)).json();
  const contents = await Promise.all(hist.system.map((v) => fetch(`${base}/api/blobs/${v.hash}`).then((r) => r.json())));
  assert.ok(contents.some((b) => b.content === "Prompt version one."));
  assert.ok(contents.some((b) => b.content === "Prompt version two." && b.example));
  assert.ok(hist.toolsets.some((v) => v.tools.includes("grep_search")));
});

test("search can be limited to one part of the request", async () => {
  const hits = (scope) => fetch(`${base}/api/requests?search=${encodeURIComponent("Refactor the auth hook")}&scope=${scope}`).then((r) => r.json());
  assert.ok((await hits("all")).length >= 1);
  assert.ok((await hits("user")).length >= 1, "it is the person's message");
  assert.equal((await hits("system")).length, 0, "it is not in any system prompt");
  assert.equal((await hits("toolResults")).length, 0);
});

test("replays a request with the in-memory token and logs it as a replay", async () => {
  const orig = store.list().find((s) => s.title === "Refactor the auth hook" && s.kind === "chat");
  const edited = JSON.stringify({ ...JSON.parse(store.get(orig.id).reqBody), model: "gpt-edited" });
  const before = seenAuth.length;
  const res = await postJson("/api/replay", { id: orig.id, body: edited });
  const out = await res.json();
  assert.equal(res.status, 200, JSON.stringify(out));
  assert.equal(out.upstreamStatus, 200);
  assert.ok(seenAuth.slice(before).some((a) => a?.startsWith("Bearer tid=abc")), "the live token reached the API");
  await settle();
  const rec = store.get(out.id);
  assert.equal(rec.replayOf, orig.id);
  assert.equal(rec.model, "gpt-edited");
  assert.ok(!JSON.stringify(rec).includes("tid=abc"), "the token is still never stored");
  assert.equal(rec.reqHeaders["x-harness-logger-replay"], undefined);
});

test("refuses replays and other changes that don't come from the dashboard", async () => {
  const orig = store.list().find((s) => s.kind === "chat");
  const plain = await fetch(`${base}/api/replay`, { method: "POST", headers: { "content-type": "text/plain" }, body: JSON.stringify({ id: orig.id }) });
  assert.equal(plain.status, 403, "a form-style cross-site POST is refused");
  const evil = await postJson("/api/replay", { id: orig.id }, { origin: "https://evil.example" });
  assert.equal(evil.status, 403);
  const del = await fetch(`${base}/api/requests`, { method: "DELETE", headers: { origin: "https://evil.example" } });
  assert.equal(del.status, 403);
  const bad = await postJson("/api/replay", { id: orig.id, body: "{not json" });
  assert.equal(bad.status, 400);
});

test("deletes one conversation, and retention removes old requests", async () => {
  const conv = store.list().find((s) => s.title === "Thanks, now commit").conversation;
  const n = store.list().filter((s) => s.conversation === conv).length;
  const res = await fetch(`${base}/api/conversations/${conv}`, { method: "DELETE" });
  assert.deepEqual(await res.json(), { deleted: n });
  assert.equal(store.list().filter((s) => s.conversation === conv).length, 0);

  const old = { ...store.get(store.list()[0].id), id: "old-1", ts: Date.now() - 40 * 86400000, conversation: "old-conv" };
  store.save(old);
  const out = await (await postJson("/api/storage", { retentionDays: 30 })).json();
  assert.equal(out.deleted, 1);
  assert.equal(out.prefs.retentionDays, 30);
  assert.equal(store.get("old-1"), undefined);
  const reset = await (await postJson("/api/storage", { retentionDays: 0 })).json();
  assert.equal(reset.prefs.retentionDays, 0);
  assert.ok(reset.fileBytes > 0 && reset.requests > 0);
});

test("advisor finds unused tools, resent output, repeated files and cache misses", async () => {
  const { parseExchange } = await import("../build/parsers/index.js");
  const { advise, requestHints } = await import("../build/advisor.js");
  const s = new Store(path.join(tmp, "advisor.sqlite"));
  const tool = (name, words) => ({ type: "function", function: { name, description: `${name} `.repeat(words), parameters: { type: "object" } } });
  const tools = [tool("read_file", 20), tool("mcp_github_create_issue", 200), tool("mcp_github_list_prs", 150)];
  const bigLog = "FAIL test/auth.test.ts expected true got false\n".repeat(150);
  const fileText = "export function useAuth() { return useContext(AuthContext); }\n".repeat(10);
  const attach = `<attachments><attachment id="a.ts" filePath="/src/a.ts">${fileText}</attachment></attachments>`;
  const sys = { role: "system", content: "You are a helpful coding assistant." };
  const turn1 = [{ role: "user", content: "<userRequest>Fix the tests</userRequest>" }, { role: "assistant", content: null, tool_calls: [{ id: "call_a", type: "function", function: { name: "read_file", arguments: "{}" } }] }, { role: "tool", tool_call_id: "call_a", content: bigLog }, { role: "assistant", content: "Fixed." }];
  const t0 = Date.now() - 3600_000;
  const steps = [
    { msgs: [{ role: "user", content: "<userRequest>Fix the tests</userRequest>" }], call: "read_file", input: 3000, cached: 0, at: 0 },
    { msgs: turn1.slice(0, 3), input: 4600, cached: 2900, at: 20_000 },
    { msgs: [...turn1, { role: "user", content: "<userRequest>Now the lint</userRequest>" }], input: 4700, cached: 4500, at: 60_000 },
    { msgs: [...turn1, { role: "user", content: `${attach}<userRequest>And a.ts</userRequest>` }], input: 5000, cached: 4600, at: 90_000 },
    { msgs: [...turn1, { role: "user", content: `${attach}<userRequest>And a.ts</userRequest>` }, { role: "assistant", content: "Done." }, { role: "user", content: `${attach}<userRequest>Check a.ts again</userRequest>` }], input: 5300, cached: 4900, at: 120_000 },
    { msgs: [...turn1, { role: "user", content: "<userRequest>Thanks</userRequest>" }], input: 5400, cached: 0, at: 120_000 + 11 * 60_000 },
  ];
  steps.forEach((st, i) => {
    const reqBody = JSON.stringify({ model: "gpt-test", tools, messages: [sys, ...st.msgs] });
    const message = st.call ? { role: "assistant", content: null, tool_calls: [{ id: `c${i}`, type: "function", function: { name: st.call, arguments: "{}" } }] } : { role: "assistant", content: "OK" };
    const resBody = JSON.stringify({ choices: [{ index: 0, message, finish_reason: "stop" }], usage: { prompt_tokens: st.input, completion_tokens: 10, prompt_tokens_details: { cached_tokens: st.cached } } });
    s.save({ id: `adv-${i}`, ts: t0 + st.at, durationMs: 1000, harness: "copilot", method: "POST", path: "/chat/completions", upstream: "x", status: 200, kind: "chat", conversation: "conv-adv", model: "gpt-test", title: "Fix the tests", reqHeaders: {}, reqBody, resBody, parsed: parseExchange("/chat/completions", reqBody, resBody, "application/json") });
  });

  const a = advise(s, "copilot", { days: 30, background: [] });
  const by = Object.fromEntries(a.findings.map((f) => [f.kind, f]));
  assert.equal(a.requests, 6);
  assert.deepEqual(by.unusedTools.items.map((x) => x.label).sort(), ["mcp_github_create_issue", "mcp_github_list_prs"]);
  assert.ok(by.unusedTools.items.every((x) => x.group === "github"));
  assert.ok(!by.unusedTools.items.some((x) => x.label === "read_file"), "a tool that was called is not flagged");
  assert.ok(by.unusedTools.fix.some((f) => f.includes("github")), "names the MCP server to switch off");
  assert.equal(by.resentResults.items[0].label, "read_file");
  assert.equal(by.resentResults.items[0].count, 4, "carried into 4 later requests");
  assert.equal(by.duplicateAttachments.items[0].label, "a.ts");
  const miss = by.cacheBreaks.items.find((x) => x.compare[1] === "adv-5");
  assert.match(miss.detail, /11 min after the previous request/);
  assert.equal(miss.group, "Cache expired while idle");
  assert.ok(a.perRequest > 0 && a.total > 0 && a.uncached >= 5300);

  const hints = requestHints(s.get("adv-4"));
  assert.deepEqual(hints.map((x) => x.kind).sort(), ["duplicateAttachment", "resentResult"]);
  assert.deepEqual(requestHints(s.get("adv-0")), []);
  s.close();

  const ok = await fetch(`${base}/api/advice?harness=copilot&days=7`);
  assert.equal(ok.status, 200);
  assert.equal(typeof (await ok.json()).requests, "number");
  assert.equal((await fetch(`${base}/api/advice?harness=nope`)).status, 400);
  const one = await (await fetch(`${base}/api/requests/${store.list().find((x) => x.kind === "chat").id}`)).json();
  assert.ok(Array.isArray(one.hints));
});

// ---------- trim rules ----------

const tdef = (name, words = 50) => ({ type: "function", function: { name, description: `${name} `.repeat(words), parameters: { type: "object" } } });

test("trim: removes listed tools but never one the conversation used", async () => {
  const { trimRequest } = await import("../build/trim.js");
  const rule = { id: "r1", harness: "copilot", kind: "removeTools", mode: "on", createdAt: 0, tools: ["mcp_x_a", "mcp_x_b"] };
  const body = { model: "m", tools: [tdef("read_file"), tdef("mcp_x_a"), tdef("mcp_x_b")], messages: [{ role: "user", content: "<userRequest>Hi</userRequest>" }, { role: "assistant", content: null, tool_calls: [{ id: "c", type: "function", function: { name: "mcp_x_b", arguments: "{}" } }] }, { role: "tool", tool_call_id: "c", content: "ok" }] };
  const decisions = { removed: new Map() };
  const out = trimRequest("copilot", "/chat/completions", JSON.stringify(body), [rule], decisions);
  assert.ok(out.changed);
  assert.deepEqual(JSON.parse(out.body).tools.map((t) => t.function.name), ["read_file", "mcp_x_b"]);
  assert.deepEqual(out.info.applied.map((c) => c.what), ["mcp_x_a"]);
  assert.ok(out.info.saved > 0);
  const again = trimRequest("copilot", "/chat/completions", JSON.stringify(body), [rule], decisions);
  assert.equal(again.body, out.body, "the same request is trimmed the same way");
  assert.equal(trimRequest("claude", "/chat/completions", JSON.stringify(body), [rule]), undefined, "rules only apply to their harness");
  const dry = trimRequest("copilot", "/chat/completions", JSON.stringify(body), [{ ...rule, mode: "dry" }]);
  assert.equal(dry.changed, false);
  assert.equal(dry.body, JSON.stringify(body), "dry run sends the original string");
  assert.equal(dry.info.wouldSave, out.info.saved);
});

test("trim: old tool output is shortened in blocks of turns, keeping the cache prefix stable", async () => {
  const { trimRequest } = await import("../build/trim.js");
  const rule = { id: "r2", harness: "claude", kind: "shortenResults", mode: "on", createdAt: 0, olderThanTurns: 2, minTokens: 100 };
  const big = "x".repeat(2000);
  const convo = (turns) => {
    const messages = [];
    for (let t = 1; t <= turns; t++) {
      messages.push({ role: "user", content: [{ type: "text", text: `Turn ${t}` }] });
      messages.push({ role: "assistant", content: [{ type: "tool_use", id: `t${t}`, name: "Bash", input: {} }] });
      messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: `t${t}`, content: big, cache_control: { type: "ephemeral" } }] });
    }
    return JSON.stringify({ model: "claude-x", tools: [{ name: "Bash", input_schema: {} }], messages });
  };
  assert.equal(trimRequest("claude", "/v1/messages", convo(5), [rule]).changed, false, "turns 5 - 2 = 3: below the first block of 4");
  const six = JSON.parse(trimRequest("claude", "/v1/messages", convo(6), [rule]).body);
  const shortened = six.messages.filter((m) => m.content[0]?.type === "tool_result" && m.content[0].content.startsWith("[Output of Bash shortened"));
  assert.equal(shortened.length, 4, "turns 1 to 4 are shortened");
  assert.deepEqual(six.messages[2].content[0].cache_control, { type: "ephemeral" }, "cache markers are kept");
  const seven = JSON.parse(trimRequest("claude", "/v1/messages", convo(7), [rule]).body);
  assert.deepEqual(seven.messages.slice(0, six.messages.length), six.messages, "one turn later the start of the request is identical");
});

test("trim: a file attached again is replaced by a note", async () => {
  const { trimRequest } = await import("../build/trim.js");
  const rule = { id: "r3", harness: "copilot", kind: "dropDuplicates", mode: "on", createdAt: 0 };
  const file = `<attachments><attachment filePath="/src/a.ts">${"const a = 1;\n".repeat(40)}</attachment></attachments>`;
  const body = { model: "m", messages: [{ role: "user", content: `${file}<userRequest>One</userRequest>` }, { role: "assistant", content: "ok" }, { role: "user", content: `${file}<userRequest>Two</userRequest>` }] };
  const out = trimRequest("copilot", "/chat/completions", JSON.stringify(body), [rule]);
  const msgs = JSON.parse(out.body).messages;
  assert.ok(msgs[0].content.includes("const a = 1;"), "the first copy stays");
  assert.match(msgs[2].content, /filePath="\/src\/a\.ts">\[Same content as attached earlier/);
  assert.deepEqual(out.info.applied.map((c) => c.what), ["/src/a.ts"]);
});

test("trim rules through the proxy: dry run, on, original view, switch, replays and fail-open", async () => {
  const post = (p, b, method = "POST") => fetch(`${base}${p}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(b) });
  assert.equal((await post("/api/trim/rules", { harness: "copilot", kind: "nope" })).status, 400);
  assert.equal((await post("/api/trim/rules", { harness: "copilot", kind: "removeTools", tools: [] })).status, 400);
  assert.equal((await fetch(`${base}/api/trim/rules`, { method: "POST", headers: { "content-type": "application/json", origin: "https://evil.example" }, body: "{}" })).status, 403);
  const rule = await (await post("/api/trim/rules", { harness: "copilot", kind: "removeTools", tools: ["mcp_big_tool"] })).json();
  assert.equal(rule.mode, "dry", "new rules start in dry run");

  const raw = JSON.stringify({ model: "gpt-test", stream: true, tools: [tdef("read_file"), tdef("mcp_big_tool", 300)], messages: [{ role: "user", content: `<userRequest>Trim me ${Math.random()}</userRequest>` }] });
  const sendChat = async (body = raw) => {
    const n = seenBodies.length;
    await (await fetch(`${base}/copilot/chat/completions`, { method: "POST", headers: copilotHeaders({ "x-interaction-id": `trim-${Math.random()}` }), body })).text();
    await settle();
    return { got: seenBodies[n], rec: store.get(store.list()[0].id) };
  };

  let { got, rec } = await sendChat();
  assert.equal(got.body, raw, "dry run forwards the request byte for byte");
  assert.ok(rec.trim.wouldSave > 0 && !rec.trim.saved && !rec.origBody);

  await post(`/api/trim/rules/${rule.id}`, { mode: "on" }, "PUT");
  ({ got, rec } = await sendChat());
  assert.deepEqual(JSON.parse(got.body).tools.map((t) => t.function.name), ["read_file"]);
  assert.equal(Number(got.length), Buffer.byteLength(got.body), "content-length matches the trimmed body");
  assert.equal(rec.reqBody, got.body, "the log shows what the model received");
  assert.equal(rec.origBody, raw);
  assert.ok(rec.trim.saved > 0);
  assert.ok(store.list()[0].trim.rules[rule.id].saved > 0, "summaries carry per-rule totals");
  const orig = await (await fetch(`${base}/api/requests/${rec.id}~orig`)).json();
  assert.deepEqual(orig.parsed.tools.map((t) => t.name), ["read_file", "mcp_big_tool"]);
  const st = await (await fetch(`${base}/api/trim?harness=copilot`)).json();
  assert.ok(st.stats[rule.id].requests >= 1);

  // Replays send exactly what they're given, rules or not.
  const rep = await (await post("/api/replay", { id: rec.id, body: raw })).json();
  await settle();
  assert.equal(seenBodies.at(-1).body, raw);
  assert.equal(store.get(rep.id).trim, undefined);

  // Fail-open: a body the rules can't read goes through unchanged.
  ({ got } = await sendChat("{not json"));
  assert.equal(got.body, "{not json");

  await post("/api/trim/enabled", { enabled: false });
  ({ got } = await sendChat());
  assert.equal(got.body, raw, "the switch turns every rule off");
  await post("/api/trim/enabled", { enabled: true });

  const del = await fetch(`${base}/api/trim/rules/${rule.id}`, { method: "DELETE" });
  assert.equal(del.status, 200);
  ({ got } = await sendChat());
  assert.equal(got.body, raw);
});
