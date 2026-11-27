// Node-side pin used before either freeze or replay may access raw evidence.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const hashes = {
  'zet-network.json': 'networkSha256',
  'zet-trips.json': 'tripsSha256',
  'zet-expect.json': 'expectSha256',
  'zet-crossings.json': 'crossingsSha256',
  'zet-observation-timetable.json': 'observationTimetableSha256',
};
/** @param {Uint8Array} bytes */
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
/** @param {string} directory */
export function readReplayRelease(directory, sealed = false) {
  const descriptor = readFileSync(join(directory, 'transit-release.json'));
  const manifest = JSON.parse(descriptor);
  /** @type {Record<string, Buffer>} */
  const assets = {};
  for (const [file, key] of Object.entries(hashes)) {
    const bytes = readFileSync(sealed ? join(directory, file) : join(directory, 'artefacts', file));
    if (hash(bytes) !== manifest.motion?.[key]) throw new Error('replay-release-asset-mismatch:' + file);
    assets[file] = bytes;
  }
  const pin = {
    releaseId: manifest.releaseId, sourceZipSha256: manifest.sourceZipSha256,
    descriptorSha256: hash(descriptor), ...manifest.motion,
  };
  return { descriptor, assets, pin };
}
