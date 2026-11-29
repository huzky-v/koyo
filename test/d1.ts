import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";

/** Minimal D1-compatible adapter over bun:sqlite for tests. */
class Stmt {
  private args: unknown[] = [];
  constructor(private db: Database, private sql: string) {}
  bind(...args: unknown[]) {
    this.args = args.map((a) => (a instanceof ArrayBuffer ? new Uint8Array(a) : a));
    return this;
  }
  async first<T>() {
    return (this.db.query(this.sql).get(...(this.args as never[])) as T) ?? null;
  }
  async all<T>() {
    return { results: this.db.query(this.sql).all(...(this.args as never[])) as T[] };
  }
  async run() {
    const r = this.db.query(this.sql).run(...(this.args as never[]));
    return { meta: { changes: r.changes } };
  }
  exec() {
    return this.db.query(this.sql).run(...(this.args as never[]));
  }
}

export function createTestDb(): D1Database {
  const db = new Database(":memory:");
  for (const f of ["0001_init.sql"]) db.exec(readFileSync(new URL(`../migrations/${f}`, import.meta.url).pathname, "utf8"));
  return {
    prepare: (sql: string) => new Stmt(db, sql),
    async batch(stmts: Stmt[]) {
      db.exec("BEGIN");
      try {
        for (const s of stmts) s.exec();
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
      return [];
    },
  } as unknown as D1Database;
}
