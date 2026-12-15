import { describe, expect, test, vi } from 'vitest';
import type { BrainApplication } from '../brain-application.ts';
import { BrainOperationError } from '../brain-operation-error.ts';
import { createDocExtensions } from '../doc-extensions.ts';
import { operationError } from '../public-api/operations.ts';
import { isRestoreSession } from '../restore-session.ts';
import type { PageWrite } from './context.ts';
import { restoreBrainVersion } from './versions.ts';

const docExtensions = createDocExtensions();

function page(
  application: Partial<BrainApplication>,
  attribution: PageWrite['attribution'],
): PageWrite {
  return {
    application: {
      docExtensions,
      signal: () => {},
      docRegistry: { folderGraph: () => [], idForName: () => undefined },
      ...application,
    } as unknown as BrainApplication,
    attribution,
    writerKey: attribution.actor,
    requestId: 'request-1',
  };
}

describe('restoring a version from a page write', () => {
  test("an agent's restore writes in a restore session of its own", async () => {
    const rollbackDocument = vi.fn(async (_input: { attribution: PageWrite['attribution'] }) => ({
      ok: true as const,
      version: 'epoch-1.8',
      restoredAt: '2026-11-06T00:00:00.000Z',
      source: '# Restored\n',
    }));
    const restored = await restoreBrainVersion(
      page({ rollbackDocument } as never, {
        actor: 'agent-claude-code',
        session: 'mcp-1',
        onBehalfOf: 'person',
        summary: undefined,
      }),
      { docName: 'notes/a', version: 'v-1' },
    );
    expect(restored).toEqual({
      version: 'epoch-1.8',
      restoredAt: '2026-11-06T00:00:00.000Z',
      source: '# Restored\n',
    });
    const [[{ attribution }]] = rollbackDocument.mock.calls;
    expect(attribution).toMatchObject({ actor: 'agent-claude-code', onBehalfOf: 'person' });
    expect(isRestoreSession(attribution.session)).toBe(true);
  });

  test('a missing version is refused as a missing version, not a missing document', async () => {
    const refusal = await restoreBrainVersion(
      page(
        { rollbackDocument: async () => ({ ok: false, reason: 'version-not-found' }) as never },
        { actor: 'person', session: 's', summary: undefined },
      ),
      { docName: 'notes/a', version: 'gone' },
    ).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(BrainOperationError);
    const notFound = vi.fn((options: object) => options);
    expect(operationError({ BAD_REQUEST: vi.fn(), NOT_FOUND: notFound }, refusal)).toMatchObject({
      message: 'Version not found.',
      data: { resource: 'version' },
    });
  });

  test('a document that cannot be opened for a restore answers retryable unavailability', async () => {
    const refusal = await restoreBrainVersion(
      page(
        {
          rollbackDocument: async () => ({ ok: false, reason: 'document-not-available' }) as never,
        },
        { actor: 'person', session: 's', summary: undefined },
      ),
      { docName: 'notes/a', version: 'v-1' },
    ).catch((error: unknown) => error);
    const unavailable = vi.fn((options: object) => options);
    expect(
      operationError(
        { BAD_REQUEST: vi.fn(), NOT_FOUND: vi.fn(), SERVICE_UNAVAILABLE: unavailable } as never,
        refusal,
      ),
    ).toMatchObject({ code: 'SERVICE_UNAVAILABLE', data: undefined });
  });
});
