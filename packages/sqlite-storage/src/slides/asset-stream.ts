import { Buffer } from 'node:buffer';
import { type AssetHead, getLogger } from '@inkeep/openknowledge-server/storage-runtime';
import { assetStoredLeafOf } from '../registry/asset-records.ts';
import { imageUnavailable, type SlideAssetPlan } from './assets.ts';

export type SlideAssetOpenFailure = 'missing' | 'storage' | 'deadline';

export type SlideAssetOpened =
  | { readonly ok: true; readonly stream: ReadableStream<Uint8Array>; readonly byteLength: number }
  | { readonly ok: false; readonly reason: SlideAssetOpenFailure };

export interface SlideAssetBytes {
  head(leaf: string): Promise<AssetHead | null>;
  open(leaf: string): Promise<SlideAssetOpened>;
}

export interface StreamedSlideAsset {
  readonly leaf: string;
  readonly byteLength: number;
}

export type StreamedSnapshotPart = string | StreamedSlideAsset;

type StreamEnd = SlideAssetOpenFailure | 'short' | 'long' | 'cancelled';

export const SNAPSHOT_CHUNK_CHARS = 65_536;
const SLICE_BYTES = (SNAPSHOT_CHUNK_CHARS / 4) * 3;

const log = getLogger('sqlite-storage:slide-source');

class SlideAssetStreamEnded extends Error {
  readonly reason: StreamEnd;
  constructor(reason: StreamEnd) {
    super('A slide image could not be sent in full');
    this.name = 'SlideAssetStreamEnded';
    this.reason = reason;
  }
}

export async function preflightSlideAssets(
  { assets }: SlideAssetPlan,
  bytes: SlideAssetBytes,
): Promise<void> {
  for (const { record } of assets) {
    const head = await bytes.head(assetStoredLeafOf(record));
    if (head?.byteLength !== record.byteLength) throw imageUnavailable();
  }
}

interface ReadingAsset {
  readonly byteLength: number;
  readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  counted: number;
  unsent: Uint8Array;
}

function base64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
}

function joined(head: Uint8Array, tail: Uint8Array): Uint8Array {
  if (head.byteLength === 0) return tail;
  const bytes = new Uint8Array(head.byteLength + tail.byteLength);
  bytes.set(head);
  bytes.set(tail, head.byteLength);
  return bytes;
}

function discard(reader: ReadableStreamDefaultReader<Uint8Array>, reason?: unknown): Promise<void> {
  return reader.cancel(reason).catch(() => undefined);
}

export function streamedSnapshotBody(
  parts: StreamedSnapshotPart[],
  bytes: SlideAssetBytes,
  brainId: string,
): ReadableStream<Uint8Array<ArrayBuffer>> {
  const encoder = new TextEncoder();
  let reading: ReadingAsset | undefined;
  let cancelled = false;

  const open = async ({ leaf, byteLength }: StreamedSlideAsset): Promise<ReadingAsset> => {
    const opened = await bytes.open(leaf);
    if (!opened.ok) throw new SlideAssetStreamEnded(opened.reason);
    const reader = opened.stream.getReader();
    if (opened.byteLength !== byteLength) {
      void discard(reader);
      throw new SlideAssetStreamEnded(opened.byteLength < byteLength ? 'short' : 'long');
    }
    return { byteLength, reader, counted: 0, unsent: new Uint8Array(0) };
  };

  const encodeNext = async (asset: ReadingAsset): Promise<string | undefined> => {
    if (asset.unsent.byteLength >= 3) {
      const size = Math.min(asset.unsent.byteLength - (asset.unsent.byteLength % 3), SLICE_BYTES);
      const text = base64(asset.unsent.subarray(0, size));
      asset.unsent = asset.unsent.subarray(size);
      return text;
    }
    const chunk = await asset.reader.read();
    if (cancelled) return undefined;
    if (chunk.done) {
      if (asset.counted !== asset.byteLength) throw new SlideAssetStreamEnded('short');
      reading = undefined;
      return `${base64(asset.unsent)}"}`;
    }
    asset.counted += chunk.value.byteLength;
    if (asset.counted > asset.byteLength) throw new SlideAssetStreamEnded('long');
    asset.unsent = joined(asset.unsent, chunk.value);
    return undefined;
  };

  const next = async (): Promise<string | undefined> => {
    while (!cancelled) {
      if (reading) {
        const text = await encodeNext(reading);
        if (text !== undefined) return text;
        continue;
      }
      const part = parts.shift();
      if (part === undefined || typeof part === 'string') return part;
      const opened = await open(part);
      if (cancelled) {
        void discard(opened.reader);
        return undefined;
      }
      reading = opened;
    }
    return undefined;
  };

  const end = (reason: StreamEnd) => {
    const active = reading;
    reading = undefined;
    parts.length = 0;
    const attributes = { event: 'slide-source.images-ended', reason, brainId };
    if (reason === 'cancelled') log.info(attributes, 'A slide source reader stopped reading');
    else log.warn(attributes, 'A slide source body ended before its images were complete');
    return active;
  };

  return new ReadableStream<Uint8Array<ArrayBuffer>>(
    {
      async pull(controller) {
        try {
          const text = await next();
          if (cancelled) return;
          if (text === undefined) controller.close();
          else controller.enqueue(encoder.encode(text));
        } catch (error) {
          if (cancelled) return;
          const active = end(error instanceof SlideAssetStreamEnded ? error.reason : 'storage');
          if (active) void discard(active.reader, error);
          controller.error(new Error('Slide image stream failed', { cause: error }));
        }
      },
      async cancel(reason) {
        cancelled = true;
        const active = end('cancelled');
        if (active) await discard(active.reader, reason);
      },
    },
    { highWaterMark: 0 },
  );
}
