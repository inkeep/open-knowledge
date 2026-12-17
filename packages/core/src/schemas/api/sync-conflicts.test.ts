import { describe, expect, test } from 'vitest';
import {
  ConflictContentSuccessSchema,
  ConflictEntrySchema,
  ConflictsSuccessSchema,
  ProblemTypeSchema,
  ResolveConflictSuccessSchema,
} from './index.ts';

describe('Cluster H URN tokens (US-013)', () => {
  test('parses urn:openknowledge:error:sync-not-active', () => {
    expect(ProblemTypeSchema.safeParse('urn:openknowledge:error:sync-not-active').success).toBe(
      true,
    );
  });
  test('parses urn:openknowledge:error:brain-repo-not-configured', () => {
    expect(
      ProblemTypeSchema.safeParse('urn:openknowledge:error:brain-repo-not-configured').success,
    ).toBe(true);
  });
});

describe('ConflictEntrySchema', () => {
  test('parses minimal entry', () => {
    expect(
      ConflictEntrySchema.safeParse({
        file: 'docs/foo.md',
        detectedAt: '2026-04-30T10:00:00.000Z',
        conflict: 'merge-native',
        documentPath: 'docs/foo',
      }).success,
    ).toBe(true);
  });
  test('parses entry with optional SHAs', () => {
    expect(
      ConflictEntrySchema.safeParse({
        file: 'docs/foo.md',
        detectedAt: '2026-04-30T10:00:00.000Z',
        conflict: 'working-tree',
        documentPath: 'docs/foo',
        theirsSha: 'def5678',
        baseSha: '0000000',
      }).success,
    ).toBe(true);
  });
  test('parses an entry outside the content dir with a null documentPath', () => {
    expect(
      ConflictEntrySchema.safeParse({
        file: 'outside/foo.md',
        detectedAt: '2026-04-30T10:00:00.000Z',
        conflict: 'reconcile',
        reason: 'disk-markers',
        documentPath: null,
      }).success,
    ).toBe(true);
  });
  test('rejects an entry with no conflict', () => {
    expect(
      ConflictEntrySchema.safeParse({
        file: 'docs/foo.md',
        detectedAt: '2026-04-30T10:00:00.000Z',
        documentPath: 'docs/foo',
      }).success,
    ).toBe(false);
  });
  test('rejects empty file', () => {
    expect(
      ConflictEntrySchema.safeParse({
        file: '',
        detectedAt: '2026-04-30T10:00:00.000Z',
        conflict: 'merge-native',
        documentPath: null,
      }).success,
    ).toBe(false);
  });
});

describe('ConflictsSuccessSchema', () => {
  test('parses empty conflicts list', () => {
    expect(ConflictsSuccessSchema.safeParse({ conflicts: [] }).success).toBe(true);
  });
  test('parses populated list', () => {
    expect(
      ConflictsSuccessSchema.safeParse({
        conflicts: [
          {
            file: 'a.md',
            detectedAt: '2026-04-30T10:00:00.000Z',
            conflict: 'merge-native',
            documentPath: 'a',
          },
        ],
      }).success,
    ).toBe(true);
  });
  test('rejects missing conflicts field', () => {
    expect(ConflictsSuccessSchema.safeParse({}).success).toBe(false);
  });
  test('keeps every entry when one carries a reason this client does not know', () => {
    const parsed = ConflictsSuccessSchema.safeParse({
      conflicts: [
        {
          file: 'a.md',
          detectedAt: '2026-04-30T10:00:00.000Z',
          conflict: 'reconcile',
          reason: 'refused-no-base',
          documentPath: 'a',
        },
        {
          file: 'b.md',
          detectedAt: '2026-04-30T10:00:01.000Z',
          conflict: 'reconcile',
          reason: 'a-reason-shipped-after-this-client',
          documentPath: 'b',
        },
      ],
    });
    expect(parsed.success).toBe(true);
    expect(parsed.data?.conflicts.map((entry) => entry.file)).toEqual(['a.md', 'b.md']);
    expect(parsed.data?.conflicts[1]?.reason).toBeUndefined();
  });
});

describe('ConflictContentSuccessSchema', () => {
  test('parses populated stages', () => {
    expect(
      ConflictContentSuccessSchema.safeParse({
        file: 'a.md',
        base: 'before',
        ours: 'mine',
        theirs: 'theirs',
        kind: 'both-modified',
        conflict: 'merge-native',
        resolutionOptions: ['mine', 'theirs', 'content', 'delete'],
      }).success,
    ).toBe(true);
  });
  test('parses empty stages (delete/edit conflict)', () => {
    expect(
      ConflictContentSuccessSchema.safeParse({
        file: 'a.md',
        base: '',
        ours: '',
        theirs: '',
        kind: 'delete-modify',
        conflict: 'merge-native',
        resolutionOptions: ['mine', 'theirs', 'content', 'delete'],
      }).success,
    ).toBe(true);
  });
  test('parses a marker-bearing reconcile payload whose options omit theirs', () => {
    expect(
      ConflictContentSuccessSchema.safeParse({
        file: 'a.md',
        base: 'b',
        ours: 'o',
        theirs: 't',
        kind: 'both-modified',
        conflict: 'reconcile',
        reason: 'disk-markers',
        resolutionOptions: ['mine', 'content', 'delete'],
      }).success,
    ).toBe(true);
  });
  test('keeps the payload when the reason is one this client does not know', () => {
    const parsed = ConflictContentSuccessSchema.safeParse({
      file: 'a.md',
      base: 'b',
      ours: 'o',
      theirs: 't',
      kind: 'both-modified',
      conflict: 'reconcile',
      reason: 'a-reason-shipped-after-this-client',
      resolutionOptions: ['mine', 'content', 'delete'],
    });
    expect(parsed.success).toBe(true);
    expect(parsed.data?.reason).toBeUndefined();
    expect(parsed.data?.resolutionOptions).toEqual(['mine', 'content', 'delete']);
  });
  test('rejects missing file', () => {
    expect(
      ConflictContentSuccessSchema.safeParse({
        base: '',
        ours: '',
        theirs: '',
        kind: 'both-modified',
        conflict: 'merge-native',
        resolutionOptions: [],
      }).success,
    ).toBe(false);
  });
  test('rejects a payload with no resolutionOptions', () => {
    expect(
      ConflictContentSuccessSchema.safeParse({
        file: 'a.md',
        base: 'b',
        ours: 'o',
        theirs: 't',
        kind: 'both-modified',
        conflict: 'merge-native',
      }).success,
    ).toBe(false);
  });
  test('rejects missing kind (always-required discriminator)', () => {
    expect(
      ConflictContentSuccessSchema.safeParse({
        file: 'a.md',
        base: 'b',
        ours: 'o',
        theirs: 't',
        conflict: 'merge-native',
        resolutionOptions: ['mine'],
      }).success,
    ).toBe(false);
  });
  test('rejects unknown kind value', () => {
    expect(
      ConflictContentSuccessSchema.safeParse({
        file: 'a.md',
        base: 'b',
        ours: 'o',
        theirs: 't',
        kind: 'made-up-shape',
        conflict: 'merge-native',
        resolutionOptions: ['mine'],
      }).success,
    ).toBe(false);
  });
});

describe('ResolveConflictSuccessSchema', () => {
  test('parses empty body', () => {
    expect(ResolveConflictSuccessSchema.safeParse({}).success).toBe(true);
  });
});
