// The twin's feed address (worker/twin/poll.ts upstreamUrl): ZET's live feed everywhere, except a test Worker with
// ZET_RT_URL set, which polls the local replay server (scripts/replay-server.mjs) and never live ZET.
import { describe, expect, it } from 'vitest';
import { ZET_RT_URL } from '../../worker/feed/modules/zet-rt';
import { upstreamUrl } from '../../worker/twin/poll';

const REPLAY = 'http://127.0.0.1:18726/gtfs-rt-protobuf';

describe('upstreamUrl', () => {
  it('polls ZET in production, whatever ZET_RT_URL says', () => {
    expect(upstreamUrl(undefined, ZET_RT_URL)).toBe('https://www.zet.hr/gtfs-rt-protobuf');
    expect(upstreamUrl({}, ZET_RT_URL)).toBe(ZET_RT_URL);
    expect(upstreamUrl({ ZET_RT_URL: REPLAY }, ZET_RT_URL)).toBe(ZET_RT_URL);
    expect(upstreamUrl({ APP_ENV: 'production', ZET_RT_URL: REPLAY }, ZET_RT_URL)).toBe(ZET_RT_URL);
  });

  it('polls the replay server under APP_ENV=test with ZET_RT_URL set', () => {
    expect(upstreamUrl({ APP_ENV: 'test', ZET_RT_URL: REPLAY }, ZET_RT_URL)).toBe(REPLAY);
    expect(upstreamUrl({ APP_ENV: 'test', ZET_RT_URL: ` ${REPLAY} ` }, ZET_RT_URL)).toBe(REPLAY);
  });

  it('keeps ZET under APP_ENV=test without a replay address', () => {
    expect(upstreamUrl({ APP_ENV: 'test' }, ZET_RT_URL)).toBe(ZET_RT_URL);
    expect(upstreamUrl({ APP_ENV: 'test', ZET_RT_URL: '  ' }, ZET_RT_URL)).toBe(ZET_RT_URL);
  });
});
