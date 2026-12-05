// A Durable Object's SQLite storage, in node (node:sqlite), for unit tests of
// worker code that only needs `sql.exec` and `transactionSync`: the same
// engine, the same statements, the cursor's rowsWritten counted.
import { DatabaseSync } from 'node:sqlite';

export function sqliteStorage(): DurableObjectStorage {
  const db = new DatabaseSync(':memory:');
  let depth = 0;
  const sql = {
    exec(query: string, ...bindings: unknown[]) {
      const statement = db.prepare(query);
      const params = bindings.map((b) => (b instanceof ArrayBuffer ? new Uint8Array(b) : b)) as never[];
      if (/^\s*(SELECT|WITH)\b/i.test(query)) {
        const rows = statement.all(...params).map((row) => Object.fromEntries(Object.entries(row as object)
          .map(([k, v]) => [k, v instanceof Uint8Array ? v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength) : v])));
        return { toArray: () => rows, one: () => rows[0], rowsRead: rows.length, rowsWritten: 0, [Symbol.iterator]: () => rows[Symbol.iterator]() };
      }
      const result = statement.run(...params);
      const rowsWritten = Number(result.changes);
      return { toArray: () => [], one: () => undefined, rowsRead: 0, rowsWritten, [Symbol.iterator]: () => [][Symbol.iterator]() };
    },
  };
  return {
    sql,
    transactionSync<T>(fn: () => T): T {
      const name = `sp${depth++}`;
      db.exec(`SAVEPOINT ${name}`);
      try {
        const out = fn();
        db.exec(`RELEASE ${name}`);
        return out;
      } catch (error) {
        db.exec(`ROLLBACK TO ${name}`);
        db.exec(`RELEASE ${name}`);
        throw error;
      } finally {
        depth--;
      }
    },
  } as unknown as DurableObjectStorage;
}
