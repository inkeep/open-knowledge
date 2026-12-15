import type { AssetByteSource } from './asset-serve-layer.ts';

export function withTimeout<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const guard = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([work, guard]).finally(() => clearTimeout(timer)) as Promise<T>;
}

export function sourceReturning(
  byteLength: number,
  stream: ReadableStream<Uint8Array>,
): AssetByteSource {
  return {
    head: async () => ({ byteLength }),
    get: async () => ({ ok: true, stream, byteLength, path: 'movie.bin', mtimeMs: 0 }),
  };
}
