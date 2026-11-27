import { createHash } from 'node:crypto';

const IDENTIFIERS = new Set(['get', 'put', 'head', 'sql', 'kv', 'storage', 'exec', 'toArray', 'one', 'raw', 'equals', 'idFromName', 'getAlarm', 'getCurrentBookmark', 'transactionSync']);

/** Operational diagnostics contain no row, request, header or token values. */
export function recoveryDiagnostic(error: unknown): { name: string; messageKind: string; message: string; fingerprint: string } {
  const detail = typeof error === 'object' && error !== null ? error as { name?: unknown; message?: unknown } : {};
  const raw = typeof detail.message === 'string' ? detail.message : typeof error === 'string' ? error : 'unknown throwable';
  const candidate = typeof detail.name === 'string' ? detail.name : 'UnknownError';
  const name = /^[A-Za-z][A-Za-z0-9_]{0,60}$/.test(candidate) ? candidate : 'UnknownError';
  const messageKind = /different request|cannot perform i\/o|I\/O context/i.test(raw) ? 'io-context'
    : /schema_mismatch|schema_unknown_table/i.test(raw) ? 'sql-schema'
    : /SQLITE_AUTH|not authorized|authorization denied/i.test(raw) ? 'sql-not-authorized'
      : /no such table/i.test(raw) ? 'sql-table-missing'
        : /no such column/i.test(raw) ? 'sql-column-missing'
          : /SQLITE_LOCKED|SQLITE_BUSY|(?:database|table).*locked/i.test(raw) ? 'sql-locked'
            : /SQLITE_TOOBIG|string or blob too big|row.*too large/i.test(raw) ? 'sql-size-limit'
              : /does not implement|RPC.*method|method.*not.*found/i.test(raw) ? 'rpc-method-unavailable'
                : /not supported|unsupported/i.test(raw) ? 'runtime-unsupported'
                  : /Cannot read properties|not a function|undefined|null is not/i.test(raw) ? 'runtime-type'
                    : /SQLITE|SQLite|SQL error/i.test(raw) ? 'sql-runtime'
                      : 'runtime-unclassified';
  const message = raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\b(?:Bearer|Basic)\s+\S+/gi, '[authorization omitted]')
    .replace(/\b(?:token|secret|password|authorization|cookie|credential|api[_-]?key)\s*[:=]\s*\S+/gi, '[credential omitted]')
    .replace(/https?:\/\/\S+/gi, '[url omitted]')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email omitted]')
    .replace(/[\[{][\s\S]*/, '[structured data omitted]')
    .replace(/(["'`])([^"'`]*?)\1/g, (_all, _quote: string, value: string) => IDENTIFIERS.has(value) ? `'${value}'` : '[quoted value omitted]')
    .replace(/[A-Za-z0-9+/_=-]{24,}/g, '[opaque value omitted]')
    .replace(/\d{8,}/g, '[number omitted]')
    .slice(0, 240);
  return { name, messageKind, message, fingerprint: createHash('sha256').update(raw).digest('hex').slice(0, 16) };
}
