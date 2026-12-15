import type { AssetStore } from './providers.ts';

export async function storedObjectBytes(
  store: Pick<AssetStore, 'get'>,
  storedLeaf: string,
  byteLength?: number,
): Promise<Uint8Array> {
  const stored = await store.get(
    storedLeaf,
    byteLength === undefined ? undefined : { range: { start: 0, end: byteLength - 1 } },
  );
  if (!stored.ok)
    throw new Error(`the stored file ${storedLeaf} could not be read: ${stored.reason}`);
  return new Uint8Array(await new Response(stored.stream).arrayBuffer());
}
