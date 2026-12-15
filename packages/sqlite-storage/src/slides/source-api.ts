import { createHash } from 'node:crypto';
import type { SlidePreviewSource } from '@inkeep/openknowledge-core/slides-preview';
import { ifNoneMatchMatches } from '@inkeep/openknowledge-server/asset-serving';
import type { SlideSourceReader } from '@inkeep/openknowledge-server/brain-public-api';
import { isSystemDoc } from '@inkeep/openknowledge-server/storage-runtime';
import { readCommittedSlideHead, type SlideSourceOptions } from './source.ts';

const SNAPSHOT_CHUNK_CHARS = 65_536;

function* snapshotParts(
  head: Omit<SlidePreviewSource, 'assets'>,
  assets: SlidePreviewSource['assets'],
  tail: Record<string, unknown>,
): Generator<string> {
  yield `{"source":${JSON.stringify(head).slice(0, -1)},"assets":[`;
  for (const [index, { base64, ...asset }] of assets.entries()) {
    yield `${index === 0 ? '' : ','}${JSON.stringify(asset).slice(0, -1)},"base64":"`;
    for (let at = 0; at < base64.length; at += SNAPSHOT_CHUNK_CHARS)
      yield base64.slice(at, at + SNAPSHOT_CHUNK_CHARS);
    yield '"}';
  }
  yield `]},${JSON.stringify(tail).slice(1)}`;
}

function snapshotBody(
  head: Omit<SlidePreviewSource, 'assets'>,
  assets: SlidePreviewSource['assets'],
  tail: Record<string, unknown>,
): ReadableStream<Uint8Array<ArrayBuffer>> {
  const encoder = new TextEncoder();
  const parts = snapshotParts(head, assets, tail);
  return new ReadableStream({
    pull(controller) {
      const next = parts.next();
      if (next.done) controller.close();
      else controller.enqueue(encoder.encode(next.value));
    },
  });
}

interface SourceRevision {
  epoch: string;
  seq: number;
  name: string;
  references: string[];
}

export class SlideSourceApi implements SlideSourceReader {
  private readonly options: SlideSourceOptions;
  private readonly revisions = new Map<string, SourceRevision>();

  constructor(options: SlideSourceOptions) {
    this.options = options;
  }
  private remember(docId: string, revision: SourceRevision): void {
    if (!this.revisions.has(docId) && this.revisions.size >= 32) {
      const oldest = this.revisions.keys().next().value;
      if (oldest) this.revisions.delete(oldest);
    }
    this.revisions.set(docId, revision);
  }

  private etag(subject: string, docId: string, revision: SourceRevision, assets: string): string {
    return `"${createHash('sha256')
      .update(
        JSON.stringify([
          subject,
          this.options.brainId,
          docId,
          revision.epoch,
          revision.seq,
          revision.name,
          assets,
        ]),
      )
      .digest('hex')}"`;
  }

  async read({
    documentId,
    subject,
    ifNoneMatch,
    assetTag: heldAssets,
  }: Parameters<SlideSourceReader['read']>[0]): ReturnType<SlideSourceReader['read']> {
    const { docRegistry, collaborationPersistence } = this.options.storage;
    const { readAssets } = this.options;
    const unchanged = (etag: string) => ifNoneMatchMatches(ifNoneMatch ?? null, etag);
    const name = docRegistry.pathForId(documentId);
    if (!name || isSystemDoc(name)) return;
    const cached = this.revisions.get(documentId);
    const stat = await collaborationPersistence.statStoredHeads?.([name]);
    const version = stat?.get(name)?.version;
    if (
      cached &&
      version &&
      cached.name === name &&
      docRegistry.lookupForLoad(name)?.epoch === version.epoch &&
      cached.epoch === version.epoch &&
      cached.seq === version.seq
    ) {
      const plan = readAssets.plan(cached.references, name);
      const etag = this.etag(subject, documentId, cached, plan.fingerprint);
      if (unchanged(etag)) return { etag };
    }
    const head = await readCommittedSlideHead(this.options, documentId);
    if (!head) return;
    const revision = {
      name: head.name,
      epoch: head.epoch,
      seq: head.seq,
      references: readAssets.references(head.content),
    };
    const plan = readAssets.plan(revision.references, head.name);
    const etag = this.etag(subject, documentId, revision, plan.fingerprint);
    if (unchanged(etag)) {
      this.remember(documentId, revision);
      return { etag };
    }
    const assetTag = createHash('sha256').update(plan.fingerprint).digest('hex');
    const assetsReused = heldAssets === assetTag;
    const assets = assetsReused ? [] : await readAssets.readPlan(plan);
    const after = docRegistry.lookupForLoad(head.name);
    if (!after || after.id !== documentId || after.epoch !== head.epoch) return;
    this.remember(documentId, revision);
    return {
      etag,
      body: snapshotBody(head, assets, {
        subject,
        assetTag,
        ...(assetsReused ? { assetsReused } : {}),
      }),
    };
  }
}
