import { expect, it } from 'vitest';
import { acquisitionSource, storedAcquisitionEnabled } from '../../worker/twin/acquisition-source';

it('falls closed on invalid production source and preserves the isolated fixture seam', () => {
  expect(acquisitionSource({ APP_ENV: 'production' })).toBe('off');
  expect(acquisitionSource({ APP_ENV: 'production', ZET_ACQUISITION_SOURCE: 'old-raw-relay' })).toBe('off');
  expect(acquisitionSource({ APP_ENV: 'test', ZET_ACQUISITION_SOURCE: 'direct-zet' })).toBe('fixture');
  expect(acquisitionSource({ APP_ENV: 'production', ZET_ACQUISITION_SOURCE: 'direct-zet' })).toBe('direct-zet');
});

it('never restores a relay, fixture or generic grant as production direct permission', () => {
  for (const value of [null, 'off', 'on', 'on:old-raw-relay', 'on:fixture']) {
    expect(storedAcquisitionEnabled(value, 'direct-zet')).toBe(false);
  }
  expect(storedAcquisitionEnabled('on:direct-zet', 'direct-zet')).toBe(true);
  expect(storedAcquisitionEnabled('on', 'fixture')).toBe(true);
  expect(storedAcquisitionEnabled('on:off', 'off')).toBe(false);
});
