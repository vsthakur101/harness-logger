import { DatabaseSync } from "node:sqlite";
import { DB_PATH, ensureHome } from "./config.js";
import type { LogRecord, LogSummary } from "./types.js";
import { summarize } from "./summary.js";

export class Store {
  private db: DatabaseSync;

  constructor(file: string = DB_PATH) {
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
  }

  list(opts: { limit?: number; search?: string } = {}): LogSummary[] {
    const limit = Math.min(opts.limit ?? 2000, 10000);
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
    this.db.exec(`DELETE FROM requests; VACUUM;`);
  }

  close(): void {
    this.db.close();
  }
}
