import { Hocuspocus } from '@hocuspocus/server';
import { describe, expect, it, vi } from 'vitest';
import {
  formatAuthRejectionWire,
  HOCUSPOCUS_AUTH_REJECTION_REASONS,
  HocuspocusAuthCancellation,
  HocuspocusAuthRejection,
  type HocuspocusAuthRejectionReason,
  isHocuspocusAuthRejectionReason,
  parseAuthRejectionWire,
  parseHocuspocusAuthToken,
} from './auth-token-schema.ts';

describe('HOCUSPOCUS_AUTH_REJECTION_REASONS', () => {
  it('contains the wire reasons used by server-side throws', () => {
    expect([...HOCUSPOCUS_AUTH_REJECTION_REASONS].sort()).toEqual([
      'brain-mismatch',
      'client-outdated',
      'doc-deleted',
      'doc-lineage-mismatch',
      'document-not-text',
      'edit-access-required',
      'principal_mismatch',
      'project-open-failed',
      'rename-redirect',
      'server-instance-mismatch',
      'temporarily-unavailable',
    ]);
  });

  it('isHocuspocusAuthRejectionReason narrows known reasons', () => {
    for (const r of HOCUSPOCUS_AUTH_REJECTION_REASONS) {
      expect(isHocuspocusAuthRejectionReason(r)).toBe(true);
    }
  });

  it('isHocuspocusAuthRejectionReason rejects wire reasons that include payload', () => {
    expect(isHocuspocusAuthRejectionReason('rename-redirect:foo/bar')).toBe(false);
    expect(isHocuspocusAuthRejectionReason('doc-deleted:')).toBe(false);
  });

  it('isHocuspocusAuthRejectionReason rejects unknown strings', () => {
    expect(isHocuspocusAuthRejectionReason('')).toBe(false);
    expect(isHocuspocusAuthRejectionReason('principal-revoked')).toBe(false);
    expect(isHocuspocusAuthRejectionReason('rename-redirected')).toBe(false);
  });
});

describe('formatAuthRejectionWire', () => {
  it('omits the colon when payload is absent', () => {
    for (const r of HOCUSPOCUS_AUTH_REJECTION_REASONS) {
      expect(formatAuthRejectionWire(r)).toBe(r);
      expect(formatAuthRejectionWire(r, undefined)).toBe(r);
    }
  });

  it('treats empty-string payload as absent (no trailing colon)', () => {
    expect(formatAuthRejectionWire('rename-redirect', '')).toBe('rename-redirect');
  });

  it('joins kind and payload with a single colon', () => {
    expect(formatAuthRejectionWire('rename-redirect', 'docs/new')).toBe('rename-redirect:docs/new');
    expect(formatAuthRejectionWire('doc-deleted', 'sentinel')).toBe('doc-deleted:sentinel');
  });

  it('preserves payloads that contain colons (single-split contract)', () => {
    expect(formatAuthRejectionWire('rename-redirect', 'a:b:c')).toBe('rename-redirect:a:b:c');
  });

  it('preserves payloads that contain slashes (documentPath shape)', () => {
    expect(formatAuthRejectionWire('rename-redirect', 'haiku/new-haiku')).toBe(
      'rename-redirect:haiku/new-haiku',
    );
  });
});

describe('parseAuthRejectionWire', () => {
  it('returns null kind for the empty string', () => {
    expect(parseAuthRejectionWire('')).toEqual({ kind: null, payload: undefined });
  });

  it('returns null kind for unknown wire prefixes', () => {
    expect(parseAuthRejectionWire('principal-revoked')).toEqual({
      kind: null,
      payload: undefined,
    });
    expect(parseAuthRejectionWire('rename-redirected:docs/x')).toEqual({
      kind: null,
      payload: undefined,
    });
  });

  it('returns the kind with undefined payload when no colon is present', () => {
    expect(parseAuthRejectionWire('server-instance-mismatch')).toEqual({
      kind: 'server-instance-mismatch',
      payload: undefined,
    });
    expect(parseAuthRejectionWire('rename-redirect')).toEqual({
      kind: 'rename-redirect',
      payload: undefined,
    });
  });

  it('returns the kind with payload when a colon is present', () => {
    expect(parseAuthRejectionWire('rename-redirect:docs/new')).toEqual({
      kind: 'rename-redirect',
      payload: 'docs/new',
    });
  });

  it('treats trailing-colon (`<kind>:`) as absent payload', () => {
    expect(parseAuthRejectionWire('rename-redirect:')).toEqual({
      kind: 'rename-redirect',
      payload: undefined,
    });
  });

  it('splits on the FIRST colon so payloads that contain `:` round-trip', () => {
    expect(parseAuthRejectionWire('rename-redirect:a:b:c')).toEqual({
      kind: 'rename-redirect',
      payload: 'a:b:c',
    });
  });

  it('round-trip identity for every kind, with and without payload', () => {
    const payloads: (string | undefined)[] = [
      undefined,
      'simple',
      'with/slash',
      'with:colon',
      'a:b:c',
      'unicode-✓',
    ];
    for (const r of HOCUSPOCUS_AUTH_REJECTION_REASONS) {
      for (const p of payloads) {
        const wire = formatAuthRejectionWire(r, p);
        const parsed = parseAuthRejectionWire(wire);
        expect(parsed.kind).toBe(r);
        expect(parsed.payload).toBe(p === '' || p === undefined ? undefined : p);
      }
    }
  });
});

describe('HocuspocusAuthRejection', () => {
  it('exposes kind, message, and a wire-format reason equal to kind when no payload is passed', () => {
    const err = new HocuspocusAuthRejection('server-instance-mismatch', 'mismatch detected');
    expect(err.kind).toBe('server-instance-mismatch');
    expect(err.payload).toBeUndefined();
    expect(err.reason).toBe('server-instance-mismatch');
    expect(err.message).toBe('mismatch detected');
    expect(err.name).toBe('HocuspocusAuthRejection');
    expect(err).toBeInstanceOf(Error);
  });

  it('encodes a non-empty payload into the wire-format reason', () => {
    const err = new HocuspocusAuthRejection(
      'rename-redirect',
      'old/path renamed',
      'new/path/in/folder',
    );
    expect(err.kind).toBe('rename-redirect');
    expect(err.payload).toBe('new/path/in/folder');
    expect(err.reason).toBe('rename-redirect:new/path/in/folder');
  });

  it('treats empty-string payload as absent (matches formatAuthRejectionWire)', () => {
    const err = new HocuspocusAuthRejection('rename-redirect', 'no payload', '');
    expect(err.payload).toBeUndefined();
    expect(err.reason).toBe('rename-redirect');
  });

  it('round-trips through parseAuthRejectionWire for the rename-redirect carry-shape', () => {
    const err = new HocuspocusAuthRejection('rename-redirect', 'm', 'a:b/c');
    const parsed = parseAuthRejectionWire(err.reason);
    expect(parsed).toEqual({ kind: 'rename-redirect', payload: 'a:b/c' });
  });

  it('doc-deleted carries no payload by design', () => {
    const err = new HocuspocusAuthRejection('doc-deleted', 'gone');
    expect(err.kind).toBe('doc-deleted');
    expect(err.payload).toBeUndefined();
    expect(err.reason).toBe('doc-deleted');
  });

  it('throw/catch preserves the typed kind for downstream switches', () => {
    let caught: HocuspocusAuthRejection | undefined;
    try {
      throw new HocuspocusAuthRejection('rename-redirect', 'm', 'target');
    } catch (e) {
      caught = e as HocuspocusAuthRejection;
    }
    expect(caught).toBeInstanceOf(HocuspocusAuthRejection);
    const kind: HocuspocusAuthRejectionReason | undefined = caught?.kind;
    expect(kind).toBe('rename-redirect');
    expect(caught?.reason).toBe('rename-redirect:target');
  });
});

describe('HocuspocusAuthCancellation', () => {
  it('rejects through the Hocuspocus hook chain without the error log a message-carrying rejection gets', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const rejectWith = (error: Error) =>
        new Hocuspocus({
          quiet: true,
          extensions: [
            {
              async onAuthenticate() {
                throw error;
              },
            },
          ],
        }).hooks('onAuthenticate', {} as never);
      await expect(rejectWith(new HocuspocusAuthCancellation())).rejects.toBeInstanceOf(
        HocuspocusAuthCancellation,
      );
      expect(logged).not.toHaveBeenCalled();
      await expect(rejectWith(new Error('denied'))).rejects.toThrow('denied');
      expect(logged).toHaveBeenCalledWith('[onAuthenticate]', 'denied');
    } finally {
      logged.mockRestore();
    }
  });
});

it.each([null, 'private-role', { secret: 'private-hint' }])(
  'malformed diagnostic hints preserve existing authentication claims: %j',
  (collaborationRoleHint) => {
    const claims = {
      principalId: 'principal-claim',
      tabSessionId: 'legacy-tab',
      clientConnectionType: 'browser',
    };
    const parsed = parseHocuspocusAuthToken(JSON.stringify({ ...claims, collaborationRoleHint }));
    expect(parsed).toMatchObject(claims);
    expect(parsed?.collaborationRoleHint).toBeUndefined();
  },
);

it('accepts tab session IDs through 200 code points and rejects longer IDs', () => {
  const parse = (tabSessionId: string) =>
    parseHocuspocusAuthToken(JSON.stringify({ tabSessionId }));
  const limit = 'x'.repeat(200);
  expect(parse(limit)?.tabSessionId).toBe(limit);
  expect(parse(`${limit}x`)).toBeUndefined();
  expect(parse('x'.repeat(70 * 1024))).toBeUndefined();
});

it.each([
  'principalId',
  'expectedBrainId',
  'expectedServerInstanceId',
  'expectedDocLineageEpoch',
  'expectedDocumentId',
  'clientRuntimeVersion',
])('rejects an oversized %s claim', (field) => {
  const token = JSON.stringify({ [field]: 'x'.repeat(70 * 1024) });
  expect(parseHocuspocusAuthToken(token)).toBeUndefined();
});

describe('parseHocuspocusAuthToken connection type', () => {
  it('keeps other claims when an oversized connection type is marked invalid', () => {
    const parsed = parseHocuspocusAuthToken(
      JSON.stringify({ tabSessionId: 's-1', clientConnectionType: 'x'.repeat(70 * 1024) }),
    );
    expect(parsed?.tabSessionId).toBe('s-1');
    expect(parsed?.clientConnectionType).toBe('invalid');
  });

  it('a token carrying a connection type parses', () => {
    const parsed = parseHocuspocusAuthToken(
      JSON.stringify({
        clientProtocolVersion: 2,
        clientRuntimeVersion: '0.85.0',
        clientConnectionType: 'desktop',
      }),
    );
    expect(parsed?.clientConnectionType).toBe('desktop');
  });

  it('a token without a connection type parses', () => {
    const parsed = parseHocuspocusAuthToken(JSON.stringify({ tabSessionId: 's-1' }));
    expect(parsed).toBeDefined();
    expect(parsed?.clientConnectionType).toBeUndefined();
  });
});
