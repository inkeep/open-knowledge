import { createHash, randomUUID } from 'node:crypto';
import type { RestartableAssetSource } from '../../providers.ts';

const ASSET_CONTENT_TYPE = 'image/png';

export function conformanceAssetDir(): string {
  return `conformance-assets-${randomUUID()}`;
}

export function assetBytes(marker: string, size = 256): Uint8Array {
  const bytes = new Uint8Array(size);
  for (let index = 0; index < size; index++) {
    bytes[index] = (marker.charCodeAt(index % marker.length) + index) % 256;
  }
  return bytes;
}

const PNG_HEADER = [
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
];

export function pngAssetBytes(seed: number, size = 1024): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(size);
  bytes.set(PNG_HEADER);
  for (let index = PNG_HEADER.length; index < size; index++) {
    bytes[index] = (index * 31 + seed) % 251;
  }
  return bytes;
}

export function sha256Of(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function restartableSource(bytes: Uint8Array): RestartableAssetSource {
  return {
    kind: 'restartable',
    byteLength: bytes.byteLength,
    contentType: ASSET_CONTENT_TYPE,
    sha256: sha256Of(bytes),
    openStream: () =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      }),
  };
}

export function refusalOf(result: { readonly ok: boolean; readonly reason?: string }): string {
  return result.ok ? 'ok' : `refusal "${result.reason}"`;
}
