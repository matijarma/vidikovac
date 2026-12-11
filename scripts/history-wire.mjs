// Download one NEW history object byte-for-byte. Node https does not decode
// Content-Encoding; fetch() and the generated cf command may decode it.
import { get } from 'node:https';
import { createHash } from 'node:crypto';
import { createWriteStream, openSync, unlinkSync } from 'node:fs';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

/** @param {{account:string,key:string,size:number,sha256:string,token:string,out:string,request?:typeof get}} opts */
export async function downloadHistoryWire({ account, key, size, sha256, token, out, request = get }) {
  if (!/^[a-f0-9]{32}$/.test(account) || !/^private\/history\/\d{4}-\d{2}-\d{2}\.jsonl\.gz$/.test(key)) throw new Error('invalid history object identity');
  if (!Number.isSafeInteger(size) || size < 2 || size > 256 * 1024 * 1024 || !/^[a-f0-9]{64}$/.test(sha256)) throw new Error('invalid stored history size or SHA-256');
  if (typeof token !== 'string' || !token || /[\s\r\n]/.test(token)) throw new Error('NEW history credential is missing or invalid');
  const url = new URL(`https://api.cloudflare.com/client/v4/accounts/${account}/r2/buckets/kajima-recordings/objects/${encodeURIComponent(key)}`);
  const signal = AbortSignal.timeout(45_000);
  const response = await new Promise((resolve, reject) => {
    request(url, { signal, headers: { authorization: `Bearer ${token}`, 'accept-encoding': 'gzip', 'user-agent': 'archive-mirror/1.0' } }, resolve).once('error', reject);
  });
  const length = response.headers['content-length'];
  if (response.statusCode !== 200 || (length !== undefined && Number(length) !== size)) {
    response.destroy();
    throw new Error(`history wire GET rejected (HTTP ${response.statusCode ?? 'unknown'} or wrong length); no redirects followed`);
  }
  let bytes = 0;
  const magic = [];
  const digest = createHash('sha256');
  const bounded = new Transform({ transform(chunk, _encoding, callback) {
    bytes += chunk.length;
    if (bytes > size) { callback(new Error('history wire body exceeds listed size')); return; }
    for (let i = 0; i < chunk.length && magic.length < 2; i++) magic.push(chunk[i]);
    digest.update(chunk);
    callback(null, chunk);
  } });
  let owned = false;
  try {
    const fd = openSync(out, 'wx', 0o600);
    owned = true;
    await pipeline(response, bounded, createWriteStream(out, { fd }), { signal });
    if (bytes !== size || magic[0] !== 0x1f || magic[1] !== 0x8b || digest.digest('hex') !== sha256) {
      throw new Error('history wire size, gzip magic or SHA-256 differs from listing');
    }
  } catch (error) {
    response.destroy();
    if (owned) unlinkSync(out);
    throw error;
  }
}
