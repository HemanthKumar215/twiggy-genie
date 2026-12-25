// Keeps what people made (accounts, tokens, carts, orders) when the server is replaced.
//
// SQLite answers every request, but on a free host its file is gone after each update or restart. So every few
// seconds the rows that changed are copied to Postgres, and a server that starts reads them all back before it
// lets anyone in. During an update the old and the new server both run for a minute or so, and each takes in what
// the other one saved. Without DATABASE_URL none of this runs.

import { randomUUID } from 'node:crypto';
import type { StatementSync } from 'node:sqlite';
import postgres from 'postgres';
import type { DB } from './db.ts';

/** The tables people write to, parents first. Restaurants and dishes are left out: they come from the dataset. */
export const COPIED_TABLES = ['users', 'sessions', 'carts', 'cart_items', 'confirmations', 'orders', 'group_orders', 'group_members', 'group_items'];

/** Two tables are copied only at these moments. */
const COPIED_WHEN: Record<string, string> = {
  // A confirmation id that still waits works only on the server that gave it out: known to two, it could be used twice.
  confirmations: 'NEW.used_at IS NOT NULL',
  // The steps in between follow from the schedule. Both servers take them, and with a copy of its own steps the old
  // one could undo a cancellation made on the new one.
  orders: "NEW.status IN ('PLACED', 'CANCELLED', 'DELIVERED')",
};

/** One row. `id` is its primary key as a JSON list; `data` is the row as JSON, or null once it was deleted. */
export interface CopiedRow { kind: string; id: string; data: string | null }
export interface SavedRow extends CopiedRow { saved_at: string }

export interface CopyStore {
  /**
   * Every row or, with `since`, those that other servers saved after it. An answer may repeat rows of the one before.
   * `now` is the `since` for the next question.
   */
  read(since: string | null): Promise<{ rows: SavedRow[]; now: string }>;
  /** Saves all of these rows or none of them. */
  write(rows: CopiedRow[]): Promise<void>;
  close(): Promise<void>;
}

export function postgresStore(url: string): CopyStore {
  const sql = postgres(url, { max: 1, connect_timeout: 10, onnotice: () => {} });
  const me = randomUUID(); // tells this server's rows from another one's
  let ready = false;
  return {
    async read(since) {
      if (!ready) {
        await sql`CREATE TABLE IF NOT EXISTS site_copy (
          kind text NOT NULL, id text NOT NULL, data text, saved_by text NOT NULL, saved_at timestamptz NOT NULL, PRIMARY KEY (kind, id))`;
        await sql`CREATE INDEX IF NOT EXISTS site_copy_saved_at ON site_copy (saved_at)`;
        await sql`DELETE FROM site_copy WHERE data IS NULL AND saved_at < now() - interval '1 day'`;
        ready = true;
      }
      const [clock] = await sql<{ now: string }[]>`SELECT now()::text AS now`;
      // Newest first: where two rows can't both stay, the newer one does. The 15 seconds are for a server that
      // was still busy saving when the last question was asked.
      const rows = since === null
        ? await sql<SavedRow[]>`SELECT kind, id, data, saved_at::text FROM site_copy WHERE data IS NOT NULL ORDER BY site_copy.saved_at DESC`
        : await sql<SavedRow[]>`SELECT kind, id, data, saved_at::text FROM site_copy
            WHERE saved_by <> ${me} AND saved_at > ${since}::text::timestamptz - interval '15 seconds' ORDER BY site_copy.saved_at DESC`;
      return { rows, now: clock!.now };
    },
    async write(rows) {
      await sql`
        INSERT INTO site_copy (kind, id, data, saved_by, saved_at)
        SELECT kind, id, data, ${me}, now() FROM json_to_recordset(${JSON.stringify(rows)}::text::json) AS r(kind text, id text, data text)
        ON CONFLICT (kind, id) DO UPDATE SET data = excluded.data, saved_by = excluded.saved_by, saved_at = excluded.saved_at`;
    },
    async close() { await sql.end({ timeout: 5 }); },
  };
}

/** The copy kept at `url`. A mistyped address must not keep the site closed, and isn't printed: it may hold a password. */
export function openCopy(db: DB, url: string): SiteCopy | undefined {
  if (!url) return undefined;
  let store: CopyStore | undefined;
  try { if (/^postgres(ql)?:\/\//.test(url)) store = postgresStore(url); } catch { /* said below */ }
  if (store) return new SiteCopy(db, store);
  console.error('copy: DATABASE_URL is not the address of a Postgres. The site goes on without it.');
  return undefined;
}

interface Table { name: string; columns: string[]; key: string[] }
type Value = string | number | null;
const keyOf = (r: { kind: string; id: string }) => `${r.kind} ${r.id}`;
const where = (key: string[]) => key.map((c) => `${c} = ?`).join(' AND ');

export class SiteCopy {
  private db: DB;
  private store: CopyStore;
  private tables = new Map<string, Table>();
  private prepared = new Map<string, StatementSync>();
  private since: string | null = null;
  /** The last answer's rows. The next one may repeat them, and this server may have moved on since. */
  private seen = new Set<string>();
  private restored = 0;
  private savedAt: string | null = null;
  private failing = false;
  private stopped = false;
  private timer: NodeJS.Timeout | undefined;
  private round: Promise<boolean> = Promise.resolve(true);

  constructor(db: DB, store: CopyStore) {
    this.db = db;
    this.store = store;
    // Temporary triggers list every row that changes. They see all writes, follow every rollback, and end with the process.
    db.exec('CREATE TEMP TABLE changed (seq INTEGER PRIMARY KEY, kind TEXT NOT NULL, id TEXT NOT NULL)');
    for (const name of COPIED_TABLES) {
      const info = db.prepare(`PRAGMA table_info(${name})`).all() as { name: string; pk: number }[];
      const key = info.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
      this.tables.set(name, { name, columns: info.map((c) => c.name), key });
      for (const [event, row] of [['INSERT', 'NEW'], ['UPDATE', 'NEW'], ['DELETE', 'OLD']]) {
        const when = COPIED_WHEN[name] && event !== 'DELETE' ? `WHEN ${COPIED_WHEN[name]}` : '';
        db.exec(`CREATE TEMP TRIGGER copy_${name}_${event} AFTER ${event} ON main.${name} ${when}
          BEGIN INSERT INTO changed (kind, id) VALUES ('${name}', json_array(${key.map((c) => `${row}.${c}`).join(', ')})); END`);
      }
    }
  }

  /**
   * Reads the copy back, then keeps saving. Resolves once the copy is in, or after `patienceMs`: a database that
   * doesn't answer must not keep the site closed. It goes on trying then, and what is missing comes in later.
   */
  start(everyMs = 3000, patienceMs = 15_000): Promise<void> {
    return new Promise((open) => {
      const patience = setTimeout(open, patienceMs);
      const next = async (): Promise<void> => {
        if (await this.sync()) { clearTimeout(patience); open(); }
        if (!this.stopped) this.timer = setTimeout(() => { void next(); }, everyMs).unref();
      };
      void next();
    });
  }

  /** Saves what changed in the last seconds. For a host that announces a restart. */
  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.sync();
    await this.store.close().catch(() => {});
  }

  /** One round, after the one that may still be running. Resolves to whether the database answered. */
  sync(): Promise<boolean> {
    this.round = this.round.then(async () => {
      try {
        await this.takeInAndSave();
        if (this.failing) console.log('copy: the database answers again');
        this.failing = false;
      } catch (e) {
        if (!this.failing) console.error(`copy: ${(e as Error).message || (e as { code?: string }).code}. The site goes on without it and keeps trying.`);
        this.failing = true;
      }
      return !this.failing;
    });
    return this.round;
  }

  status() {
    return { working: this.since !== null && !this.failing, rows_restored: this.restored, rows_unsaved: this.unsaved().length, saved_at: this.savedAt };
  }

  /** Reading comes first, so a server that couldn't read the copy never writes to it either. */
  private async takeInAndSave(): Promise<void> {
    const { rows, now } = await this.store.read(this.since);
    const mine = this.unsaved();
    const { last } = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS last FROM temp.changed').get() as { last: number };
    const newer = new Set(mine.map(keyOf)); // changed here in the meantime
    this.takeIn(rows.filter((r) => !newer.has(keyOf(r)) && !this.seen.has(`${keyOf(r)} ${r.saved_at}`)), last);
    this.seen = new Set(rows.map((r) => `${keyOf(r)} ${r.saved_at}`));
    if (this.since === null) this.restored = rows.length;
    this.since = now;
    if (!mine.length) return;
    await this.store.write(mine.map(({ kind, id }) => ({ kind, id, data: this.rowNow(kind, id) })));
    this.db.prepare('DELETE FROM temp.changed WHERE seq <= ?').run(last); // what changed during the write waits for the next round
    this.savedAt = new Date().toISOString();
  }

  private unsaved(): { kind: string; id: string }[] {
    return this.db.prepare('SELECT DISTINCT kind, id FROM temp.changed').all() as { kind: string; id: string }[];
  }

  private rowNow(kind: string, id: string): string | null {
    const row = this.sql(`SELECT * FROM ${kind} WHERE ${where(this.tables.get(kind)!.key)}`).get(...JSON.parse(id) as Value[]);
    return row ? JSON.stringify(row) : null;
  }

  /** Puts rows from the copy into the database. `last` is the last change made here. */
  private takeIn(rows: CopiedRow[], last: number): void {
    if (!rows.length) return;
    let skipped = 0;
    this.db.exec('BEGIN');
    try {
      for (const table of this.tables.values()) {
        for (const r of rows) {
          if (r.kind !== table.name) continue;
          // One row that no longer fits (say, a dish that left the menu) must not keep out the others.
          try { this.put(table, r); } catch { skipped++; }
        }
      }
      this.db.prepare('DELETE FROM temp.changed WHERE seq > ?').run(last); // the triggers listed these too, but they are saved already
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    if (skipped) console.warn(`copy: ${skipped} of ${rows.length} rows no longer fit and were left out`);
  }

  private put({ name, columns, key }: Table, { id, data }: CopiedRow): void {
    if (data === null) {
      this.sql(`DELETE FROM ${name} WHERE ${where(key)}`).run(...JSON.parse(id) as Value[]);
      return;
    }
    const row = JSON.parse(data) as Record<string, Value>;
    const known = columns.filter((c) => c in row); // an older or newer version may have had other columns
    this.sql(`INSERT INTO ${name} (${known.join(', ')}) VALUES (${known.map(() => '?').join(', ')})
      ON CONFLICT (${key.join(', ')}) DO UPDATE SET ${known.map((c) => `${c} = excluded.${c}`).join(', ')}`).run(...known.map((c) => row[c]!));
  }

  /** Prepares each statement once; a start may read back thousands of rows. */
  private sql(text: string): StatementSync {
    let statement = this.prepared.get(text);
    if (!statement) this.prepared.set(text, statement = this.db.prepare(text));
    return statement;
  }
}
