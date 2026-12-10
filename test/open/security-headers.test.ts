import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  APP_CSP,
  APP_SECURITY_HEADERS,
  withoutEdgeTransforms,
  DATA_SECURITY_HEADERS,
  PAGE_SECURITY_HEADERS,
  STATS_SECURITY_HEADERS,
  TILE_HOST,
  sameOriginFramed,
} from '../../worker/security-headers';
import * as securityHeaders from '../../worker/security-headers';

interface HeaderRule {
  pattern: string;
  set: [string, string][];
  unset: string[];
}

/** Parses the Workers static-assets `_headers` format: a path rule line, then indented `Name: value` or `! Name` lines. */
function parseHeadersFile(text: string): HeaderRule[] {
  const rules: HeaderRule[] = [];
  for (const raw of text.split(/\r?\n/)) {
    if (raw.trim() === '' || raw.trimStart().startsWith('#')) continue;
    if (!/^\s/.test(raw)) {
      rules.push({ pattern: raw.trim(), set: [], unset: [] });
      continue;
    }
    const rule = rules.at(-1);
    if (rule === undefined) throw new Error(`header line before any rule: ${raw}`);
    const line = raw.trim();
    if (line.startsWith('!')) {
      rule.unset.push(line.slice(1).trim());
      continue;
    }
    const idx = line.indexOf(':');
    rule.set.push([line.slice(0, idx).trim(), line.slice(idx + 1).trim()]);
  }
  return rules;
}

function patternMatches(pattern: string, path: string): boolean {
  const re = new RegExp(`^${pattern.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
  return re.test(path);
}

/**
 * The headers the asset layer sends for `path`, by its documented rule: every matching rule applies in file order,
 * `! Name` first detaches what earlier rules set, and a name set by two rules is joined with a comma.
 */
function effectiveHeaders(rules: HeaderRule[], path: string): Record<string, string> {
  const out = new Map<string, { name: string; value: string }>();
  const setByFile = new Set<string>();
  for (const rule of rules) {
    if (!patternMatches(rule.pattern, path)) continue;
    for (const name of rule.unset) out.delete(name.toLowerCase());
    for (const [name, value] of rule.set) {
      const key = name.toLowerCase();
      const current = out.get(key);
      out.set(key, setByFile.has(key) && current ? { name, value: `${current.value}, ${value}` } : { name, value });
      setByFile.add(key);
    }
  }
  return Object.fromEntries([...out.values()].map(({ name, value }) => [name, value]));
}

const HEADERS_FILE = readFileSync(fileURLToPath(new URL('../../app/public/_headers', import.meta.url)), 'utf8');

describe('security header policy', () => {
  it('keeps the app CSP strict: no inline or eval scripts, tiles only from the chosen host, no socket origin', () => {
    expect(TILE_HOST).toBe('https://tile.openstreetmap.org');
    expect(APP_CSP).toContain("default-src 'self'");
    expect(APP_CSP).toContain("script-src 'self'");
    expect(APP_CSP).not.toContain("'unsafe-eval'");
    expect(APP_CSP).not.toMatch(/script-src[^;]*'unsafe-inline'/);
    expect(APP_CSP).toContain(`img-src 'self' data: blob: ${TILE_HOST}`);
    expect(APP_CSP).toContain(`connect-src 'self' ${TILE_HOST}`);
    expect(APP_CSP).not.toContain('wss:');
    expect(APP_CSP).toContain("worker-src 'self' blob:"); // MapLibre GL spawns its worker from a blob URL
    expect(APP_CSP).toContain("style-src 'self' 'unsafe-inline'"); // MapLibre and theme.ts set style attributes
    expect(APP_CSP).toContain("object-src 'none'");
    expect(APP_CSP).toContain("frame-ancestors 'none'");
    expect(APP_CSP).toContain("base-uri 'self'");
    expect(Object.keys(securityHeaders)).not.toContain('SOCKET_ORIGIN');
  });

  it('carries the hardening headers with geolocation for this origin only and no camera', () => {
    expect(APP_SECURITY_HEADERS['Content-Security-Policy']).toBe(APP_CSP);
    expect(APP_SECURITY_HEADERS['Strict-Transport-Security']).toBe('max-age=31536000');
    expect(APP_SECURITY_HEADERS['X-Content-Type-Options']).toBe('nosniff');
    expect(APP_SECURITY_HEADERS['Referrer-Policy']).toBe('strict-origin-when-cross-origin');
    expect(APP_SECURITY_HEADERS['X-Frame-Options']).toBe('DENY');
    expect(APP_SECURITY_HEADERS['Permissions-Policy']).toBe(
      'camera=(), geolocation=(self), microphone=(), payment=(), usb=(), browsing-topics=()',
    );
    expect(APP_SECURITY_HEADERS['Permissions-Policy']).not.toContain('camera=(self)');
  });

  it('pins default-src none for the server-rendered pages and the stats page', () => {
    for (const set of [PAGE_SECURITY_HEADERS, STATS_SECURITY_HEADERS]) {
      expect(set['Content-Security-Policy']).toBe(
        "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      );
      expect(set['X-Content-Type-Options']).toBe('nosniff');
      expect(set['Referrer-Policy']).toBe('strict-origin-when-cross-origin');
      expect(set['Strict-Transport-Security']).toBe('max-age=31536000');
    }
    expect(PAGE_SECURITY_HEADERS['Permissions-Policy']).toBe(
      'camera=(), geolocation=(), microphone=(), payment=(), usb=(), browsing-topics=()',
    );
    expect(STATS_SECURITY_HEADERS['X-Robots-Tag']).toBe('noindex');
    expect(STATS_SECURITY_HEADERS['Cache-Control']).toBe('no-store');
    expect(PAGE_SECURITY_HEADERS['Cache-Control']).toBeUndefined(); // /open/ keeps its own s-maxage
  });

  it('has no same-origin-frame set for the screen-era pages; sameOriginFramed widens only frame-ancestors and X-Frame-Options', () => {
    expect(Object.keys(securityHeaders)).not.toContain('HITNO_SECURITY_HEADERS');
    expect(PAGE_SECURITY_HEADERS['X-Frame-Options']).toBe('DENY');
    expect(sameOriginFramed(APP_SECURITY_HEADERS)).toEqual({
      ...APP_SECURITY_HEADERS,
      'Content-Security-Policy': APP_CSP.replace("frame-ancestors 'none'", "frame-ancestors 'self'"),
      'X-Frame-Options': 'SAMEORIGIN',
    });
  });

  it('keeps data responses framing-proof and sniff-proof without touching CORS', () => {
    expect(DATA_SECURITY_HEADERS['Content-Security-Policy']).toBe("default-src 'none'; frame-ancestors 'none'");
    expect(DATA_SECURITY_HEADERS['X-Content-Type-Options']).toBe('nosniff');
    expect(DATA_SECURITY_HEADERS['Access-Control-Allow-Origin']).toBeUndefined();
  });
});

describe('app/public/_headers agrees with the Worker', () => {
  const rules = parseHeadersFile(HEADERS_FILE);

  it('declares the site-wide set, the same-origin statistics frames, the service worker and the fonts, in that order', () => {
    expect(rules.map((rule) => rule.pattern)).toEqual(['/*', '/statistika/*', '/sw.js', '/fonts/*']);
  });

  it('gives every static page exactly APP_SECURITY_HEADERS', () => {
    for (const path of ['/izvori/', '/privatnost/', '/pristupacnost/', '/prijava/', '/snimka/', '/dev/', '/o-aplikaciji/', '/assets/app.js']) {
      expect(effectiveHeaders(rules, path), path).toEqual(APP_SECURITY_HEADERS);
    }
  });

  it('lets this origin frame static /statistika/ and leaves the home asset fail-closed before the Worker', () => {
    const framed = sameOriginFramed(APP_SECURITY_HEADERS);
    for (const path of ['/statistika/', '/statistika/index.html']) {
      expect(effectiveHeaders(rules, path), path).toEqual(framed);
    }
    for (const path of ['/', '/d/', '/s/', '/kiosk/', '/hitno']) {
      expect(effectiveHeaders(rules, path)['X-Frame-Options'], path).toBe('DENY');
    }
  });

  it('serves /sw.js no-cache, so an update is seen on the next check', () => {
    expect(effectiveHeaders(rules, '/sw.js')).toEqual({ ...APP_SECURITY_HEADERS, 'Cache-Control': 'no-cache' });
  });

  it('gives the vendored fonts a cache life of their own', () => {
    // The vendored Manrope files are not content-hashed, so the asset layer's default (max-age=0, must-revalidate)
    // revalidated them on every warm open and the place painted once in the metric fallback before the 304s
    // landed (round 5, phone finding B2). A week fresh, a month served while revalidating; the files change only
    // with a rename.
    expect(effectiveHeaders(rules, '/fonts/manrope.woff2')).toEqual({
      ...APP_SECURITY_HEADERS,
      'Cache-Control': 'public, max-age=604800, stale-while-revalidate=2592000',
    });
  });
});

describe('HTML leaves the origin with no-transform, so the edge does not rewrite it', () => {
  const html = (cache: string | null) => {
    const headers: Record<string, string> = { 'content-type': 'text/html; charset=utf-8' };
    if (cache) headers['cache-control'] = cache;
    return new Response('<!doctype html>', { headers });
  };
  it('appends no-transform to an existing cache-control and adds it where none is set', () => {
    expect(withoutEdgeTransforms(html('public, max-age=0, must-revalidate')).headers.get('cache-control')).toBe('public, max-age=0, must-revalidate, no-transform');
    expect(withoutEdgeTransforms(html(null)).headers.get('cache-control')).toBe('no-transform');
    expect(withoutEdgeTransforms(html('public, no-transform')).headers.get('cache-control')).toBe('public, no-transform');
  });
  it('leaves non-HTML responses alone', () => {
    const json = new Response('{}', { headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=60' } });
    expect(withoutEdgeTransforms(json).headers.get('cache-control')).toBe('public, max-age=60');
  });
});

