import { describe, expect, it } from 'vitest';
import {
  SlidePreviewCommandSchema,
  SlidePreviewCopySchema,
  SlidePreviewError,
  SlidePreviewSessionSchema,
  SlidePreviewSourceSchema,
  SlidePreviewStateSchema,
  SlideSourceSnapshotSchema,
  slidePreviewFailure,
  slidePreviewStateError,
} from './slides-preview.ts';

describe('read-only preview contracts', () => {
  it.each([`${'x'.repeat(127)}\ud83d`, 'key\u202e', 'a b', 'https://example.test/key'])(
    'refuses unsafe frontmatter diagnostic tokens: %s',
    (field) => {
      expect(
        SlidePreviewStateSchema.safeParse({
          status: 'rejected',
          requested: { epoch: 'epoch', seq: 1 },
          rendered: 'unknown',
          diagnostic: { code: 'frontmatter', field },
        }).success,
      ).toBe(false);
    },
  );
  it('only accepts a field on a frontmatter refusal', () => {
    expect(
      SlidePreviewStateSchema.safeParse({
        status: 'rejected',
        requested: { epoch: 'epoch', seq: 1 },
        rendered: 'unknown',
        diagnostic: { code: 'syntax', field: 'src' },
      }).success,
    ).toBe(false);
  });
  it.each([
    ['asset', true],
    ['limit', true],
    ['frontmatter', false],
    ['syntax', false],
    ['capacity', false],
    ['runtime', false],
    ['access', false],
    ['toolchain', false],
    ['outdated', false],
  ] as const)('accepts an image change clearing a %s refusal: %s', (code, accepted) => {
    expect(
      SlidePreviewStateSchema.safeParse({
        status: 'rejected',
        requested: { epoch: 'epoch', seq: 1 },
        rendered: 'unknown',
        diagnostic: { code, clearedBy: 'image' },
      }).success,
    ).toBe(accepted);
  });
  it('strips additive Worker fields at every snapshot object without weakening local sources', () => {
    const asset = {
      path: '/assets/image.png',
      mediaType: 'image/png',
      references: ['image.png'],
      base64: 'aGVsbG8=',
    };
    const source = {
      projectId: 'project',
      docId: 'deck',
      epoch: 'epoch',
      seq: 1,
      name: 'deck',
      content: '# Deck',
      assets: [asset],
    };
    const newer = {
      subject: 'alice',
      workerVersion: 2,
      source: { ...source, version: 2, assets: [{ ...asset, checksum: 'future' }] },
    };
    expect(SlideSourceSnapshotSchema.parse(newer)).toEqual({ subject: 'alice', source });
    expect(SlidePreviewSourceSchema.safeParse(newer.source).success).toBe(false);
    for (const invalid of [
      { ...source, projectId: '../project' },
      { ...source, content: 'x'.repeat(1_000_001) },
      { ...source, assets: Array(33).fill(asset) },
      { ...source, assets: [{ ...asset, path: '/assets/../image.png' }] },
      { ...source, assets: [{ ...asset, mediaType: 'image/svg+xml' }] },
      { ...source, assets: [{ ...asset, base64: '<script>' }] },
      { ...source, docId: undefined },
    ])
      expect(SlideSourceSnapshotSchema.safeParse({ ...newer, source: invalid }).success).toBe(
        false,
      );
  });
  it.each([
    ['starting', 'runtime', undefined, true],
    ['failed', 'runtime', true, true],
    ['failed', 'runtime', false, false],
    ['failed', 'runtime', undefined, true],
    ['failed', 'access', true, false],
    ['rejected', 'syntax', true, false],
  ] as const)('classifies %s/%s with retryable=%s', (status, code, retryable, expected) => {
    const error = slidePreviewStateError({
      status,
      diagnostic: { code },
      retryable,
      requested: { epoch: 'epoch', seq: 1 },
      rendered: 'unknown',
    });
    expect(error.diagnostic.code).toBe(code);
    expect(error.retryable).toBe(expected);
  });
  it.each([
    [new Error('unclassified'), 'runtime', true],
    [new SlidePreviewError({ code: 'runtime' }, false), 'runtime', false],
    [new SlidePreviewError({ code: 'capacity' }, true), 'capacity', true],
    [new SlidePreviewError({ code: 'access' }, true), 'access', false],
    [new SlidePreviewError({ code: 'syntax', line: 2 }, true), 'syntax', false],
    [new SlidePreviewError({ code: 'toolchain' }, true), 'toolchain', false],
    [new SlidePreviewError({ code: 'outdated' }, true), 'outdated', false],
  ] as const)('gives %s one diagnostic and retry disposition', (error, code, retryable) => {
    expect(slidePreviewFailure(error)).toMatchObject({ diagnostic: { code }, retryable });
  });
  it('carries a missing toolchain across the state contract, with copy an older renderer may omit', () => {
    expect(
      SlidePreviewStateSchema.parse({
        status: 'failed',
        requested: { epoch: 'epoch', seq: 1 },
        rendered: 'unknown',
        diagnostic: { code: 'toolchain' },
      }).diagnostic,
    ).toEqual({ code: 'toolchain' });
    const older = {
      title: 'Slide preview',
      unavailable: 'Preview unavailable',
      frontmatter: 'Frontmatter',
      syntax: 'Syntax',
      asset: 'Asset',
      limit: 'Limit',
      capacity: 'Capacity',
      runtime: 'Runtime',
      access: 'Access',
      retry: 'Try again',
      offline: 'Offline',
      location: 'Line {line}, column {column}',
      locale: 'en',
      direction: 'ltr',
      colorScheme: 'light',
    };
    expect(SlidePreviewCopySchema.parse(older)).toEqual(older);
    expect(SlidePreviewCopySchema.parse({ ...older, toolchain: 'Not installed' }).toolchain).toBe(
      'Not installed',
    );
    expect(SlidePreviewCopySchema.safeParse({ ...older, toolchain: '' }).success).toBe(false);
    expect(SlidePreviewCopySchema.parse({ ...older, outdated: 'Older server' }).outdated).toBe(
      'Older server',
    );
  });
  it('admits raster source assets while rejecting traversal, SVG and malformed payloads', () => {
    const asset = {
      path: '/assets/image_1.png',
      mediaType: 'image/png',
      references: ['image.png'],
      base64: 'aGVsbG8=',
    };
    const source = {
      projectId: 'project-id',
      docId: 'deck-id',
      epoch: 'incarnation',
      seq: 3,
      name: 'folder/deck',
      content: '# Deck',
      assets: [asset],
    };
    expect(SlidePreviewSourceSchema.parse(source)).toEqual(source);
    const avif = {
      path: '/assets/image_2.avif',
      mediaType: 'image/avif',
      references: ['photo.avif'],
      base64: 'AAAAGGZ0eXBhdmlm',
    };
    const withAvif = { ...source, assets: [asset, avif] };
    expect(SlidePreviewSourceSchema.parse(withAvif)).toEqual(withAvif);
    expect(SlideSourceSnapshotSchema.parse({ subject: 'alice', source: withAvif })).toEqual({
      subject: 'alice',
      source: withAvif,
    });
    for (const invalid of [
      { ...asset, path: '/assets/../image.png' },
      { ...asset, path: '/assets/image.svg' },
      { ...asset, mediaType: 'image/svg+xml' },
      { ...asset, base64: '<script>' },
    ])
      expect(SlidePreviewSourceSchema.safeParse({ ...source, assets: [invalid] }).success).toBe(
        false,
      );
    expect(
      SlidePreviewSourceSchema.safeParse({ ...source, assets: Array(33).fill(asset) }).success,
    ).toBe(false);
  });
  it('accepts only owner-scoped native commands without renderer-supplied credentials or project URLs', () => {
    const open = { operation: 'open', documentId: 'doc_deck', viewerId: 'a'.repeat(48) };
    expect(SlidePreviewCommandSchema.parse(open)).toEqual(open);
    expect(
      SlidePreviewCommandSchema.safeParse({ ...open, projectUrl: 'https://other.example' }).success,
    ).toBe(false);
    expect(SlidePreviewCommandSchema.safeParse({ ...open, accessToken: 'secret' }).success).toBe(
      false,
    );
    expect(SlidePreviewCommandSchema.safeParse({ ...open, viewerId: 'malformed' }).success).toBe(
      false,
    );
    for (const operation of ['state', 'renew', 'release'])
      expect(SlidePreviewCommandSchema.parse({ operation, leaseId: 'a'.repeat(48) })).toEqual({
        operation,
        leaseId: 'a'.repeat(48),
      });
  });
  it('keeps source acceptance distinct from unknown client rendering', () => {
    expect(
      SlidePreviewStateSchema.parse({
        status: 'ready',
        requested: { epoch: 'incarnation', seq: 3 },
        rendered: 'unknown',
      }),
    ).toEqual({
      status: 'ready',
      requested: { epoch: 'incarnation', seq: 3 },
      rendered: 'unknown',
    });
    expect(
      SlidePreviewStateSchema.safeParse({
        status: 'ready',
        requested: { epoch: 'incarnation', seq: 3 },
        rendered: 'current',
      }).success,
    ).toBe(false);
  });
  it('rejects executable URLs and project credentials in a viewer session', () => {
    const session = {
      leaseId: 'a'.repeat(48),
      docId: 'deck-id',
      previewUrl: 'https://viewer.example/1',
      expiresAt: 100_000,
      heartbeatMs: 5000,
    };
    expect(SlidePreviewSessionSchema.safeParse(session).success).toBe(true);
    expect(
      SlidePreviewSessionSchema.safeParse({ ...session, previewUrl: 'javascript:alert(1)' })
        .success,
    ).toBe(false);
    expect(
      SlidePreviewSessionSchema.safeParse({ ...session, projectToken: 'secret' }).success,
    ).toBe(false);
  });
});
