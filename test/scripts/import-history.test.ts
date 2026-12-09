import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { importDays, importHistory, MAX_DAYS } from '../../scripts/import-history.mjs';

describe('scripts/import-history.mjs', () => {
  it('expands a day or a range of at most ten days', () => {
    expect(importDays({ day: '2026-12-13' })).toEqual(['2026-12-13']);
    expect(importDays({ from: '2026-11-29', to: '2026-12-02' })).toEqual(['2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02']);
    expect(importDays({ from: '2026-12-04', to: '2026-12-13' })).toHaveLength(MAX_DAYS);
    expect(() => importDays({ from: '2026-12-03', to: '2026-12-13' })).toThrow('at most 10 days');
    expect(() => importDays({ from: '2026-12-13', to: '2026-12-12' })).toThrow('before');
    expect(() => importDays({ day: '2026-12-13', from: '2026-12-12' })).toThrow('not both');
    expect(() => importDays({ day: '13.12.2026' })).toThrow('YYYY-MM-DD');
    expect(() => importDays({ day: '2026-02-30' })).toThrow('real civil dates');
  });

  it('does not follow redirects or mistake a login page or embedded status for an import receipt', async () => {
    const init: { redirect?: string }[] = [];
    const days = ['2026-12-01', '2026-12-02'];
    for (const [response, status] of [
      [new Response('login page', { status: 200 }), 502],
      [Response.json({ status: 200, error: 'day has own data' }, { status: 409 }), 409],
      [Response.json({ cells: 3, coverage: 2, day: '2026-12-02' }), 502],
      [new Response(null, { status: 302, headers: { Location: 'https://different.test/' } }), 302],
    ] as const) {
      const results = await importHistory({ days, origin: 'https://example.test', headers: { 'CF-Access-Client-Id': 'synthetic.access' },
        fetch: async (_url, options) => { init.push(options); return response.clone(); }, log: () => {} });
      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({ day: days[0], status });
    }
    expect(init.every((options) => options.redirect === 'error')).toBe(true);
  });

  it('posts each day with the Access headers, sends local files with --dir and stops at the first refusal', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'import-history-'));
    writeFileSync(join(dir, '2026-12-01.jsonl.gz'), Buffer.from([0x1f, 0x8b, 1]));
    const seen: { url: string; headers: Record<string, string>; bytes: number }[] = [];
    const fetch = async (url: URL, init: { headers: Record<string, string>; body?: Uint8Array }) => {
      seen.push({ url: String(url), headers: init.headers, bytes: init.body?.length ?? 0 });
      return url.searchParams.get('day') === '2026-12-02'
        ? new Response(JSON.stringify({ error: 'day not before the floor' }), { status: 409 })
        : Response.json({ day: url.searchParams.get('day'), cells: 3, coverage: 2 });
    };
    const headers = { 'CF-Access-Client-Id': 'id', 'CF-Access-Client-Secret': 'secret' };
    const results = await importHistory({ days: ['2026-12-01'], origin: 'https://example.test', dir, headers, fetch, log: () => {} });
    expect(results).toEqual([{ day: '2026-12-01', status: 200, cells: 3, coverage: 2 }]);
    expect(seen[0]).toEqual({ url: 'https://example.test/api/admin/history/import?day=2026-12-01',
      headers: { ...headers, 'content-type': 'application/gzip' }, bytes: 3 });
    const stopped = await importHistory({ days: ['2026-12-02', '2026-12-03'], origin: 'https://example.test', headers, fetch, log: () => {} });
    expect(stopped).toEqual([{ day: '2026-12-02', status: 409, error: 'day not before the floor' }]);
    expect(seen.at(-1)).toMatchObject({ bytes: 0, headers });
  });
});
