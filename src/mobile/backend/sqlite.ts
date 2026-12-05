import type { Database as WasmDatabase, PreparedStatement, Sqlite3Static } from '@sqlite.org/sqlite-wasm';
import type { Migration } from '../../main/db/schema';

/**
 * The slice of better-sqlite3's API that src/main/db/store.ts uses, on top of
 * SQLite compiled to WebAssembly. With it the desktop Store runs unchanged.
 *
 * The database lives in memory and is written out whole (see Persister). On a
 * phone-sized chat history that is a few milliseconds of work, and it lets the
 * plugin encrypt the file as one sealed blob.
 */

type Value = string | number | bigint | null | Uint8Array;
type Params = Value[] | [Record<string, Value>];

export interface RunResult {
  changes: number;
  lastInsertRowid: number | bigint;
}

export interface MobileStatement {
  run(...params: Params): RunResult;
  get(...params: Params): Record<string, Value> | undefined;
  all(...params: Params): Record<string, Value>[];
}

function isNamed(params: unknown[]): params is [Record<string, Value>] {
  const p = params[0];
  return params.length === 1 && p !== null && typeof p === 'object' && !(p instanceof Uint8Array) && !Array.isArray(p);
}

function normalize(v: unknown): Value {
  if (v === undefined) throw new TypeError('SQLite cannot bind undefined; use null.');
  if (typeof v === 'boolean') throw new TypeError('SQLite cannot bind a boolean; use 1 or 0.');
  return v as Value;
}

export class MobileDb {
  private cache = new Map<string, PreparedStatement>();
  private depth = 0;

  constructor(
    readonly sqlite3: Sqlite3Static,
    readonly raw: WasmDatabase,
    /** Called after anything that may have changed the database. */
    private readonly onWrite: () => void = () => {},
  ) {}

  private statement(sql: string): PreparedStatement {
    let st = this.cache.get(sql);
    if (!st) {
      st = this.raw.prepare(sql);
      this.cache.set(sql, st);
    }
    return st;
  }

  private bind(st: PreparedStatement, params: unknown[]): void {
    st.reset(true);
    if (params.length === 0) return;
    if (isNamed(params)) {
      // better-sqlite3 takes { id } for @id, :id or $id; the WASM binding wants the prefixed name.
      const obj = params[0];
      for (let i = 1; i <= st.parameterCount; i++) {
        const name = this.sqlite3.capi.sqlite3_bind_parameter_name(st.pointer!, i);
        if (!name) continue;
        const key = name.slice(1);
        if (!(key in obj)) throw new RangeError(`Missing named parameter "${key}"`);
        st.bind(i, normalize(obj[key]));
      }
      return;
    }
    st.bind(params.map(normalize));
  }

  prepare(sql: string): MobileStatement {
    const rows = (params: unknown[], one: boolean): Record<string, Value>[] => {
      const st = this.statement(sql);
      this.bind(st, params);
      const out: Record<string, Value>[] = [];
      try {
        while (st.step()) {
          out.push(st.get({}) as Record<string, Value>);
          if (one) break;
        }
      } finally {
        st.reset(true);
      }
      return out;
    };
    return {
      run: (...params) => {
        const st = this.statement(sql);
        this.bind(st, params);
        try {
          st.step();
        } finally {
          st.reset(true);
        }
        const result = {
          changes: this.raw.changes() as number,
          lastInsertRowid: Number(this.sqlite3.capi.sqlite3_last_insert_rowid(this.raw.pointer!)),
        };
        this.onWrite();
        return result;
      },
      get: (...params) => rows(params, true)[0],
      all: (...params) => rows(params, false),
    };
  }

  exec(sql: string): this {
    this.raw.exec(sql);
    this.onWrite();
    return this;
  }

  /** `pragma('user_version', { simple: true })` and `pragma('foreign_keys = ON')`, as better-sqlite3 has them. */
  pragma(source: string, opts?: { simple?: boolean }): unknown {
    const rows = this.raw.selectObjects(`PRAGMA ${source}`);
    if (/=/.test(source)) this.onWrite();
    if (opts?.simple) {
      const first = rows[0];
      return first ? Object.values(first)[0] : undefined;
    }
    return rows;
  }

  /** better-sqlite3 style: returns a function that runs `fn` in a transaction (a savepoint when nested). */
  transaction<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
    return (...args: A) => {
      const sp = `nodal_tx_${this.depth}`;
      const outer = this.depth === 0;
      this.raw.exec(outer ? 'BEGIN' : `SAVEPOINT ${sp}`);
      this.depth++;
      try {
        const r = fn(...args);
        this.depth--;
        this.raw.exec(outer ? 'COMMIT' : `RELEASE ${sp}`);
        this.onWrite();
        return r;
      } catch (e) {
        this.depth--;
        this.raw.exec(outer ? 'ROLLBACK' : `ROLLBACK TO ${sp}; RELEASE ${sp}`);
        throw e;
      }
    };
  }

  /** The whole database as an SQLite file image. */
  serialize(): Uint8Array {
    return this.sqlite3.capi.sqlite3_js_db_export(this.raw);
  }

  close(): void {
    for (const st of this.cache.values()) {
      try {
        st.finalize();
      } catch {
        /* already finalized */
      }
    }
    this.cache.clear();
    this.raw.close();
  }
}

/** Opens an in-memory database, from an SQLite file image when there is one. */
export function openMobileDb(sqlite3: Sqlite3Static, image: Uint8Array | null, onWrite?: () => void): MobileDb {
  const raw = new sqlite3.oo1.DB(':memory:', 'c');
  if (image && image.byteLength) {
    const p = sqlite3.wasm.allocFromTypedArray(image);
    const { capi } = sqlite3;
    const rc = capi.sqlite3_deserialize(
      raw.pointer!,
      'main',
      p,
      image.byteLength,
      image.byteLength,
      capi.SQLITE_DESERIALIZE_FREEONCLOSE | capi.SQLITE_DESERIALIZE_RESIZEABLE,
    );
    if (rc !== 0) {
      raw.close();
      throw new Error(`The saved database could not be read (SQLite error ${rc}).`);
    }
  }
  const db = new MobileDb(sqlite3, raw, onWrite);
  db.pragma('foreign_keys = ON');
  // Overwrite deleted rows with zeros, as on the desktop, so they do not linger in the saved image.
  db.pragma('secure_delete = ON');
  return db;
}

/** Runs pending migrations in one transaction. A failure leaves the database as it was. */
export function migrate(db: MobileDb, migrations: Migration[]): number {
  const current = db.pragma('user_version', { simple: true }) as number;
  const pending = migrations.filter((m) => m.version > current);
  if (pending.length === 0) return current;
  db.transaction(() => {
    for (const m of pending) {
      db.exec(m.sql);
      db.pragma(`user_version = ${m.version}`);
    }
  })();
  return pending[pending.length - 1].version;
}
