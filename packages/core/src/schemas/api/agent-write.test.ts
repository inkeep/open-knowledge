import { describe, expect, test } from 'vitest';
import {
  AdvisoryWarningSchema,
  AgentPatchRequestSchema,
  AgentPatchSuccessSchema,
  AgentUndoRequestSchema,
  AgentUndoSuccessSchema,
  AgentWriteMdRequestSchema,
  AgentWriteMdSuccessSchema,
  BrokenLinkSuppressionSchema,
  FrontmatterPatchSuccessSchema,
  LintViolationWarningSchema,
  LocalTargetDiagnosticEvidenceSchema,
  ProblemTypeSchema,
  SummaryResponseFieldSchema,
} from './index.ts';

describe('ProblemTypeSchema cluster A URN tokens', () => {
  test.each([
    'urn:openknowledge:error:reserved-doc-name',
    'urn:openknowledge:error:target-not-found',
    'urn:openknowledge:error:stale-target',
    'urn:openknowledge:error:concurrent-overwrite-refused',
    'urn:openknowledge:error:no-active-session',
  ])('%s parses', (token) => {
    const result = ProblemTypeSchema.safeParse(token);
    expect(result.success).toBe(true);
  });
});

describe('AgentWriteMdRequestSchema', () => {
  test('parses full body with identity + summary', () => {
    const result = AgentWriteMdRequestSchema.safeParse({
      docName: 'projects/notes',
      markdown: 'Hello',
      summary: 'Wrote hello',
      agentId: 'claude-1',
      agentName: 'Claude',
      colorSeed: 'abc',
      clientName: 'claude-code',
      clientVersion: '1.2.3',
      label: 'task-42',
    });
    expect(result.success).toBe(true);
  });

  test('rejects unsafe docName with path traversal', () => {
    const result = AgentWriteMdRequestSchema.safeParse({ docName: '../etc/passwd', markdown: '' });
    expect(result.success).toBe(false);
  });

  test('rejects unsafe docName starting with /', () => {
    const result = AgentWriteMdRequestSchema.safeParse({ docName: '/abs/path', markdown: '' });
    expect(result.success).toBe(false);
  });

  test('surfaces the specific validateDocName reason, not one flat message (PRD-6837 #1)', () => {
    const traversal = AgentWriteMdRequestSchema.safeParse({
      docName: '../etc/passwd',
      markdown: '',
    });
    const hiddenDot = AgentWriteMdRequestSchema.safeParse({
      docName: 'notes/.secret',
      markdown: '',
    });
    expect(traversal.success).toBe(false);
    expect(hiddenDot.success).toBe(false);
    if (traversal.success || hiddenDot.success) return;
    const traversalMsg = traversal.error.issues[0]?.message ?? '';
    const hiddenDotMsg = hiddenDot.error.issues[0]?.message ?? '';
    expect(traversalMsg).toContain('..');
    expect(hiddenDotMsg).toContain('hidden');
    expect(traversalMsg).not.toBe(hiddenDotMsg);
    expect(traversal.error.issues[0]?.path).toEqual(['docName']);
  });

  test('rejects non-string summary', () => {
    const result = AgentWriteMdRequestSchema.safeParse({ markdown: '', summary: 42 });
    expect(result.success).toBe(false);
  });

  test('parses minimal valid body (markdown only)', () => {
    const result = AgentWriteMdRequestSchema.safeParse({ markdown: '# Hello' });
    expect(result.success).toBe(true);
  });

  test('parses with all enum positions', () => {
    for (const position of ['append', 'prepend', 'replace'] as const) {
      const result = AgentWriteMdRequestSchema.safeParse({ markdown: '# Hi', position });
      expect(result.success).toBe(true);
    }
  });

  test('rejects when markdown is missing', () => {
    const result = AgentWriteMdRequestSchema.safeParse({ position: 'append' });
    expect(result.success).toBe(false);
  });

  test('accepts empty markdown string (empty replace clears the body)', () => {
    const result = AgentWriteMdRequestSchema.safeParse({ markdown: '' });
    expect(result.success).toBe(true);
  });

  test('rejects when position is unknown enum value', () => {
    const result = AgentWriteMdRequestSchema.safeParse({ markdown: '# Hi', position: 'overwrite' });
    expect(result.success).toBe(false);
  });

  test('accepts an explicit extension of .md or .mdx', () => {
    for (const extension of ['.md', '.mdx'] as const) {
      const result = AgentWriteMdRequestSchema.safeParse({ markdown: '# Hi', extension });
      expect(result.success).toBe(true);
    }
  });

  test('rejects an unsupported extension', () => {
    const result = AgentWriteMdRequestSchema.safeParse({
      markdown: '# Hi',
      extension: '.markdown',
    });
    expect(result.success).toBe(false);
  });

  test('extension is optional (omitting it parses)', () => {
    const result = AgentWriteMdRequestSchema.safeParse({ markdown: '# Hi' });
    expect(result.success).toBe(true);
  });
});

describe('AgentPatchRequestSchema', () => {
  test('parses minimal valid body (find + replace)', () => {
    const result = AgentPatchRequestSchema.safeParse({ find: 'old', replace: 'new' });
    expect(result.success).toBe(true);
  });

  test('parses with a positive integer occurrence', () => {
    const result = AgentPatchRequestSchema.safeParse({ find: 'a', replace: 'b', occurrence: 1 });
    expect(result.success).toBe(true);
  });

  test('accepts empty replace string (deletes the matched segment)', () => {
    const result = AgentPatchRequestSchema.safeParse({ find: 'old', replace: '' });
    expect(result.success).toBe(true);
  });

  test('rejects empty find string', () => {
    const result = AgentPatchRequestSchema.safeParse({ find: '', replace: 'x' });
    expect(result.success).toBe(false);
  });

  test.each([0, -1])('rejects occurrence %s, since occurrences count from 1', (occurrence) => {
    const result = AgentPatchRequestSchema.safeParse({
      find: 'a',
      replace: 'b',
      occurrence,
    });
    expect(result.success).toBe(false);
  });

  test('rejects non-integer occurrence', () => {
    const result = AgentPatchRequestSchema.safeParse({
      find: 'a',
      replace: 'b',
      occurrence: 1.5,
    });
    expect(result.success).toBe(false);
  });

  test('rejects when find is missing', () => {
    const result = AgentPatchRequestSchema.safeParse({ replace: 'x' });
    expect(result.success).toBe(false);
  });

  test.each([
    ['a find ending in a high surrogate', { find: 'ab\ud83d', replace: 'x' }, 'find', 'D83D', 2],
    [
      'a replace starting with a low surrogate',
      { find: 'a', replace: '\ude00b' },
      'replace',
      'DE00',
      0,
    ],
    [
      'a find whose lone surrogate follows a whole emoji',
      { find: '😀\ud83d😀', replace: 'y' },
      'find',
      'D83D',
      2,
    ],
  ])('rejects %s and names its offset', (_name, body, field, unit, offset) => {
    const result = AgentPatchRequestSchema.safeParse(body);
    expect(result.success).toBe(false);
    expect(result.error?.issues).toEqual([
      expect.objectContaining({
        path: [field],
        message: expect.stringContaining(
          `Lone UTF-16 surrogate U+${unit}; zero-based UTF-16 offset ${offset}.`,
        ),
      }),
    ]);
  });

  test('accepts whole emoji in find and replace, and a find that is a control character', () => {
    const result = AgentPatchRequestSchema.safeParse({ find: '😀\u0001', replace: '😁' });
    expect(result.success).toBe(true);
  });
});

describe('AgentUndoRequestSchema', () => {
  test('parses minimal valid body (connectionId only)', () => {
    const result = AgentUndoRequestSchema.safeParse({ connectionId: 'agent-abc' });
    expect(result.success).toBe(true);
  });

  test('parses with all scope enum values', () => {
    for (const scope of ['last', 'session', 'file'] as const) {
      const result = AgentUndoRequestSchema.safeParse({
        connectionId: 'agent-abc',
        scope,
      });
      expect(result.success).toBe(true);
    }
  });

  test('rejects when connectionId is missing', () => {
    const result = AgentUndoRequestSchema.safeParse({ scope: 'last' });
    expect(result.success).toBe(false);
  });

  test('rejects when connectionId is empty string', () => {
    const result = AgentUndoRequestSchema.safeParse({ connectionId: '' });
    expect(result.success).toBe(false);
  });

  test('rejects when scope is unknown enum value', () => {
    const result = AgentUndoRequestSchema.safeParse({
      connectionId: 'agent-abc',
      scope: 'all',
    });
    expect(result.success).toBe(false);
  });

  test("parses scope 'count' with a positive count", () => {
    const result = AgentUndoRequestSchema.safeParse({
      connectionId: 'agent-abc',
      scope: 'count',
      count: 3,
    });
    expect(result.success).toBe(true);
  });

  test("rejects scope 'count' without a count (would silently no-op server-side)", () => {
    const result = AgentUndoRequestSchema.safeParse({
      connectionId: 'agent-abc',
      scope: 'count',
    });
    expect(result.success).toBe(false);
  });
});

describe('SummaryResponseFieldSchema', () => {
  test('parses simple value-only summary', () => {
    const result = SummaryResponseFieldSchema.safeParse({
      value: 'Wrote a doc',
      truncatedFrom: null,
      hint: null,
    });
    expect(result.success).toBe(true);
  });

  test('parses truncated summary with hint', () => {
    const result = SummaryResponseFieldSchema.safeParse({
      value: 'Trunc…',
      truncatedFrom: 120,
      hint: 'Summary truncated from 120 chars to 80 (max 80).',
    });
    expect(result.success).toBe(true);
  });

  test('rejects when value is missing', () => {
    const result = SummaryResponseFieldSchema.safeParse({ truncatedFrom: 5 });
    expect(result.success).toBe(false);
  });
});

describe('AgentWriteMdSuccessSchema', () => {
  test('parses with no hints', () => {
    const result = AgentWriteMdSuccessSchema.safeParse({
      appliedAt: '2026-04-30T00:00:00.000Z',
      detail: null,
      summary: null,
      warnings: [],
      brokenLinks: [],
      brokenLinkSuppression: null,
    });
    expect(result.success).toBe(true);
  });

  test('parses with one orphan hint', () => {
    const result = AgentWriteMdSuccessSchema.safeParse({
      appliedAt: '2026-04-30T00:00:00.000Z',
      detail: null,
      summary: null,
      warnings: [],
      hints: [
        {
          type: 'orphan',
          parentCandidates: ['folder/README'],
          message: 'No backlinks; consider linking from [[folder/README]].',
        },
      ],
      brokenLinks: [],
      brokenLinkSuppression: null,
    });
    expect(result.success).toBe(true);
  });

  test('parses populated brokenLinks across all three reason kinds', () => {
    const result = AgentWriteMdSuccessSchema.safeParse({
      appliedAt: '2026-04-30T00:00:00.000Z',
      detail: null,
      summary: null,
      warnings: [],
      brokenLinks: [
        { href: './wiki/x', resolvedTo: 'wiki/wiki/x', reason: 'no_such_document' },
        { href: '../src/foo.py', resolvedTo: 'src/foo.py', reason: 'no_such_asset' },
        { href: '../../escape.md', resolvedTo: null, reason: 'unresolvable' },
      ],
      brokenLinkSuppression: null,
    });
    expect(result.success).toBe(true);
  });

  test('parses an excluded brokenLink reason (the target exists but ignore rules exclude it)', () => {
    const result = AgentWriteMdSuccessSchema.safeParse({
      appliedAt: '2026-04-30T00:00:00.000Z',
      detail: null,
      summary: null,
      warnings: [],
      brokenLinks: [{ href: 'ignored/ig.png', resolvedTo: 'ignored/ig.png', reason: 'excluded' }],
      brokenLinkSuppression: null,
    });
    expect(result.success).toBe(true);
  });

  test('round-trips a brokenLink carrying additive local-target evidence (image + reference)', () => {
    const brokenLinks = [
      {
        href: './diagram.png',
        resolvedTo: 'assets/diagram.png',
        reason: 'no_such_asset',
        localTarget: {
          href: './diagram.png',
          targetKind: 'file',
          role: 'image',
          sourceForm: 'markdown-inline',
          resolvedTarget: 'assets/diagram.png',
          reason: 'no_such_asset',
          resolutionMethod: 'source-relative',
          fallbackTarget: null,
        },
      },
      {
        href: 'guide',
        resolvedTo: 'guide',
        reason: 'no_such_document',
        localTarget: {
          href: 'guide',
          targetKind: 'document',
          role: 'link',
          sourceForm: 'markdown-reference',
          resolvedTarget: 'guide',
          reason: 'no_such_document',
          resolutionMethod: 'tolerant',
          fallbackTarget: 'Guide',
          definition: { line: 12, label: 'guide' },
        },
      },
    ];
    const result = AgentWriteMdSuccessSchema.safeParse({
      appliedAt: '2026-04-30T00:00:00.000Z',
      detail: null,
      summary: null,
      warnings: [],
      brokenLinks,
      brokenLinkSuppression: null,
    });
    expect(result.success).toBe(true);
    expect(result.success && result.data.brokenLinks).toEqual(brokenLinks);
  });

  test('preserves additive fields in local-target evidence and its definition', () => {
    const evidence = {
      href: './guide',
      targetKind: 'document',
      role: 'link',
      sourceForm: 'markdown-reference',
      resolvedTarget: 'guide',
      reason: 'no_such_document',
      resolutionMethod: 'source-relative',
      fallbackTarget: null,
      futureEvidence: 'kept',
      definition: { line: 4, label: 'guide', futureDefinition: 'kept' },
    };

    expect(LocalTargetDiagnosticEvidenceSchema.parse(evidence)).toEqual(evidence);
  });

  test.each([-1, 1.5])('rejects invalid local-target definition line %s', (line) => {
    const result = LocalTargetDiagnosticEvidenceSchema.safeParse({
      href: './guide',
      targetKind: 'document',
      role: 'link',
      sourceForm: 'markdown-reference',
      resolvedTarget: 'guide',
      reason: 'no_such_document',
      resolutionMethod: 'source-relative',
      fallbackTarget: null,
      definition: { line, label: 'guide' },
    });

    expect(result.success).toBe(false);
  });

  test('a legacy brokenLink with no localTarget still parses (back-compat)', () => {
    const result = AgentWriteMdSuccessSchema.safeParse({
      appliedAt: '2026-04-30T00:00:00.000Z',
      detail: null,
      summary: null,
      warnings: [],
      brokenLinks: [{ href: './old.md', resolvedTo: 'old', reason: 'no_such_document' }],
      brokenLinkSuppression: null,
    });
    expect(result.success).toBe(true);
    expect(result.success && result.data.brokenLinks[0]?.localTarget).toBeUndefined();
  });

  test('requires brokenLinks (always-present confirmation field)', () => {
    const result = AgentWriteMdSuccessSchema.safeParse({
      appliedAt: '2026-04-30T00:00:00.000Z',
      detail: null,
      summary: null,
      warnings: [],
    });
    expect(result.success).toBe(false);
  });

  test('rejects an invalid brokenLinks reason', () => {
    const result = AgentWriteMdSuccessSchema.safeParse({
      appliedAt: '2026-04-30T00:00:00.000Z',
      detail: null,
      summary: null,
      warnings: [],
      brokenLinks: [{ href: './x', resolvedTo: null, reason: 'broken-anchor' }],
      brokenLinkSuppression: null,
    });
    expect(result.success).toBe(false);
  });

  test('rejects orphan hint with non-orphan type literal', () => {
    const result = AgentWriteMdSuccessSchema.safeParse({
      appliedAt: '2026-04-30T00:00:00.000Z',
      detail: null,
      summary: null,
      warnings: [],
      hints: [{ type: 'something-else', parentCandidates: [], message: '' }],
      brokenLinks: [],
      brokenLinkSuppression: null,
    });
    expect(result.success).toBe(false);
  });
});

describe('BrokenLinkSuppressionSchema (reserved-log advisory policy)', () => {
  test('parses the reason token and a positive omitted count', () => {
    const result = BrokenLinkSuppressionSchema.safeParse({
      reason: 'reserved-log-policy',
      count: 3,
    });
    expect(result.success).toBe(true);
  });

  test('rejects a zero or negative count (present only when entries were omitted)', () => {
    expect(
      BrokenLinkSuppressionSchema.safeParse({ reason: 'reserved-log-policy', count: 0 }).success,
    ).toBe(false);
    expect(
      BrokenLinkSuppressionSchema.safeParse({ reason: 'reserved-log-policy', count: -1 }).success,
    ).toBe(false);
  });

  test('rejects a non-integer count', () => {
    expect(
      BrokenLinkSuppressionSchema.safeParse({ reason: 'reserved-log-policy', count: 1.5 }).success,
    ).toBe(false);
  });

  test('accepts an unknown reason token so a newer policy still qualifies the empty list', () => {
    const parsed = BrokenLinkSuppressionSchema.safeParse({
      reason: 'some-future-policy',
      count: 1,
    });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.reason).toBe('some-future-policy');
  });

  test('rejects an empty reason token', () => {
    expect(BrokenLinkSuppressionSchema.safeParse({ reason: '', count: 1 }).success).toBe(false);
  });

  test('carries no href, path, or content channel', () => {
    const parsed = BrokenLinkSuppressionSchema.parse({
      reason: 'reserved-log-policy',
      count: 2,
    });
    expect(Object.keys(parsed).sort()).toEqual(['count', 'reason']);
  });
});

describe('brokenLinkSuppression on write/edit success bodies', () => {
  const suppression = { reason: 'reserved-log-policy', count: 2 } as const;

  test('every write/edit success family accepts the additive suppression field', () => {
    expect(
      AgentWriteMdSuccessSchema.safeParse({
        appliedAt: '2026-04-30T00:00:00.000Z',
        detail: null,
        summary: null,
        warnings: [],
        brokenLinks: [],
        brokenLinkSuppression: suppression,
      }).success,
    ).toBe(true);
    expect(
      AgentPatchSuccessSchema.safeParse({
        appliedAt: '2026-04-30T00:00:00.000Z',
        detail: null,
        summary: null,
        warnings: [],
        brokenLinks: [],
        brokenLinkSuppression: suppression,
      }).success,
    ).toBe(true);
    expect(
      FrontmatterPatchSuccessSchema.safeParse({
        appliedAt: '2026-04-30T00:00:00.000Z',
        detail: null,
        summary: null,
        warnings: [],
        changedKeys: ['type'],
        properties: { type: 'note' },
        brokenLinks: [],
        brokenLinkSuppression: suppression,
      }).success,
    ).toBe(true);
  });

  test('a no-suppression response sends the field as null', () => {
    const result = AgentWriteMdSuccessSchema.safeParse({
      appliedAt: '2026-04-30T00:00:00.000Z',
      detail: null,
      summary: null,
      warnings: [],
      brokenLinks: [],
      brokenLinkSuppression: null,
    });
    expect(result.success && result.data.brokenLinkSuppression).toBeNull();
    expect(
      AgentWriteMdSuccessSchema.safeParse({
        appliedAt: '2026-04-30T00:00:00.000Z',
        detail: null,
        summary: null,
        warnings: [],
        brokenLinks: [],
      }).success,
    ).toBe(false);
  });

  test('a malformed suppression field is rejected rather than passed through', () => {
    const result = AgentWriteMdSuccessSchema.safeParse({
      appliedAt: '2026-04-30T00:00:00.000Z',
      detail: null,
      summary: null,
      warnings: [],
      brokenLinks: [],
      brokenLinkSuppression: { reason: 'reserved-log-policy', count: 0 },
    });
    expect(result.success).toBe(false);
  });
});

describe('LintViolationWarningSchema', () => {
  test('round-trips a links violation carrying local-target evidence', () => {
    const warning = {
      kind: 'lint_violation',
      source: 'links',
      code: 'dead-link',
      message: 'Image target "./logo.png" does not resolve to an existing file.',
      severity: 'warning',
      line: 3,
      column: 1,
      localTarget: {
        href: './logo.png',
        targetKind: 'file',
        role: 'image',
        sourceForm: 'html-img',
        resolvedTarget: 'logo.png',
        reason: 'no_such_asset',
        resolutionMethod: 'source-relative',
        fallbackTarget: null,
      },
    };
    const result = LintViolationWarningSchema.safeParse(warning);
    expect(result.success).toBe(true);
    expect(result.success && result.data.localTarget).toEqual(warning.localTarget);
  });
});

describe('AgentPatchSuccessSchema', () => {
  test('parses with required fields', () => {
    const result = AgentPatchSuccessSchema.safeParse({
      appliedAt: '2026-04-30T00:00:00.000Z',
      detail: null,
      summary: null,
      warnings: [],
      brokenLinks: [],
      brokenLinkSuppression: null,
    });
    expect(result.success).toBe(true);
  });
});

describe('AgentUndoSuccessSchema', () => {
  test('parses with scope=last', () => {
    const result = AgentUndoSuccessSchema.safeParse({
      docName: 'foo',
      scope: 'last',
      undone: true,
      detail: null,
    });
    expect(result.success).toBe(true);
  });

  test('parses with scope=session and undone=false (no-op)', () => {
    const result = AgentUndoSuccessSchema.safeParse({
      docName: 'foo',
      scope: 'session',
      undone: false,
      detail: null,
    });
    expect(result.success).toBe(true);
  });

  test('rejects scope=file (handler collapses to session before emitting)', () => {
    const result = AgentUndoSuccessSchema.safeParse({
      docName: 'foo',
      scope: 'file',
      undone: false,
    });
    expect(result.success).toBe(false);
  });

  test('rejects empty docName', () => {
    const result = AgentUndoSuccessSchema.safeParse({
      docName: '',
      scope: 'last',
      undone: false,
    });
    expect(result.success).toBe(false);
  });
});

describe('AdvisoryWarningSchema membership', () => {
  test('the not_applicable_filter kind is a union member', () => {
    const result = AdvisoryWarningSchema.safeParse({
      kind: 'not_applicable_filter',
      filter: 'branch',
      message: 'this backend has no branch concept',
    });
    expect(result.success).toBe(true);
  });

  test('every existing write-side kind still parses alongside it', () => {
    const base = { intendedBytes: 10, actualBytes: 8, byteDelta: -2 };
    for (const warning of [
      {
        ...base,
        kind: 'content_divergence',
        divergenceType: 'write-content-mismatch',
        hint: 'Re-read the document.',
      },
      { ...base, kind: 'disk_edit_reconciled', mergeOutcome: 'clean', hint: 'Re-read it.' },
    ]) {
      expect(AdvisoryWarningSchema.safeParse(warning).success).toBe(true);
    }
  });

  test('an unknown kind is still rejected by the closed discriminant', () => {
    const result = AdvisoryWarningSchema.safeParse({ kind: 'not-a-real-kind' });
    expect(result.success).toBe(false);
  });
});
