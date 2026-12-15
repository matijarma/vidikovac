import { expect, it, vi } from 'vitest';
import { createAirDetailsCache } from '../../app/src/city/air-details';

const FIRST = '2026-09-11T12:00:00Z';
const SECOND = '2026-09-11T12:30:00Z';
const answer = (value: number | null, observedAt?: string) => Response.json({ pollutants: [{ name: 'PM10', value, index: null, ...(observedAt ? { observedAt } : {}) }] });
function deferredResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((done) => { resolve = done; });
  return { resolve, promise };
}

it('coalesces one observation, invalidates immediately, and ignores a late older answer', async () => {
  const old = deferredResponse();
  const latest = deferredResponse();
  const fetcher = vi.fn<typeof fetch>().mockReturnValueOnce(old.promise).mockReturnValueOnce(latest.promise);
  let clock = 1000;
  const cache = createAirDetailsCache({ fetcher, now: () => clock });
  const obsolete = vi.fn();
  const first = vi.fn();
  const second = vi.fn();
  cache.ensure('1', FIRST, obsolete);
  cache.ensure('1', FIRST, obsolete);
  expect(fetcher).toHaveBeenCalledTimes(1);
  cache.ensure('1', SECOND, first);
  cache.ensure('1', SECOND, second);
  expect(cache.get('1', FIRST)).toBeUndefined();
  expect(cache.get('1', SECOND)?.status).toBe('loading');
  expect(fetcher).toHaveBeenCalledTimes(2);
  clock = 2000;
  latest.resolve(answer(41, SECOND));
  await vi.waitFor(() => expect(cache.get('1', SECOND)).toMatchObject({
    observationId: SECOND, fetchedAt: 2000, status: 'ready', data: { pollutants: [{ name: 'PM10', value: 41, observedAt: SECOND }] },
  }));
  old.resolve(answer(9, FIRST));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(cache.get('1', SECOND)).toMatchObject({ data: { pollutants: [{ value: 41 }] } });
  expect(obsolete).not.toHaveBeenCalled();
  expect(first).toHaveBeenCalledTimes(1);
  expect(second).toHaveBeenCalledTimes(1);
  cache.destroy();
});

it('refreshes the same observation five minutes after a successful fetch, not on every render', async () => {
  const fetcher = vi.fn<typeof fetch>().mockImplementationOnce(async () => answer(10)).mockImplementationOnce(async () => answer(20));
  let clock = 500;
  const cache = createAirDetailsCache({ fetcher, now: () => clock });
  cache.ensure('1', FIRST);
  await vi.waitFor(() => expect(cache.get('1', FIRST)?.status).toBe('ready'));
  clock = 300_499;
  cache.ensure('1', FIRST);
  expect(fetcher).toHaveBeenCalledTimes(1);
  clock += 1;
  cache.ensure('1', FIRST);
  await vi.waitFor(() => expect(cache.get('1', FIRST)).toMatchObject({ data: { pollutants: [{ value: 20 }] } }));
  expect(fetcher).toHaveBeenCalledTimes(2);
  cache.destroy();
});

it.each(['automatic', 'explicit'])('recovers from refusal by %s retry', async (method) => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 503 })).mockImplementationOnce(async () => answer(null));
  let clock = 500;
  const cache = createAirDetailsCache({ fetcher, now: () => clock });
  const change = vi.fn();
  cache.ensure('1', FIRST, change);
  await vi.waitFor(() => expect(cache.get('1', FIRST)).toMatchObject({ status: 'unavailable', fetchedAt: null }));
  clock = 30_499;
  cache.ensure('1', FIRST, change);
  expect(fetcher).toHaveBeenCalledTimes(1);
  if (method === 'explicit') cache.retry('1', FIRST);
  else { clock += 1; cache.ensure('1', FIRST, change); }
  await vi.waitFor(() => expect(cache.get('1', FIRST)).toMatchObject({ status: 'ready', data: { pollutants: [{ value: null }] } }));
  expect(change).toHaveBeenCalledTimes(2);
  cache.destroy();
});

it('rejects malformed responses without turning them into empty concentrations', async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ pollutants: [{ name: 'PM10', value: '31', index: null }] }));
  const cache = createAirDetailsCache({ fetcher });
  cache.ensure('1', FIRST);
  await vi.waitFor(() => expect(cache.get('1', FIRST)).toMatchObject({ status: 'unavailable' }));
  cache.destroy();
});

it('keeps stations separate, bounds the cache, and aborts pending work on destroy', async () => {
  const pending = deferredResponse();
  let signal: AbortSignal | null | undefined;
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const station = new URL(String(input), 'https://example.test').searchParams.get('station');
    if (station === '99') { signal = init?.signal; return pending.promise; }
    return answer(Number(station));
  });
  const cache = createAirDetailsCache({ fetcher });
  cache.ensure('1', FIRST);
  cache.ensure('2', FIRST);
  await vi.waitFor(() => {
    expect(cache.get('1', FIRST)).toMatchObject({ data: { pollutants: [{ value: 1 }] } });
    expect(cache.get('2', FIRST)).toMatchObject({ data: { pollutants: [{ value: 2 }] } });
  });
  for (let i = 3; i <= 32; i++) cache.ensure(String(i), FIRST);
  expect(cache.get('1', FIRST)).toBeUndefined();
  const change = vi.fn();
  cache.ensure('99', FIRST, change);
  cache.destroy();
  expect(signal?.aborted).toBe(true);
  pending.resolve(answer(99));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(change).not.toHaveBeenCalled();
  expect(cache.get('99', FIRST)).toBeUndefined();
  cache.ensure('100', FIRST);
  expect(fetcher).toHaveBeenCalledTimes(33);
});
