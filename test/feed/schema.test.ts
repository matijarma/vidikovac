import { describe, expect, it } from 'vitest';
import { DATA_KEYS } from '../../worker/feed/schema';
import { zetRtFixture } from './zet-rt-fixture';

describe('the vehicle data vocabulary', () => {
  it('excludes raw ZET bearing and admits the twin’s ordering leader', () => {
    expect(DATA_KEYS.vehicle).not.toContain('bearing');
    expect(DATA_KEYS.vehicle).toContain('behind');
  });

  it('only publishes allowed keys when the twin reads the real ZET fixture', () => {
    const { items } = zetRtFixture();
    const vehicles = items.filter(item => item.id.startsWith('vehicle:'));
    expect(vehicles.length).toBeGreaterThan(0);
    for (const item of vehicles) {
      expect(item.data).not.toHaveProperty('bearing');
    }
    for (const item of items) {
      for (const key of Object.keys(item.data ?? {})) {
        expect(DATA_KEYS[item.kind], `${item.kind} item ${item.id} emitted "${key}"`).toContain(key);
      }
    }
  });
});
