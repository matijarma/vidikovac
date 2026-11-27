import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  UPSTREAM_TIMEOUT_MS,
  USER_AGENT,
  UpstreamError,
  makeFetchContext,
  parseRetryAfter,
  upstreamFetch,
  upstreamFetchConditional,
} from '../../worker/feed/http';

describe('upstreamFetch', () => {
  const original = globalThis.fetch;
  let seen: { url: string; init: RequestInit }[];

  beforeEach(() => {
    seen = [];
    globalThis.fetch = vi.fn(async (input: unknown, init: RequestInit = {}) => {
      seen.push({ url: String(input), init });
      return new Response('ok', { status: 200 });
    }) as unknown as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = original;
  });

  it('identifies the project on every request', async () => {
    await upstreamFetch('https://example.test/a.json');
    const headers = new Headers(seen[0].init.headers);
    expect(headers.get('user-agent')).toBe('Vidikovac/0.1 (zagreb.aningfilm.hr; kontakt@aningfilm.hr)');
    expect(USER_AGENT).toBe('Vidikovac/0.1 (zagreb.aningfilm.hr; kontakt@aningfilm.hr)');
  });

  it('keeps caller headers, method and body and adds a 6 s abort signal', async () => {
    await upstreamFetch('https://example.test/post', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"a":1}',
    });
    expect(UPSTREAM_TIMEOUT_MS).toBe(6000);
    expect(seen[0].init.method).toBe('POST');
    expect(seen[0].init.body).toBe('{"a":1}');
    const headers = new Headers(seen[0].init.headers);
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('user-agent')).toBe(USER_AGENT);
    expect(seen[0].init.signal).toBeInstanceOf(AbortSignal);
    expect(seen[0].init.signal?.aborted).toBe(false);
  });

  it('throws on a non-2xx answer so the cache layer can fall back', async () => {
    globalThis.fetch = vi.fn(async () => new Response('nope', { status: 503 })) as unknown as typeof fetch;
    await expect(upstreamFetch('https://example.test/down')).rejects.toThrow(/503/);
  });

  it('R3 review: permits conditional 304 only with a nonempty validator, retaining identification', async () => {
    globalThis.fetch = vi.fn(async (_input: unknown, init: RequestInit = {}) => {
      seen.push({ url: '', init });
      return new Response(null, { status: 304 });
    }) as unknown as typeof fetch;
    const validators: HeadersInit[] = [{ 'if-modified-since': 'Thu, 01 Oct 2026 02:04:10 GMT' }, { 'if-none-match': '"radar"' }];
    for (const headers of validators) {
      expect((await upstreamFetch('https://example.test/radar', { headers })).status).toBe(304);
      expect(new Headers(seen.at(-1)!.init.headers).get('user-agent')).toBe(USER_AGENT);
    }
    await expect(upstreamFetch('https://example.test/radar')).rejects.toThrow(/304/);
    await expect(upstreamFetch('https://example.test/radar', { headers: { 'if-modified-since': '  ' } })).rejects.toThrow(/304/);
  });

  it('makeFetchContext carries the injected clock', async () => {
    const fixed = new Date('2026-09-11T10:00:00.000Z');
    const ctx = makeFetchContext(() => fixed);
    expect(ctx.now()).toBe(fixed);
    await ctx.fetch('https://example.test/b.json');
    expect(new Headers(seen[0].init.headers).get('user-agent')).toBe(USER_AGENT);
    expect(makeFetchContext().now()).toBeInstanceOf(Date);
  });
});

describe('parseRetryAfter', () => {
  const now = Date.UTC(2026, 10, 27, 12, 0, 0);

  it('reads nonnegative integral delta-seconds', () => {
    expect(parseRetryAfter('120', now)).toBe(now + 120_000);
    expect(parseRetryAfter(' 0 ', now)).toBe(now);
    expect(parseRetryAfter('0007', now)).toBe(now + 7_000);
  });

  it('reads an HTTP date and never returns a deadline before now', () => {
    expect(parseRetryAfter('Fri, 27 Nov 2026 12:30:00 GMT', now)).toBe(now + 30 * 60_000);
    expect(parseRetryAfter('Fri, 27 Nov 2026 11:00:00 GMT', now)).toBe(now);
  });

  it('rejects malformed, overflowing and nonfinite values', () => {
    const bad = [
      null,
      '',
      '-5',
      '1.5',
      '1e3',
      '+3',
      'soon',
      'Infinity',
      'NaN',
      '9'.repeat(400),
      '99999999999999999',
      'Fri, 31 Feb 2026 12:00:00 GMT',
      'Thu, 27 Nov 2026 12:30:00 GMT',
      '2026-11-27T12:30:00Z',
      'Fri, 27 Nov 2026 12:30:00 UTC',
    ];
    for (const value of bad) expect(parseRetryAfter(value, now)).toBeNull();
    expect(parseRetryAfter('10', Number.NaN)).toBeNull();
    expect(parseRetryAfter('10', Infinity)).toBeNull();
  });
});

describe('UpstreamError', () => {
  const url = 'https://example.test/twin.json';
  const t0 = Date.UTC(2026, 10, 27, 12, 0, 0);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(t0);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function caught(run: () => Promise<unknown>): Promise<UpstreamError> {
    try {
      await run();
    } catch (error) {
      expect(error).toBeInstanceOf(UpstreamError);
      return error as UpstreamError;
    }
    throw new Error('expected a rejection');
  }

  it('429 with delta-seconds Retry-After is a structured HTTP error with the historical message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        vi.setSystemTime(t0 + 250);
        return new Response('slow down', { status: 429, statusText: 'Too Many Requests', headers: { 'retry-after': '1200' } });
      }),
    );
    const error = await caught(() => upstreamFetchConditional(url, '"v1"', { headers: { authorization: 'Bearer secret-token' } }));
    expect(error.message).toBe(`upstream 429 Too Many Requests for ${url}`);
    expect(error).toMatchObject({ kind: 'http', status: 429, attemptedAtMs: t0, receivedAtMs: t0 + 250, retryAfterAtMs: t0 + 250 + 1_200_000 });
    expect(JSON.stringify({ ...error, message: error.message })).not.toMatch(/secret-token|retry-after|authorization/i);
  });

  it('429 with an HTTP-date Retry-After, and a malformed one, through upstreamFetch', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 429, headers: { 'retry-after': 'Fri, 27 Nov 2026 13:00:00 GMT' } })));
    expect((await caught(() => upstreamFetch(url))).retryAfterAtMs).toBe(t0 + 3_600_000);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 429, headers: { 'retry-after': 'later please' } })));
    const malformed = await caught(() => upstreamFetch(url));
    expect(malformed).toMatchObject({ kind: 'http', status: 429, retryAfterAtMs: null });
    expect(malformed.message).toMatch(/429/);
  });

  it('a 5xx is kind http, distinct from network and timeout failures', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('down', { status: 503, statusText: 'Service Unavailable' })));
    const http = await caught(() => upstreamFetchConditional(url, null));
    expect(http).toMatchObject({ kind: 'http', status: 503, retryAfterAtMs: null });
    expect(http.message).toBe(`upstream 503 Service Unavailable for ${url}`);

    const reset = new TypeError('fetch failed: ECONNRESET');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        vi.setSystemTime(t0 + 40);
        throw reset;
      }),
    );
    const network = await caught(() => upstreamFetchConditional(url, null));
    expect(network).toMatchObject({ kind: 'network', status: null, retryAfterAtMs: null, attemptedAtMs: t0, receivedAtMs: t0 + 40 });
    expect(network.cause).toBe(reset);
    expect(network.message).toContain('ECONNRESET');
    expect(network.message).toContain(url);

    const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    vi.setSystemTime(t0);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        vi.setSystemTime(t0 + 6_000);
        throw timeout;
      }),
    );
    const timedOut = await caught(() => upstreamFetch(url));
    expect(timedOut).toMatchObject({ kind: 'timeout', status: null, retryAfterAtMs: null, attemptedAtMs: t0, receivedAtMs: t0 + 6_000 });
    expect(timedOut.cause).toBe(timeout);
    expect(timedOut.message).toContain('timeout');
  });

  it('a fetch rejected because our own 6 s signal fired is a timeout', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: unknown, init: RequestInit) => {
        const signal = init.signal!;
        // Simulate the runtime: the time box fires and fetch rejects with its reason.
        Object.defineProperty(signal, 'aborted', { value: true });
        throw new DOMException('This operation was aborted', 'AbortError');
      }),
    );
    expect((await caught(() => upstreamFetch(url))).kind).toBe('timeout');
  });

  it('a caller-initiated abort is passed through untouched', async () => {
    const controller = new AbortController();
    const abort = new DOMException('aborted by caller', 'AbortError');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        controller.abort();
        throw abort;
      }),
    );
    await expect(upstreamFetch(url, { signal: controller.signal })).rejects.toBe(abort);
  });

  it('conditional fetch still sends If-None-Match with the User-Agent and lets 304 through', async () => {
    const fetchMock = vi.fn(async (_input: unknown, _init?: RequestInit) => new Response(null, { status: 304 }));
    vi.stubGlobal('fetch', fetchMock);
    expect((await upstreamFetchConditional(url, '"etag"')).status).toBe(304);
    const headers = new Headers(fetchMock.mock.calls[0][1]!.headers);
    expect(headers.get('if-none-match')).toBe('"etag"');
    expect(headers.get('user-agent')).toBe(USER_AGENT);
    expect(fetchMock.mock.calls[0][1]!.signal).toBeInstanceOf(AbortSignal);
    await upstreamFetchConditional(url, null);
    expect(new Headers(fetchMock.mock.calls[1][1]!.headers).has('if-none-match')).toBe(false);
  });
});
