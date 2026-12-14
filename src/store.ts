import { DatabaseSync } from "node:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import { DB_PATH, ensureHome } from "./config.js";
import type { LogRecord, LogSummary } from "./types.js";
import { summarize } from "./summary.js";
import { matchesScope, type SearchScope } from "./search.js";

export type BlobKind = "system" | "tool" | "toolset";

export interface BlobVersion {
  hash: string;
  name: string | null;
  chars: number;
  first: number;
  last: number;
  count: number;
}

export interface StorageInfo {
  fileBytes: number;
  contentBytes: number;
  requests: number;
  oldest: number | null;
  newest: number | null;
}

const hashOf = (kind: string, content: string) => crypto.createHash("sha1").update(`${kind}\n${content}`).digest("hex").slice(0, 16);

export class Store {
  private db: DatabaseSync;

  constructor(private file: string = DB_PATH) {
    ensureHome();
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS requests (
        id TEXT PRIMARY KEY,
        ts INTEGER NOT NULL,
        harness TEXT NOT NULL,
        conversation TEXT,
        interaction TEXT,
        kind TEXT,
        intent TEXT,
        model TEXT,
        status INTEGER,
        title TEXT,
        input_tokens INTEGER,
        output_tokens INTEGER,
        record TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_requests_ts ON requests(ts);
      CREATE INDEX IF NOT EXISTS idx_requests_conv ON requests(conversation);
    `);
    const cols = (this.db.prepare(`PRAGMA table_info(requests)`).all() as Array<{ name: string }>).map((c) => c.name);
    if (!cols.includes("summary")) this.db.exec(`ALTER TABLE requests ADD COLUMN summary TEXT`);
    // Distinct system prompts, tool definitions and tool sets, and which requests sent them.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS blobs (
        hash TEXT PRIMARY KEY,
        harness TEXT NOT NULL,
        kind TEXT NOT NULL,
        name TEXT,
        content TEXT NOT NULL,
        chars INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS record_blobs (
        record_id TEXT NOT NULL,
        hash TEXT NOT NULL,
        ts INTEGER NOT NULL,
        intent TEXT,
        PRIMARY KEY (record_id, hash)
      );
      CREATE INDEX IF NOT EXISTS idx_record_blobs_hash ON record_blobs(hash);
    `);
  }

  /** Records which system prompt, tool definitions and tool set a request sent. Idempotent. */
  private linkBlobs(r: LogRecord): void {
    this.db.prepare(`DELETE FROM record_blobs WHERE record_id = ?`).run(r.id);
    const ex = r.parsed;
    if (!ex || r.kind !== "chat") return;
    const items: Array<{ kind: BlobKind; name: string | null; content: string }> = [];
    const system = ex.system.map((p) => p.text ?? "").join("\n\n");
    if (system.trim()) items.push({ kind: "system", name: null, content: system });
    for (const t of ex.tools) items.push({ kind: "tool", name: t.name, content: JSON.stringify({ name: t.name, description: t.description, schema: t.schema }, null, 2) });
    if (ex.tools.length) items.push({ kind: "toolset", name: null, content: JSON.stringify(ex.tools.map((t) => t.name).sort()) });
    const insBlob = this.db.prepare(`INSERT OR IGNORE INTO blobs (hash, harness, kind, name, content, chars) VALUES (?, ?, ?, ?, ?, ?)`);
    const insLink = this.db.prepare(`INSERT OR IGNORE INTO record_blobs (record_id, hash, ts, intent) VALUES (?, ?, ?, ?)`);
    for (const it of items) {
      const hash = hashOf(`${r.harness}:${it.kind}`, it.content);
      insBlob.run(hash, r.harness, it.kind, it.name, it.content, it.content.length);
      insLink.run(r.id, hash, r.ts, r.intent ?? null);
    }
  }

  /** Versions of one kind of blob for a harness, oldest first. `exclude` drops requests with those intents. */
  versions(harness: string, kind: BlobKind, exclude: string[] = []): BlobVersion[] {
    const not = exclude.length ? `AND (rb.intent IS NULL OR rb.intent NOT IN (${exclude.map(() => "?").join(",")}))` : "";
    return this.db
      .prepare(
        `SELECT b.hash, b.name, b.chars, MIN(rb.ts) AS first, MAX(rb.ts) AS last, COUNT(*) AS count
         FROM blobs b JOIN record_blobs rb ON rb.hash = b.hash
         WHERE b.harness = ? AND b.kind = ? ${not}
         GROUP BY b.hash ORDER BY first ASC`
      )
      .all(harness, kind, ...exclude) as unknown as BlobVersion[];
  }

  blob(hash: string): { hash: string; harness: string; kind: BlobKind; name: string | null; content: string } | undefined {
    return this.db.prepare(`SELECT hash, harness, kind, name, content FROM blobs WHERE hash = ?`).get(hash) as any;
  }

  /** The newest request that sent this blob, to link from a version to an example. */
  exampleFor(hash: string): string | undefined {
    return (this.db.prepare(`SELECT record_id FROM record_blobs WHERE hash = ? ORDER BY ts DESC LIMIT 1`).get(hash) as { record_id: string } | undefined)?.record_id;
  }

  private dropOrphanBlobs(): void {
    this.db.exec(`DELETE FROM record_blobs WHERE record_id NOT IN (SELECT id FROM requests); DELETE FROM blobs WHERE hash NOT IN (SELECT hash FROM record_blobs);`);
  }

  save(r: LogRecord): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO requests
         (id, ts, harness, conversation, interaction, kind, intent, model, status, title, input_tokens, output_tokens, record, summary)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        r.id,
        r.ts,
        r.harness,
        r.conversation ?? null,
        r.interaction ?? null,
        r.kind,
        r.intent ?? null,
        r.model ?? null,
        r.status ?? null,
        r.title ?? null,
        r.parsed?.usage?.input ?? null,
        r.parsed?.usage?.output ?? null,
        JSON.stringify(r),
        JSON.stringify(summarize(r))
      );
    this.linkBlobs(r);
  }

  list(opts: { limit?: number; search?: string; scope?: SearchScope } = {}): LogSummary[] {
    const limit = Math.min(opts.limit ?? 2000, 10000);
    if (opts.search && opts.scope && opts.scope !== "all") {
      // LIKE narrows it down; then check the term is really in the chosen part of the request.
      const out: LogSummary[] = [];
      const rows = this.db.prepare(`SELECT id, summary, record FROM requests WHERE record LIKE ? ORDER BY ts DESC`).iterate(`%${opts.search}%`);
      for (const row of rows as Iterable<any>) {
        if (!matchesScope(JSON.parse(row.record), opts.search, opts.scope)) continue;
        out.push(row.summary ? JSON.parse(row.summary) : summarize(JSON.parse(row.record)));
        if (out.length >= limit) break;
      }
      return out;
    }
    const rows = opts.search
      ? this.db
          .prepare(`SELECT id, summary FROM requests WHERE record LIKE ? ORDER BY ts DESC LIMIT ?`)
          .all(`%${opts.search}%`, limit)
      : this.db.prepare(`SELECT id, summary FROM requests ORDER BY ts DESC LIMIT ?`).all(limit);
    return rows.map((row: any) => (row.summary ? JSON.parse(row.summary) : summarize(this.get(row.id)!)) as LogSummary);
  }

  /** Summaries since a time, oldest first, for the usage page. */
  summariesSince(since: number): LogSummary[] {
    return this.db
      .prepare(`SELECT id, summary FROM requests WHERE ts >= ? ORDER BY ts ASC`)
      .all(since)
      .map((row: any) => (row.summary ? JSON.parse(row.summary) : summarize(this.get(row.id)!)) as LogSummary);
  }

  /** Chat requests of one harness since a time, oldest first, read one at a time. */
  *chatRecords(harness: string, since: number): Iterable<LogRecord> {
    const rows = this.db.prepare(`SELECT record FROM requests WHERE harness = ? AND kind = 'chat' AND ts >= ? ORDER BY ts ASC`).iterate(harness, since);
    for (const row of rows as Iterable<any>) yield JSON.parse(row.record) as LogRecord;
  }

  /** The newest request of a kind (e.g. a model list). */
  latestOfKind(harness: string, kind: LogRecord["kind"]): LogRecord | undefined {
    const row = this.db.prepare(`SELECT record FROM requests WHERE harness = ? AND kind = ? ORDER BY ts DESC LIMIT 1`).get(harness, kind) as { record: string } | undefined;
    return row ? (JSON.parse(row.record) as LogRecord) : undefined;
  }

  /** Changes whenever a request is added or removed, to know when cached results are stale. */
  version(): string {
    const row = this.db.prepare(`SELECT COUNT(*) AS n, MAX(ts) AS t FROM requests`).get() as { n: number; t: number | null };
    return `${row.n}:${row.t ?? 0}`;
  }

  ids(): string[] {
    return this.db.prepare(`SELECT id FROM requests ORDER BY ts ASC`).all().map((r: any) => r.id as string);
  }

  get(id: string): LogRecord | undefined {
    const row = this.db.prepare(`SELECT record FROM requests WHERE id = ?`).get(id) as { record: string } | undefined;
    return row ? (JSON.parse(row.record) as LogRecord) : undefined;
  }

  all(): LogRecord[] {
    return this.db
      .prepare(`SELECT record FROM requests ORDER BY ts ASC`)
      .all()
      .map((row: any) => JSON.parse(row.record) as LogRecord);
  }

  count(): number {
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM requests`).get() as { n: number }).n;
  }

  clear(): void {
    this.db.exec(`DELETE FROM requests; DELETE FROM record_blobs; DELETE FROM blobs; VACUUM;`);
  }

  /** Deletes one conversation's requests. Returns how many were deleted. */
  deleteConversation(conversation: string): number {
    const n = Number(this.db.prepare(`DELETE FROM requests WHERE conversation = ?`).run(conversation).changes);
    if (n) this.dropOrphanBlobs();
    return n;
  }

  storage(): StorageInfo {
    let fileBytes = 0;
    for (const f of [this.file, `${this.file}-wal`]) {
      try {
        fileBytes += fs.statSync(f).size;
      } catch {
        /* missing is fine */
      }
    }
    const row = this.db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(record)), 0) AS bytes, MIN(ts) AS oldest, MAX(ts) AS newest FROM requests`).get() as any;
    return { fileBytes, contentBytes: row.bytes, requests: row.n, oldest: row.oldest ?? null, newest: row.newest ?? null };
  }

  /** Deletes requests older than `days`, then the oldest ones until the log is under `maxBytes`. */
  prune({ days = 0, maxBytes = 0 }: { days?: number; maxBytes?: number }): number {
    let deleted = 0;
    if (days > 0) deleted += Number(this.db.prepare(`DELETE FROM requests WHERE ts < ?`).run(Date.now() - days * 86400000).changes);
    if (maxBytes > 0) {
      for (let i = 0; i < 1000 && this.storage().contentBytes > maxBytes; i++) {
        const n = Number(this.db.prepare(`DELETE FROM requests WHERE id IN (SELECT id FROM requests ORDER BY ts ASC LIMIT 100)`).run().changes);
        if (!n) break;
        deleted += n;
      }
    }
    if (deleted) {
      this.dropOrphanBlobs();
      this.db.exec(`VACUUM`);
    }
    return deleted;
  }

  close(): void {
    this.db.close();
  }
}
