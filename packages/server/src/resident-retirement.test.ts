import { type Connection, Document } from '@hocuspocus/server';
import { describe, expect, it, vi } from 'vitest';
import {
  createResidentRetirementOwner,
  describeResidentRetirementBlocks,
  isRecognizedResidentRetirement,
  RESIDENT_RETIREMENT_FAULT_LIMIT,
  RESIDENT_RETIREMENT_RETRY_CAP_MS,
  ResidentRetirementError,
  residentRetirementRetryDelayMs,
} from './resident-retirement.ts';
import { setRuntimeLoggerFactory } from './runtime-logger.ts';
import { parseDocId } from './storage/doc-id.ts';
import type { DocLifetime } from './storage/providers.ts';

const LIFETIME: DocLifetime = { docId: parseDocId('doc-1'), epoch: 'epoch-1' };

function rig(options: { readonly veto?: (document: Document) => boolean } = {}) {
  const documents = new Map<string, Document>();
  const unloads: Document[] = [];
  const host = {
    documents,
    shouldUnloadDocument: (document: Document) => document.getConnectionsCount() === 0,
    async unloadDocument(document: Document): Promise<void> {
      unloads.push(document);
      if (!host.shouldUnloadDocument(document)) return;
      if (options.veto?.(document) === true) return;
      if (documents.get(document.name) !== document) return;
      documents.delete(document.name);
      document.destroy();
    },
  };
  const closeForDocument = vi.fn(async (_document: Document) => {});
  let time = 0;
  const owner = createResidentRetirementOwner({
    host,
    sessions: { closeForDocument },
    now: () => time,
  });
  const advance = (ms: number) => {
    time += ms;
  };
  return { documents, unloads, owner, closeForDocument, advance };
}

function resident(name: string, bytes: string) {
  const document = new Document(name);
  document.getText('source').insert(0, bytes);
  return document;
}

function attach(document: Document) {
  const close = vi.fn();
  const connection = {
    close,
    messageAddress: document.name,
    send: vi.fn(),
  } as unknown as Connection;
  close.mockImplementation(() => {
    document.removeConnection(connection);
  });
  document.addConnection(connection);
  return close;
}

function stuck(document: Document) {
  const close = vi.fn();
  const connection = {
    close,
    messageAddress: document.name,
    send: vi.fn(),
  } as unknown as Connection;
  document.addConnection(connection);
  return { connection, close };
}

function retire(
  owner: ReturnType<typeof rig>['owner'],
  document: Document,
  name: string,
  lifetime: DocLifetime = LIFETIME,
) {
  owner.record({ document, name, lifetime, removal: 'deleted-upstream', cause: 'veto' });
}

describe('resident retirement owner', () => {
  it('recognizes only a well-formed nonempty pending report without genuine faults', () => {
    expect(
      isRecognizedResidentRetirement(
        new ResidentRetirementError(
          [
            {
              name: 'page',
              docId: 'doc-1',
              epoch: 'epoch-1',
              removal: 'deleted-upstream',
              reason: 'veto',
              attempts: 1,
              faults: 0,
              failed: false,
            },
          ],
          [],
          'blocked',
        ),
      ),
    ).toBe(true);
    expect(isRecognizedResidentRetirement(new ResidentRetirementError([], [], 'blocked'))).toBe(
      false,
    );
    expect(
      isRecognizedResidentRetirement(
        new ResidentRetirementError(
          [
            {
              name: '',
              docId: 'doc-1',
              epoch: 'epoch-1',
              removal: 'deleted-upstream',
              reason: 'veto',
              attempts: 1,
              faults: 0,
              failed: false,
            },
          ],
          [],
          'blocked',
        ),
      ),
    ).toBe(false);
    expect(
      isRecognizedResidentRetirement(
        new ResidentRetirementError(
          [
            {
              name: 'page',
              docId: 'doc-1',
              epoch: '',
              removal: 'deleted-upstream',
              reason: 'veto',
              attempts: 1,
              faults: 0,
              failed: false,
            },
          ],
          [],
          'blocked',
        ),
      ),
    ).toBe(false);
    expect(
      isRecognizedResidentRetirement(
        new ResidentRetirementError(
          [
            {
              name: 'page',
              docId: 'doc-1',
              epoch: 'epoch-1',
              removal: 'deleted-upstream',
              reason: 'veto',
              attempts: -1,
              faults: 0,
              failed: false,
            },
          ],
          [],
          'blocked',
        ),
      ),
    ).toBe(false);
    expect(
      isRecognizedResidentRetirement(new ResidentRetirementError([], [new Error('failed')], 'x')),
    ).toBe(false);
    expect(
      isRecognizedResidentRetirement(
        new ResidentRetirementError(
          [
            {
              name: 'page',
              docId: 'doc-1',
              epoch: 'epoch-1',
              removal: 'deleted-upstream',
              reason: 'veto',
              attempts: 1,
              faults: 0,
              failed: false,
            },
          ],
          [new Error('mixed')],
          'blocked',
        ),
      ),
    ).toBe(false);
    expect(
      isRecognizedResidentRetirement(
        new ResidentRetirementError(
          [
            {
              name: 'page',
              docId: 'doc-1',
              epoch: 'epoch-1',
              removal: 'deleted-upstream',
              reason: 'veto',
              attempts: 1,
              faults: -1,
              failed: false,
            },
          ],
          [],
          'blocked',
        ),
      ),
    ).toBe(false);
    expect(isRecognizedResidentRetirement(new Error('x'))).toBe(false);
    expect(
      isRecognizedResidentRetirement(
        new ResidentRetirementError(
          [
            {
              name: 'dest',
              docId: undefined,
              epoch: undefined,
              removal: undefined,
              reason: 'veto',
              attempts: 1,
              faults: 0,
              failed: false,
            },
          ],
          [],
          'blocked',
        ),
      ),
    ).toBe(true);
    expect(
      isRecognizedResidentRetirement(
        new ResidentRetirementError(
          [
            {
              name: 'dest',
              docId: 'doc-1',
              epoch: undefined,
              removal: undefined,
              reason: 'veto',
              attempts: 1,
              faults: 0,
              failed: false,
            },
          ],
          [],
          'blocked',
        ),
      ),
    ).toBe(false);
  });

  it('closes the recorded object, not the object that now holds its name and pair, and reports the copied pair', async () => {
    const { documents, unloads, owner, closeForDocument } = rig();
    const retired = resident('page', 'A bytes');
    const replacement = resident('page', 'B bytes');
    const replacementClose = attach(replacement);
    documents.set('page', replacement);
    const producerPair: DocLifetime = { docId: LIFETIME.docId, epoch: LIFETIME.epoch };
    retire(owner, retired, 'page', producerPair);
    (producerPair as { epoch: string }).epoch = 'producer-mutated';

    await expect(owner.drain()).resolves.toEqual({
      retired: [],
      blocked: [
        {
          name: 'page',
          docId: 'doc-1',
          epoch: 'epoch-1',
          removal: 'deleted-upstream',
          reason: 'veto',
          attempts: 1,
          faults: 1,
          failed: false,
        },
      ],
    });
    expect(documents.get('page')).toBe(replacement);
    expect(replacement.isDestroyed).toBe(false);
    expect(replacementClose).not.toHaveBeenCalled();
    expect(replacement.getText('source').toString()).toBe('B bytes');
    expect(replacement.getConnectionsCount()).toBe(1);
    expect(unloads).toEqual([]);
    expect(closeForDocument.mock.calls.map(([document]) => document)).toEqual([retired]);

    retired.destroy();
    await expect(owner.drain()).resolves.toEqual({ retired: ['page'], blocked: [] });
    expect(documents.get('page')).toBe(replacement);
    expect(replacement.isDestroyed).toBe(false);
    expect(replacementClose).not.toHaveBeenCalled();
    expect(replacement.getText('source').toString()).toBe('B bytes');
    expect(unloads).toEqual([]);
    expect(closeForDocument.mock.calls.map(([document]) => document)).toEqual([retired]);
    expect(owner.report()).toEqual({ retired: [], blocked: [] });
  });

  it('keeps a vetoed retirement pending with one attempt per drain and drops it only after the veto ends', async () => {
    let vetoed = true;
    const { documents, unloads, owner, closeForDocument } = rig({
      veto: (document) => document.name === 'page' && vetoed,
    });
    const retired = resident('page', 'A bytes');
    const closeConnection = attach(retired);
    documents.set('page', retired);
    retire(owner, retired, 'page');

    const first = await owner.drain();
    expect(first).toEqual({
      retired: [],
      blocked: [
        expect.objectContaining({
          name: 'page',
          docId: 'doc-1',
          epoch: 'epoch-1',
          reason: 'veto',
          attempts: 1,
        }),
      ],
    });
    expect(closeConnection).toHaveBeenCalledTimes(1);
    expect(documents.get('page')).toBe(retired);
    expect(retired.isDestroyed).toBe(false);
    expect(retired.getConnectionsCount()).toBe(0);
    expect(unloads).toEqual([retired]);

    const second = await owner.drain();
    expect(second.blocked).toEqual([expect.objectContaining({ name: 'page', attempts: 2 })]);
    expect(documents.get('page')).toBe(retired);
    expect(unloads).toEqual([retired, retired]);

    retire(owner, retired, 'page');
    expect(owner.report().blocked).toEqual([
      expect.objectContaining({ name: 'page', attempts: 2 }),
    ]);

    vetoed = false;
    await expect(owner.drain()).resolves.toEqual({ retired: ['page'], blocked: [] });
    expect(documents.has('page')).toBe(false);
    expect(retired.isDestroyed).toBe(true);
    expect(unloads).toEqual([retired, retired, retired]);
    expect(closeForDocument.mock.calls.map(([document]) => document)).toEqual([
      retired,
      retired,
      retired,
    ]);
  });

  it('attempts only the names one call owns and leaves other pending retirements untouched', async () => {
    const { documents, owner, closeForDocument } = rig();
    const mine = resident('page', 'A bytes');
    const other = resident('other', 'C bytes');
    documents.set('page', mine);
    documents.set('other', other);
    retire(owner, mine, 'page');
    retire(owner, other, 'other', { docId: parseDocId('doc-2'), epoch: 'epoch-2' });

    await expect(owner.drain(new Set(['page']))).resolves.toEqual({
      retired: ['page'],
      blocked: [expect.objectContaining({ name: 'other', docId: 'doc-2', epoch: 'epoch-2' })],
    });
    expect(documents.has('page')).toBe(false);
    expect(documents.get('other')).toBe(other);
    expect(other.isDestroyed).toBe(false);
    expect(closeForDocument.mock.calls.map(([document]) => document)).toEqual([mine]);
  });

  it('a faulting retirement neither rejects the drain nor stops a later healthy retirement', async () => {
    const { documents, unloads, owner, closeForDocument } = rig();
    const detached = resident('page', 'A bytes');
    const healthy = resident('other', 'C bytes');
    documents.set('other', healthy);
    retire(owner, detached, 'page');
    retire(owner, healthy, 'other', { docId: parseDocId('doc-2'), epoch: 'epoch-2' });

    await expect(owner.drain()).resolves.toEqual({
      retired: ['other'],
      blocked: [
        expect.objectContaining({
          name: 'page',
          docId: 'doc-1',
          epoch: 'epoch-1',
          attempts: 1,
          faults: 1,
          failed: false,
        }),
      ],
    });
    expect(closeForDocument.mock.calls.map(([document]) => document)).toEqual([detached, healthy]);
    expect(unloads).toEqual([healthy]);
    expect(healthy.isDestroyed).toBe(true);
    expect(documents.has('other')).toBe(false);
    expect(detached.isDestroyed).toBe(false);
  });

  it('a rejected session close still resets the connections and unloads the page in the same attempt', async () => {
    const { documents, unloads, owner, closeForDocument } = rig();
    const page = resident('page', 'A bytes');
    const closeConnection = attach(page);
    documents.set('page', page);
    retire(owner, page, 'page');
    const refusal = new Error('the session manager refused to close');
    closeForDocument.mockRejectedValueOnce(refusal);
    const warnings: { data: unknown; message: string }[] = [];
    const previous = setRuntimeLoggerFactory((name) => ({
      error: () => {},
      warn: (data, message) => {
        if (name === 'resident-retirement') warnings.push({ data, message });
      },
      info: () => {},
      debug: () => {},
    }));
    try {
      await expect(owner.drain()).resolves.toEqual({ retired: ['page'], blocked: [] });
    } finally {
      setRuntimeLoggerFactory(previous);
    }
    expect(warnings).toEqual([
      {
        data: {
          err: refusal,
          name: 'page',
          docId: 'doc-1',
          epoch: 'epoch-1',
          attempts: 1,
          stepFaults: 1,
        },
        message:
          'A resident retirement faulted during its close sequence; the page settled and retired',
      },
    ]);
    expect(closeConnection).toHaveBeenCalledTimes(1);
    expect(unloads).toEqual([page]);
    expect(page.isDestroyed).toBe(true);
    expect(documents.has('page')).toBe(false);
  });

  it('counts a rejected session close on a page that stays loaded as a fault and keeps it held', async () => {
    let vetoed = true;
    const { documents, unloads, owner, closeForDocument, advance } = rig({ veto: () => vetoed });
    const page = resident('page', 'A bytes');
    documents.set('page', page);
    retire(owner, page, 'page');
    closeForDocument.mockRejectedValueOnce(new Error('the session manager refused to close'));

    await expect(owner.drain()).resolves.toEqual({
      retired: [],
      blocked: [expect.objectContaining({ name: 'page', attempts: 1, faults: 1, failed: false })],
    });
    expect(unloads).toEqual([page]);
    expect(documents.get('page')).toBe(page);
    expect(page.isDestroyed).toBe(false);

    vetoed = false;
    advance(residentRetirementRetryDelayMs(1));
    await expect(owner.drain()).resolves.toEqual({ retired: ['page'], blocked: [] });
    expect(page.isDestroyed).toBe(true);
  });

  it('spaces the attempts after a fault so a burst of passes cannot spend the fault limit', async () => {
    const { owner, closeForDocument, advance } = rig();
    const page = resident('page', 'A bytes');
    retire(owner, page, 'page');

    for (let pass = 0; pass < RESIDENT_RETIREMENT_FAULT_LIMIT * 2; pass += 1) await owner.drain();
    expect(closeForDocument).toHaveBeenCalledTimes(1);
    expect(owner.report().blocked).toEqual([
      expect.objectContaining({ attempts: 1, faults: 1, failed: false }),
    ]);

    advance(residentRetirementRetryDelayMs(1) - 1);
    await owner.drain();
    expect(closeForDocument).toHaveBeenCalledTimes(1);

    advance(1);
    await owner.drain();
    expect(closeForDocument).toHaveBeenCalledTimes(2);
    expect(owner.report().blocked).toEqual([
      expect.objectContaining({ attempts: 2, faults: 2, failed: false }),
    ]);
  });

  it('resets the consecutive fault count when an attempt completes as blocked', async () => {
    let vetoed = true;
    const { documents, owner, advance } = rig({ veto: () => vetoed });
    const page = resident('page', 'A bytes');
    retire(owner, page, 'page');

    await owner.drain();
    advance(RESIDENT_RETIREMENT_RETRY_CAP_MS);
    await owner.drain();
    expect(owner.report().blocked).toEqual([
      expect.objectContaining({ attempts: 2, faults: 2, failed: false }),
    ]);

    documents.set('page', page);
    advance(RESIDENT_RETIREMENT_RETRY_CAP_MS);
    await owner.drain();
    expect(owner.report().blocked).toEqual([
      expect.objectContaining({ attempts: 3, faults: 0, failed: false }),
    ]);

    documents.delete('page');
    await owner.drain();
    advance(RESIDENT_RETIREMENT_RETRY_CAP_MS);
    await owner.drain();
    expect(owner.report().blocked).toEqual([
      expect.objectContaining({ attempts: 5, faults: 2, failed: false }),
    ]);

    vetoed = false;
    documents.set('page', page);
    advance(RESIDENT_RETIREMENT_RETRY_CAP_MS);
    await expect(owner.drain()).resolves.toEqual({ retired: ['page'], blocked: [] });
  });

  it('marks a retirement failed after the fault limit, retries it only at the capped interval, and retires it once it settles', async () => {
    const { owner, closeForDocument, unloads, advance } = rig();
    const page = resident('page', 'A bytes');
    const { connection, close } = stuck(page);
    retire(owner, page, 'page');

    for (let pass = 1; pass <= RESIDENT_RETIREMENT_FAULT_LIMIT; pass += 1) {
      await expect(owner.drain()).resolves.toEqual({
        retired: [],
        blocked: [
          expect.objectContaining({
            name: 'page',
            attempts: pass,
            faults: pass,
            failed: pass === RESIDENT_RETIREMENT_FAULT_LIMIT,
          }),
        ],
      });
      advance(residentRetirementRetryDelayMs(pass));
    }
    expect(closeForDocument).toHaveBeenCalledTimes(RESIDENT_RETIREMENT_FAULT_LIMIT);
    expect(close).toHaveBeenCalledTimes(RESIDENT_RETIREMENT_FAULT_LIMIT);

    advance(
      RESIDENT_RETIREMENT_RETRY_CAP_MS -
        residentRetirementRetryDelayMs(RESIDENT_RETIREMENT_FAULT_LIMIT) -
        1,
    );
    await owner.drain();
    expect(closeForDocument).toHaveBeenCalledTimes(RESIDENT_RETIREMENT_FAULT_LIMIT);

    advance(1);
    await expect(owner.drain()).resolves.toEqual({
      retired: [],
      blocked: [
        expect.objectContaining({
          attempts: RESIDENT_RETIREMENT_FAULT_LIMIT + 1,
          faults: RESIDENT_RETIREMENT_FAULT_LIMIT + 1,
          failed: true,
        }),
      ],
    });
    expect(closeForDocument).toHaveBeenCalledTimes(RESIDENT_RETIREMENT_FAULT_LIMIT + 1);
    expect(close).toHaveBeenCalledTimes(RESIDENT_RETIREMENT_FAULT_LIMIT + 1);

    page.destroy();
    await expect(owner.drain()).resolves.toEqual({
      retired: [],
      blocked: [expect.objectContaining({ name: 'page', failed: true })],
    });

    page.removeConnection(connection);
    await expect(owner.drain()).resolves.toEqual({ retired: ['page'], blocked: [] });
    expect(closeForDocument).toHaveBeenCalledTimes(RESIDENT_RETIREMENT_FAULT_LIMIT + 1);
    expect(unloads).toEqual([]);
    expect(owner.report()).toEqual({ retired: [], blocked: [] });
  });

  it('a failed retirement keeps an owner-run path to retirement once its fault clears', async () => {
    let vetoed = true;
    const { documents, owner, closeForDocument, advance } = rig({ veto: () => vetoed });
    const page = resident('page', 'A bytes');
    documents.set('page', page);
    retire(owner, page, 'page');
    closeForDocument.mockRejectedValue(new Error('the session manager refused to close'));

    for (let pass = 1; pass <= RESIDENT_RETIREMENT_FAULT_LIMIT; pass += 1) {
      await owner.drain();
      advance(residentRetirementRetryDelayMs(pass));
    }
    expect(owner.report().blocked).toEqual([
      expect.objectContaining({ faults: RESIDENT_RETIREMENT_FAULT_LIMIT, failed: true }),
    ]);

    closeForDocument.mockResolvedValue(undefined);
    advance(RESIDENT_RETIREMENT_RETRY_CAP_MS);
    await owner.drain();
    expect(owner.report().blocked).toEqual([expect.objectContaining({ faults: 0, failed: false })]);

    vetoed = false;
    await expect(owner.drain()).resolves.toEqual({ retired: ['page'], blocked: [] });
    expect(page.isDestroyed).toBe(true);
    expect(documents.has('page')).toBe(false);
  });

  it('describes a pending retirement as retried by the next pass and a failed one by what releases it', () => {
    expect(
      describeResidentRetirementBlocks([
        { name: 'kept', failed: false },
        { name: 'stuck', failed: true },
      ]),
    ).toBe(
      `documents whose retirement is pending (retried by the next file sync pass): kept; documents whose retirement failed (retried every ${RESIDENT_RETIREMENT_RETRY_CAP_MS / 60_000} minutes with each fault logged by resident-retirement; restarting the server always releases it, and it may release sooner once every editor and agent connection to the document closes): stuck`,
    );
  });
});
