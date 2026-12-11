import { createServer, get, type IncomingMessage, type RequestOptions } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { expect, it } from 'vitest';

it('downloads immutable gzip wire bytes, not decoded NDJSON; never follows redirects', async () => {
  const { downloadHistoryWire } = await import('../../scripts/history-wire.mjs');
  const text = Buffer.from('{"record":"sample"}\n'.repeat(100));
  const wire = gzipSync(text);
  let mode = 'gzip';
  let calls = 0;
  const server = createServer((req, res) => {
    calls++;
    if (req.headers['accept-encoding'] !== 'gzip') { res.end(text); return; }
    if (mode === 'redirect') { res.writeHead(302, { location: 'http://example.test/' }); res.end(); return; }
    res.setHeader('content-encoding', 'gzip');
    res.end(mode === 'oversize' ? Buffer.concat([wire, Buffer.from('extra')]) : mode === 'short' ? wire.subarray(0, -3) : wire);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('local HTTP test listener missing');
  const root = mkdtempSync(join(process.env.CLAUDE_JOB_DIR ? join(process.env.CLAUDE_JOB_DIR, 'tmp') : tmpdir(), 'history-wire-'));
  const account = 'c'.repeat(32);
  const token = 'synthetic-token';
  const request = ((url: URL, options: RequestOptions, callback: (response: IncomingMessage) => void) => {
    expect(url.href).toBe(`https://api.cloudflare.com/client/v4/accounts/${account}/r2/buckets/kajima-recordings/objects/private%2Fhistory%2F2026-12-10.jsonl.gz`);
    return get(`http://127.0.0.1:${addr.port}/`, options, callback);
  }) as typeof import('node:https').get;
  const opts = { account, key: 'private/history/2026-12-10.jsonl.gz', size: wire.length,
    sha256: createHash('sha256').update(wire).digest('hex'), token, request };
  try {
    const out = join(root, 'archive.gz');
    await downloadHistoryWire({ ...opts, out });
    expect(readFileSync(out)).toEqual(wire);
    expect(statSync(out).mode & 0o077).toBe(0);
    for (mode of ['redirect', 'oversize', 'short']) {
      await expect(downloadHistoryWire({ ...opts, out: join(root, mode) })).rejects.toThrow();
    }
    expect(calls).toBe(4);
    await expect(downloadHistoryWire({ ...opts, key: '../wrong', out: join(root, 'wrong') })).rejects.toThrow();
    expect(calls).toBe(4);
  } finally {
    rmSync(root, { recursive: true, force: true });
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
