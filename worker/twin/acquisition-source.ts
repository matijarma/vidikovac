import type { Env } from '../env';

export type ProductionAcquisitionSource = 'old-raw-relay' | 'direct-zet';
export type AcquisitionSource = ProductionAcquisitionSource | 'off' | 'fixture';
const MAX_DIRECT_FRAME_BYTES = 2 * 1024 * 1024;

/** Bound both the declared and streamed size before passing live bytes to the decoder. */
export async function readDirectFrame(response: Response): Promise<Uint8Array<ArrayBuffer>> {
  if (Number(response.headers.get('content-length')) > MAX_DIRECT_FRAME_BYTES) {
    await response.body?.cancel();
    throw new Error('direct frame exceeds byte cap');
  }
  if (!response.body) throw new Error('direct frame body missing');
  let bytes = 0;
  const limited = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      if (bytes > MAX_DIRECT_FRAME_BYTES) throw new Error('direct frame exceeds byte cap');
      controller.enqueue(chunk);
    },
  }));
  return new Uint8Array(await new Response(limited).arrayBuffer());
}

export function acquisitionSource(env: Pick<Env, 'APP_ENV' | 'ZET_ACQUISITION_SOURCE'>): AcquisitionSource {
  if (env.APP_ENV === 'test') return 'fixture';
  const source = env.ZET_ACQUISITION_SOURCE;
  return source === 'old-raw-relay' || source === 'direct-zet' ? source : 'off';
}

/** The old generic grant was never permission to contact ZET from production. */
export function storedAcquisitionEnabled(value: string | null, source: AcquisitionSource): boolean {
  if (source === 'off') return false;
  if (value === 'on') return source === 'fixture' || source === 'old-raw-relay';
  return value === `on:${source}`;
}
