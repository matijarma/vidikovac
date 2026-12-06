import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ModuleSnapshot } from '../../worker/feed/schema';
import { decodeFeed } from '../../worker/twin/feed-decode';
import { emptyState } from '../../worker/twin/state';
import { runTick } from '../../worker/twin/tick';
import { ZET_RT_ATTRIBUTION } from '../../worker/twin/zet-rt';

export function zetRtFixture(): ModuleSnapshot {
  const feed = decodeFeed(new Uint8Array(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../fixtures/zet-rt.pb'))));
  const nowMs = (feed.headerTs! + 2) * 1000;
  const { payload } = runTick({ state: emptyState(), feed, nowMs, joins: new Map(), routes: {}, engine: null, validUntilMs: nowMs + 10_000 });
  const module = 'zet-rt';
  const tier = 'session';
  return {
    module,
    tier,
    status: 'live',
    fetchedAt: new Date(nowMs).toISOString(),
    sourceUpdatedAt: payload.sourceUpdatedAt,
    validUntil: payload.validUntil,
    sources: payload.sources,
    attribution: ZET_RT_ATTRIBUTION,
    items: payload.items.map(item => ({ ...item, module, tier })),
  };
}
