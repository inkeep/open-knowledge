import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { describe, expect, test } from 'vitest';
import type { StagedCommitOutcome } from './bash/commit-staged.ts';
import type { ExecCallDeps } from './bash/exec-call.ts';
import { refusalOf } from './bash/refusals.ts';
import {
  type PageOverTextSiblingDeps,
  placePageOverTextSibling,
} from './document-to-stored-file.ts';
import { parseDocId } from './storage/doc-id.ts';

const TEXT = storedDocumentPath('notes/run.sh');
const PAGE = {
  kind: 'create',
  path: storedDocumentPath('notes/run.sh.md'),
  content: '# Run\n',
} as const;
const CALLER = { attribution: { actor: 'agent-test', session: 'session-test' } };

function commitAnswered(outcome: StagedCommitOutcome): PageOverTextSiblingDeps {
  const queue = { enter: async () => outcome } as unknown as ExecCallDeps['queue'];
  return {
    docRegistry: {
      resolvePath: (path) =>
        path === TEXT
          ? { ok: true, id: parseDocId('doc-run'), path: TEXT }
          : { ok: false, reason: 'not-found' },
      pathForId: (id) => (id === 'doc-run' ? TEXT : undefined),
    } as PageOverTextSiblingDeps['docRegistry'],
    persistence: {
      readStoredHead: async () => ({ ok: true, content: '#!/bin/sh\necho run\n' }),
    } as unknown as PageOverTextSiblingDeps['persistence'],
    exec: () => ({ queue, commit: {} as ExecCallDeps['commit'] }),
    settleReceivedEdits: async () => {},
  };
}

describe('a page taking the name a text document holds', () => {
  test.each([
    ['document-busy', 'busy'],
    ['brain-changed', 'changed'],
  ] as const)('a commit refused as %s, which a retry clears, answers %s', async (code, reason) => {
    const placed = await placePageOverTextSibling(
      commitAnswered({ kind: 'refused', refusal: refusalOf(code, 'commit', TEXT) }),
      PAGE,
      CALLER,
    );

    expect(placed).toEqual({ ok: false, reason });
  });

  test('a commit refused for a reason a retry does not clear answers refused', async () => {
    const placed = await placePageOverTextSibling(
      commitAnswered({ kind: 'refused', refusal: refusalOf('name-collision', 'commit', TEXT) }),
      PAGE,
      CALLER,
    );

    expect(placed).toEqual({ ok: false, reason: 'refused' });
  });

  test('returns the new page identity from the commit that displaced the text document', async () => {
    const id = parseDocId('doc-page');
    const placed = await placePageOverTextSibling(
      commitAnswered({
        kind: 'committed',
        committed: [],
        docIds: new Map([[PAGE.path, { id, epoch: '1' }]]),
      }),
      PAGE,
      CALLER,
    );
    expect(placed).toMatchObject({ ok: true, id });
  });

  test('a page whose name no text document holds answers not-found', async () => {
    const placed = await placePageOverTextSibling(
      commitAnswered({ kind: 'committed', committed: [], docIds: new Map() }),
      { kind: 'create', path: storedDocumentPath('notes/other.md'), content: '' },
      CALLER,
    );

    expect(placed).toEqual({ ok: false, reason: 'not-found' });
  });
});
