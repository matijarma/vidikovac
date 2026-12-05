// `import bytes from './frame.pb?base64'` (or import.meta.glob with
// `query: '?base64'`) yields the file's bytes as a base64 string. Tests that
// run inside workerd cannot read the host's files, and Vite's own `?raw`
// decodes as UTF-8, which loses binary bytes: the twin's replay tests load
// recorded protobuf frames this way (test/twin/golden-harness.ts).
import { readFileSync } from 'node:fs';
import type { Plugin } from 'vite';

export function base64Fixtures(): Plugin {
  return {
    name: 'kajima-base64-fixtures',
    enforce: 'pre',
    load(id) {
      const at = id.indexOf('?base64');
      if (at < 0) return null;
      return `export default ${JSON.stringify(readFileSync(id.slice(0, at)).toString('base64'))};`;
    },
  };
}
