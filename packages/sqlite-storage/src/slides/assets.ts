import { Buffer } from 'node:buffer';
import {
  SLIDE_ASSET_LIMITS,
  SLIDE_IMAGE_EXTENSIONS,
  SLIDE_IMAGE_MEDIA_TYPES,
  SlideImageReferenceError,
  type SlidePreviewDiagnostic,
  SlidePreviewError,
  type SlidePreviewSource,
  slideImageReferences,
} from '@inkeep/openknowledge-core/slides-preview';
import { resolveAssetBrainPath } from '@inkeep/openknowledge-core/utils/link-targets';
import {
  AssetReadEndedEarlyError,
  type AssetStore,
} from '@inkeep/openknowledge-server/storage-runtime';
import { type AssetRecords, assetStoredLeafOf } from '../registry/asset-records.ts';

interface ResolvedAsset {
  record: NonNullable<ReturnType<AssetRecords['resolveAssetPath']>>;
  references: string[];
  extension: string;
  mediaType: SlidePreviewSource['assets'][number]['mediaType'];
}
export interface SlideAssetPlan {
  assets: ResolvedAsset[];
  fingerprint: string;
}

const SLIDE_ASSET_CACHE_ENCODED_BYTES = SLIDE_ASSET_LIMITS.totalBytes;

function refusal(
  diagnostic: SlidePreviewDiagnostic & { code: 'asset' | 'limit' },
  message: string,
): SlidePreviewError {
  const error = new SlidePreviewError(diagnostic, false);
  error.message = message;
  return error;
}

export function imageUnavailable(): SlidePreviewError {
  return refusal({ code: 'asset', clearedBy: 'image' }, 'Slide image unavailable');
}

export function slideAssetEntry({
  record,
  extension,
  mediaType,
  references,
}: ResolvedAsset): Omit<SlidePreviewSource['assets'][number], 'base64'> {
  return { path: `/assets/${record.assetId}.${extension}`, references, mediaType };
}

async function drainAsset(
  stream: ReadableStream<Uint8Array>,
  byteLength: number,
): Promise<{ chunks: Uint8Array[]; size: number }> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > byteLength)
        throw refusal({ code: 'limit', clearedBy: 'image' }, 'Slide asset limit exceeded');
      chunks.push(chunk.value);
    }
  } finally {
    await reader.cancel();
  }
  return { chunks, size };
}

export function createSlideAssetReader(records: AssetRecords, store: AssetStore) {
  const cached = new Map<string, string>();
  const reading = new Map<string, Promise<string>>();
  let cacheBytes = 0;
  const load = async (record: ResolvedAsset['record'], key: string): Promise<string> => {
    const read = await store.get(assetStoredLeafOf(record));
    if (!read.ok && read.reason === 'storage-error') throw new Error('Slide asset storage failed');
    if (!read.ok || read.byteLength !== record.byteLength) throw imageUnavailable();
    const drained = await drainAsset(read.stream, record.byteLength).catch((error: unknown) => {
      if (error instanceof AssetReadEndedEarlyError) return undefined;
      throw error;
    });
    if (drained?.size !== record.byteLength) throw imageUnavailable();
    const base64 = Buffer.concat(drained.chunks, drained.size).toString('base64');
    while (cacheBytes + base64.length > SLIDE_ASSET_CACHE_ENCODED_BYTES) {
      const oldest = cached.keys().next().value;
      if (oldest === undefined) break;
      cacheBytes -= cached.get(oldest)?.length ?? 0;
      cached.delete(oldest);
    }
    cached.set(key, base64);
    cacheBytes += base64.length;
    return base64;
  };
  const plan = (references: readonly string[], name: string): SlideAssetPlan => {
    if (references.length > SLIDE_ASSET_LIMITS.count)
      throw refusal({ code: 'limit' }, 'Too many slide assets');
    const assets = new Map<string, ResolvedAsset>();
    let total = 0;
    for (const href of references) {
      const path = resolveAssetBrainPath(href, name, { literal: false });
      if (!path) throw refusal({ code: 'asset' }, 'Slide images must belong to the brain');
      const record = records.resolveAssetPath(path);
      if (!record) throw imageUnavailable();
      const extension = record.ext.replace(/^\./, '');
      if (!SLIDE_IMAGE_EXTENSIONS.some((admitted) => admitted === extension))
        throw refusal({ code: 'asset' }, 'Unsupported slide image');
      const mediaType = SLIDE_IMAGE_MEDIA_TYPES.find((admitted) => admitted === record.contentType);
      if (!mediaType) throw refusal({ code: 'asset' }, 'Unsupported image media type');
      if (record.byteLength > SLIDE_ASSET_LIMITS.bytes)
        throw refusal(
          { code: 'limit', clearedBy: 'image' },
          'Slide image exceeds the per-image limit',
        );
      const existing = assets.get(record.assetId);
      if (existing) {
        existing.references.push(href);
        continue;
      }
      total += record.byteLength;
      if (total > SLIDE_ASSET_LIMITS.totalBytes)
        throw refusal({ code: 'limit', clearedBy: 'image' }, 'Slide asset limit exceeded');
      assets.set(record.assetId, { record, extension, mediaType, references: [href] });
    }
    const resolved = [...assets.values()];
    return {
      assets: resolved,
      fingerprint: JSON.stringify(
        resolved.map(({ record, extension, mediaType, references }) => [
          record.assetId,
          assetStoredLeafOf(record),
          record.sha256,
          record.byteLength,
          extension,
          mediaType,
          references,
        ]),
      ),
    };
  };
  const readPlan = async ({ assets }: SlideAssetPlan): Promise<SlidePreviewSource['assets']> => {
    const result: SlidePreviewSource['assets'] = [];
    for (const asset of assets) {
      const { record } = asset;
      const key = JSON.stringify([assetStoredLeafOf(record), record.sha256, record.byteLength]);
      let base64 = cached.get(key);
      if (base64 === undefined) {
        let pending = reading.get(key);
        if (!pending) {
          pending = load(record, key).finally(() => reading.delete(key));
          reading.set(key, pending);
        }
        base64 = await pending;
      }
      result.push({ ...slideAssetEntry(asset), base64 });
    }
    return result;
  };
  const references = (content: string): string[] => {
    try {
      return [...new Set(slideImageReferences(content).map((image) => image.href))];
    } catch (error) {
      if (error instanceof SlideImageReferenceError)
        throw refusal({ code: 'asset' }, 'Slide image reference is unavailable');
      throw error;
    }
  };
  const read = async (content: string, name: string) => readPlan(plan(references(content), name));
  return Object.assign(read, { references, plan, readPlan });
}
export type SlideAssetReader = ReturnType<typeof createSlideAssetReader>;
