import type { HocuspocusProvider } from '@hocuspocus/provider';
import { LINEAGE_DOC_ID_KEY } from '@inkeep/openknowledge-core';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { useCommentDocumentId } from './document-id';

function Value({ provider }: { provider: HocuspocusProvider }) {
  return <output>{useCommentDocumentId(provider) ?? 'missing'}</output>;
}

afterEach(() => cleanup());

describe('comment document identity', () => {
  test('updates when the cloud lifecycle map publishes the stable doc id', () => {
    const document = new Y.Doc();
    const provider = { document } as HocuspocusProvider;
    render(<Value provider={provider} />);
    expect(screen.getByRole('status').textContent).toBe('missing');

    act(() => document.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, 'doc-stable'));

    expect(screen.getByRole('status').textContent).toBe('doc-stable');
    document.destroy();
  });
});
