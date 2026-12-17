import { describe, expect, test } from 'vitest';
import { z } from 'zod';
import { CLOUD_CREATION_SETTLES_WITHIN_MS } from './cloud-creation-window';
import {
  holdsUnacknowledgedWriting,
  NO_PENDING_BRAINS,
  type PendingBrainEvent,
  type PendingBrainIdentity,
  type PendingBrainRecord,
  type PendingBrainServerAnswer,
  pagesMadeDuringPendingSetup,
  pendingBrainHoldsCopy,
  pendingBrainRecordSchema,
  pendingWritingCopyKey,
  routePendingBrain,
  transitionPendingBrains,
} from './pending-brain-record-state';

const roadmap: PendingBrainIdentity = {
  brainId: 'brain-roadmap',
  workspaceId: 'w1',
  workspaceAlias: 'acme',
  alias: 'roadmap',
  name: 'Roadmap',
  description: '',
  createdAt: 1_000,
  audience: 'team',
};

const lab: PendingBrainIdentity = {
  ...roadmap,
  brainId: 'brain-lab',
  alias: 'lab',
  name: 'Lab',
};

const roadmapStored = { ...roadmap, operationId: roadmap.brainId };

function run(...events: PendingBrainEvent[]): readonly PendingBrainRecord[] {
  return events.reduce(transitionPendingBrains, NO_PENDING_BRAINS);
}

const at = { workspaceAlias: 'acme', alias: 'roadmap' };
const soon = roadmap.createdAt + 1_000;

describe('records shared with a tab of the previous build', () => {
  const previousIdentity = {
    brainId: z.string().min(1),
    operationId: z.string().min(1),
    workspaceId: z.string().min(1),
    workspaceAlias: z.string().min(1),
    alias: z.string().min(1),
    name: z.string(),
    createdAt: z.number(),
    audience: z.enum(['team', 'restricted']),
  };
  const previousBuildRecords = z.array(
    z.discriminatedUnion('phase', [
      z.object({
        ...previousIdentity,
        phase: z.literal('accepted'),
        wroteAt: z.number().nullable(),
        pages: z.array(z.string().min(1)).optional(),
      }),
      z.object({
        ...previousIdentity,
        phase: z.literal('ready'),
        wroteAt: z.number().nullable(),
        pages: z.array(z.string().min(1)).optional(),
      }),
      z.object({
        ...previousIdentity,
        phase: z.literal('failed'),
        wroteAt: z.number(),
        failure: z.enum(['setup-failed', 'brain-replaced']),
        carriedTo: z
          .object({
            brainId: previousIdentity.brainId,
            workspaceAlias: previousIdentity.workspaceAlias,
            alias: previousIdentity.alias,
            name: previousIdentity.name,
            deliveredCopies: z.array(z.string().min(1)).optional(),
          })
          .optional(),
      }),
    ]),
  );

  test('the stored records this build writes still parse with the previous build schema', () => {
    const stored = pendingBrainRecordSchema.parse({
      ...lab,
      operationId: 'op-lab',
      phase: 'ready',
      wroteAt: null,
    });
    const written = [
      { kind: 'accepted', brain: roadmap },
      { kind: 'wrote', brainId: roadmap.brainId, at: soon },
      { kind: 'failed', brainId: roadmap.brainId, failure: 'setup-failed' },
      { kind: 'carry-failed', brainId: roadmap.brainId, carriedTo: lab },
      {
        kind: 'copy-delivered',
        brainId: roadmap.brainId,
        toBrainId: lab.brainId,
        copyKey: pendingWritingCopyKey({ branch: 'main', documentPath: 'alpha' }),
        renamedTo: 'alpha-1',
      },
    ] as const satisfies readonly PendingBrainEvent[];
    let records: readonly PendingBrainRecord[] = [stored];
    for (const event of written) {
      records = transitionPendingBrains(records, event);
      expect(previousBuildRecords.safeParse(JSON.parse(JSON.stringify(records))).success).toBe(
        true,
      );
    }
  });

  test('a record a previous build wrote keeps its operationId when this build rewrites it', () => {
    const stored = pendingBrainRecordSchema.parse({
      ...roadmap,
      operationId: 'op-roadmap',
      phase: 'accepted',
      wroteAt: null,
    });
    const [rewritten] = transitionPendingBrains([stored], {
      kind: 'wrote',
      brainId: roadmap.brainId,
      at: soon,
    });
    expect(rewritten).toMatchObject({ operationId: 'op-roadmap', wroteAt: soon });
  });
});
const afterTheCreationWindow = roadmap.createdAt + CLOUD_CREATION_SETTLES_WITHIN_MS + 1;

describe('the pending Brain record', () => {
  test('a repeated acceptance of a recorded Brain changes nothing', () => {
    const failed = run(
      { kind: 'accepted', brain: roadmap },
      { kind: 'wrote', brainId: roadmap.brainId, at: 5 },
      { kind: 'failed', brainId: roadmap.brainId, failure: 'setup-failed' },
    );
    expect(transitionPendingBrains(failed, { kind: 'accepted', brain: roadmap })).toBe(failed);
    const wrote = run(
      { kind: 'accepted', brain: roadmap },
      { kind: 'wrote', brainId: roadmap.brainId, at: 5 },
    );
    expect(transitionPendingBrains(wrote, { kind: 'accepted', brain: roadmap })).toBe(wrote);
  });

  test('starts accepted with no writing, and keeps the time of the first writing only', () => {
    expect(run({ kind: 'accepted', brain: roadmap })).toEqual([
      { ...roadmapStored, phase: 'accepted', wroteAt: null },
    ]);
    expect(
      run(
        { kind: 'accepted', brain: roadmap },
        { kind: 'wrote', brainId: roadmap.brainId, at: 5 },
        { kind: 'wrote', brainId: roadmap.brainId, at: 9 },
      ),
    ).toEqual([{ ...roadmapStored, phase: 'accepted', wroteAt: 5 }]);
  });

  test('moves to ready, and is gone once its writing is synced', () => {
    const ready = run(
      { kind: 'accepted', brain: roadmap },
      { kind: 'wrote', brainId: roadmap.brainId, at: 5 },
      { kind: 'ready', brainId: roadmap.brainId },
    );
    expect(ready).toEqual([{ ...roadmapStored, phase: 'ready', wroteAt: 5 }]);
    expect(
      transitionPendingBrains(ready, {
        kind: 'synced',
        brainId: roadmap.brainId,
        settledPages: [],
      }),
    ).toEqual([]);
  });

  test('is not synced before it is ready', () => {
    const accepted = run({ kind: 'accepted', brain: roadmap });
    expect(
      transitionPendingBrains(accepted, {
        kind: 'synced',
        brainId: roadmap.brainId,
        settledPages: [],
      }),
    ).toBe(accepted);
  });

  test('keeps the names of the pages made during setup, following their renames and deletions', () => {
    const made = run(
      { kind: 'accepted', brain: roadmap },
      { kind: 'page-made', brainId: roadmap.brainId, documentPath: 'untitled' },
      { kind: 'page-made', brainId: roadmap.brainId, documentPath: 'plan' },
      { kind: 'page-made', brainId: roadmap.brainId, documentPath: 'untitled' },
      {
        kind: 'page-changed',
        brainId: roadmap.brainId,
        fromDocumentPath: 'untitled',
        toDocumentPath: 'Ideas',
      },
      {
        kind: 'page-changed',
        brainId: roadmap.brainId,
        fromDocumentPath: 'plan',
        toDocumentPath: null,
      },
      {
        kind: 'page-changed',
        brainId: roadmap.brainId,
        fromDocumentPath: 'elsewhere',
        toDocumentPath: 'x',
      },
      { kind: 'ready', brainId: roadmap.brainId },
      { kind: 'page-made', brainId: roadmap.brainId, documentPath: 'late' },
    );

    expect(made).toEqual([
      { ...roadmapStored, phase: 'ready', wroteAt: null, pages: ['Ideas', 'late'] },
    ]);
    expect(pagesMadeDuringPendingSetup(made, roadmap.brainId)).toEqual(['Ideas', 'late']);
    expect(pagesMadeDuringPendingSetup(made, lab.brainId)).toEqual([]);
  });

  test('once ready, stays until every page made during setup is settled, whether or not the server created it', () => {
    const ready = run(
      { kind: 'accepted', brain: roadmap },
      { kind: 'page-made', brainId: roadmap.brainId, documentPath: 'untitled' },
      { kind: 'ready', brainId: roadmap.brainId },
    );

    expect(
      transitionPendingBrains(ready, {
        kind: 'synced',
        brainId: roadmap.brainId,
        settledPages: [],
      }),
    ).toBe(ready);
    const madeElsewhere = transitionPendingBrains(ready, {
      kind: 'page-made',
      brainId: roadmap.brainId,
      documentPath: 'second',
    });
    const owed = transitionPendingBrains(madeElsewhere, {
      kind: 'synced',
      brainId: roadmap.brainId,
      settledPages: ['untitled'],
    });
    expect(owed).toEqual([{ ...roadmapStored, phase: 'ready', wroteAt: null, pages: ['second'] }]);
    expect(
      transitionPendingBrains(owed, {
        kind: 'synced',
        brainId: roadmap.brainId,
        settledPages: ['second'],
      }),
    ).toEqual([]);
  });

  test('a failed setup forgets the pages made during it, and a failed record takes no new ones', () => {
    const failed = run(
      { kind: 'accepted', brain: roadmap },
      { kind: 'wrote', brainId: roadmap.brainId, at: 5 },
      { kind: 'page-made', brainId: roadmap.brainId, documentPath: 'untitled' },
      { kind: 'failed', brainId: roadmap.brainId, failure: 'setup-failed' },
    );

    expect(failed).toEqual([
      { ...roadmapStored, phase: 'failed', wroteAt: 5, failure: 'setup-failed' },
    ]);
    expect(
      transitionPendingBrains(failed, {
        kind: 'page-made',
        brainId: roadmap.brainId,
        documentPath: 'later',
      }),
    ).toBe(failed);
    expect(pagesMadeDuringPendingSetup(failed, roadmap.brainId)).toEqual([]);
  });

  test('a record stored before it kept descriptions reads back with an empty one', () => {
    const { description: _description, ...older } = roadmapStored;
    const stored = { ...older, phase: 'accepted', wroteAt: null };

    expect(pendingBrainRecordSchema.parse(stored)).toEqual({ ...stored, description: '' });
  });

  test('a record stored before it kept page names still reads, with none', () => {
    const stored = { ...roadmapStored, phase: 'accepted', wroteAt: null };

    expect(pendingBrainRecordSchema.parse(stored)).toEqual(stored);
    expect(
      pagesMadeDuringPendingSetup([pendingBrainRecordSchema.parse(stored)], roadmap.brainId),
    ).toEqual([]);
  });

  test('a failed setup keeps a record that holds writing, and drops one that holds none', () => {
    expect(
      run(
        { kind: 'accepted', brain: roadmap },
        { kind: 'wrote', brainId: roadmap.brainId, at: 5 },
        { kind: 'failed', brainId: roadmap.brainId, failure: 'setup-failed' },
      ),
    ).toEqual([{ ...roadmapStored, phase: 'failed', wroteAt: 5, failure: 'setup-failed' }]);
    expect(
      run(
        { kind: 'accepted', brain: roadmap },
        { kind: 'failed', brainId: roadmap.brainId, failure: 'setup-failed' },
      ),
    ).toEqual([]);
  });

  test('a failed record stays failed: neither ready, synced nor further writing moves it', () => {
    const failed = run(
      { kind: 'accepted', brain: roadmap },
      { kind: 'wrote', brainId: roadmap.brainId, at: 5 },
      { kind: 'failed', brainId: roadmap.brainId, failure: 'setup-failed' },
    );
    for (const event of [
      { kind: 'ready', brainId: roadmap.brainId },
      { kind: 'synced', brainId: roadmap.brainId, settledPages: [] },
      { kind: 'wrote', brainId: roadmap.brainId, at: 9 },
      { kind: 'failed', brainId: roadmap.brainId, failure: 'brain-replaced' },
    ] as const)
      expect(transitionPendingBrains(failed, event)).toBe(failed);
    expect(
      transitionPendingBrains(failed, { kind: 'discarded', brainId: roadmap.brainId }),
    ).toEqual([]);
  });

  test('a failed record remembers the Brain made again to take its writing, and nothing else does', () => {
    const carriedTo = { brainId: lab.brainId, workspaceAlias: 'acme', alias: 'lab', name: 'Lab' };
    const failed = run(
      { kind: 'accepted', brain: roadmap },
      { kind: 'wrote', brainId: roadmap.brainId, at: 5 },
      { kind: 'failed', brainId: roadmap.brainId, failure: 'setup-failed' },
    );
    const remembered = transitionPendingBrains(failed, {
      kind: 'carry-failed',
      brainId: roadmap.brainId,
      carriedTo,
    });
    expect(remembered).toEqual([
      { ...roadmapStored, phase: 'failed', wroteAt: 5, failure: 'setup-failed', carriedTo },
    ]);
    expect(pendingBrainRecordSchema.parse(JSON.parse(JSON.stringify(remembered[0])))).toEqual(
      remembered[0],
    );
    const settingUp = run(
      { kind: 'accepted', brain: roadmap },
      { kind: 'wrote', brainId: roadmap.brainId, at: 5 },
    );
    expect(
      transitionPendingBrains(settingUp, {
        kind: 'carry-failed',
        brainId: roadmap.brainId,
        carriedTo,
      }),
    ).toBe(settingUp);
  });

  test('a failed record remembers which source copies reached the Brain made again, and forgets them when another Brain takes over', () => {
    const carriedTo = { brainId: lab.brainId, workspaceAlias: 'acme', alias: 'lab', name: 'Lab' };
    const alpha = pendingWritingCopyKey({ branch: 'main', documentPath: 'alpha' });
    const beta = pendingWritingCopyKey({ branch: 'main', documentPath: 'beta' });
    const delivered = run(
      { kind: 'accepted', brain: roadmap },
      { kind: 'wrote', brainId: roadmap.brainId, at: 5 },
      { kind: 'failed', brainId: roadmap.brainId, failure: 'setup-failed' },
      { kind: 'carry-failed', brainId: roadmap.brainId, carriedTo },
      {
        kind: 'copy-delivered',
        brainId: roadmap.brainId,
        toBrainId: lab.brainId,
        copyKey: alpha,
        renamedTo: 'alpha-1',
      },
      {
        kind: 'copy-delivered',
        brainId: roadmap.brainId,
        toBrainId: lab.brainId,
        copyKey: alpha,
        renamedTo: 'alpha-2',
      },
      {
        kind: 'copy-delivered',
        brainId: roadmap.brainId,
        toBrainId: lab.brainId,
        copyKey: beta,
        renamedTo: undefined,
      },
    );
    expect(delivered).toEqual([
      expect.objectContaining({
        carriedTo: {
          ...carriedTo,
          deliveredCopies: [alpha, beta],
          renamedCopies: { [alpha]: 'alpha-1' },
        },
      }),
    ]);
    expect(pendingBrainRecordSchema.parse(JSON.parse(JSON.stringify(delivered[0])))).toEqual(
      delivered[0],
    );
    const other = { ...carriedTo, brainId: 'brain-other', alias: 'other' };
    expect(
      transitionPendingBrains(delivered, {
        kind: 'carry-failed',
        brainId: roadmap.brainId,
        carriedTo: other,
      }),
    ).toEqual([expect.objectContaining({ carriedTo: other })]);
  });

  test('drops a delivery note for a Brain that is no longer the one the writing waits for', () => {
    const carriedTo = { brainId: lab.brainId, workspaceAlias: 'acme', alias: 'lab', name: 'Lab' };
    const linked = run(
      { kind: 'accepted', brain: roadmap },
      { kind: 'wrote', brainId: roadmap.brainId, at: 5 },
      { kind: 'failed', brainId: roadmap.brainId, failure: 'setup-failed' },
      { kind: 'carry-failed', brainId: roadmap.brainId, carriedTo },
    );
    expect(
      transitionPendingBrains(linked, {
        kind: 'copy-delivered',
        brainId: roadmap.brainId,
        toBrainId: 'brain-other',
        copyKey: pendingWritingCopyKey({ branch: 'main', documentPath: 'alpha' }),
        renamedTo: 'alpha-1',
      }),
    ).toBe(linked);
  });

  test('events for one Brain leave the others alone, and an unknown Brain changes nothing', () => {
    const both = run({ kind: 'accepted', brain: roadmap }, { kind: 'accepted', brain: lab });
    expect(transitionPendingBrains(both, { kind: 'ready', brainId: 'brain-unknown' })).toBe(both);
    expect(transitionPendingBrains(both, { kind: 'discarded', brainId: lab.brainId })).toEqual([
      { ...roadmapStored, phase: 'accepted', wroteAt: null },
    ]);
  });

  test('holds the local copy while the Brain has a pending record', () => {
    const ready = run(
      { kind: 'accepted', brain: roadmap },
      { kind: 'wrote', brainId: roadmap.brainId, at: 5 },
      { kind: 'ready', brainId: roadmap.brainId },
    );
    expect(pendingBrainHoldsCopy(ready, roadmap.brainId)).toBe(true);
    const failed = run(
      { kind: 'accepted', brain: roadmap },
      { kind: 'wrote', brainId: roadmap.brainId, at: 5 },
      { kind: 'failed', brainId: roadmap.brainId, failure: 'setup-failed' },
    );
    expect(pendingBrainHoldsCopy(run({ kind: 'accepted', brain: roadmap }), roadmap.brainId)).toBe(
      true,
    );
    expect(pendingBrainHoldsCopy(failed, roadmap.brainId)).toBe(true);
    expect(pendingBrainHoldsCopy(failed, lab.brainId)).toBe(false);
    expect(pendingBrainHoldsCopy(NO_PENDING_BRAINS, roadmap.brainId)).toBe(false);
  });

  test('counts writing as unacknowledged while setting up or ready, but not once failed or before any writing', () => {
    const wrote = run(
      { kind: 'accepted', brain: roadmap },
      { kind: 'wrote', brainId: roadmap.brainId, at: 5 },
    );
    expect(holdsUnacknowledgedWriting(run({ kind: 'accepted', brain: roadmap }))).toBe(false);
    expect(holdsUnacknowledgedWriting(wrote)).toBe(true);
    expect(
      holdsUnacknowledgedWriting(
        transitionPendingBrains(wrote, { kind: 'ready', brainId: roadmap.brainId }),
      ),
    ).toBe(true);
    expect(
      holdsUnacknowledgedWriting(
        transitionPendingBrains(wrote, {
          kind: 'failed',
          brainId: roadmap.brainId,
          failure: 'setup-failed',
        }),
      ),
    ).toBe(false);
  });
});

describe('routing a path that has a pending Brain record', () => {
  const settingUp = run(
    { kind: 'accepted', brain: roadmap },
    { kind: 'wrote', brainId: roadmap.brainId, at: 5 },
  );

  test('routes as the server says when no record is at the path', () => {
    expect(
      routePendingBrain(
        settingUp,
        { workspaceAlias: 'acme', alias: 'lab' },
        { kind: 'absent' },
        soon,
      ),
    ).toEqual({
      route: { kind: 'server', displaced: null },
      event: null,
    });
  });

  test('routes to the pending Brain while the server answers nothing yet or the same Brain still setting up', () => {
    const record = { ...roadmapStored, phase: 'accepted', wroteAt: 5 };
    const answers: PendingBrainServerAnswer[] = [
      { kind: 'absent' },
      { kind: 'unknown' },
      { kind: 'served', brainId: roadmap.brainId, ready: false },
    ];
    for (const answer of answers)
      expect(routePendingBrain(settingUp, at, answer, soon)).toEqual({
        route: { kind: 'pending', record },
        event: null,
      });
  });

  test('moves the record to ready when the server serves the same Brain ready', () => {
    expect(
      routePendingBrain(
        settingUp,
        at,
        { kind: 'served', brainId: roadmap.brainId, ready: true },
        soon,
      ),
    ).toEqual({
      route: { kind: 'pending', record: { ...roadmapStored, phase: 'ready', wroteAt: 5 } },
      event: { kind: 'ready', brainId: roadmap.brainId },
    });
    const ready = transitionPendingBrains(settingUp, { kind: 'ready', brainId: roadmap.brainId });
    expect(
      routePendingBrain(ready, at, { kind: 'served', brainId: roadmap.brainId, ready: true }, soon)
        .event,
    ).toBeNull();
  });

  test('saves nothing when the server gave no answer, however long after acceptance', () => {
    expect(
      routePendingBrain(settingUp, at, { kind: 'unknown' }, afterTheCreationWindow * 1_000),
    ).toEqual({
      route: { kind: 'pending', record: { ...roadmapStored, phase: 'accepted', wroteAt: 5 } },
      event: null,
    });
  });

  test('fails a Brain the server still does not have once the creation window has passed, and offers the writing back', () => {
    expect(routePendingBrain(settingUp, at, { kind: 'absent' }, afterTheCreationWindow)).toEqual({
      route: {
        kind: 'failed',
        record: { ...roadmapStored, phase: 'failed', wroteAt: 5, failure: 'setup-failed' },
      },
      event: { kind: 'failed', brainId: roadmap.brainId, failure: 'setup-failed' },
    });
    expect(
      routePendingBrain(
        run({ kind: 'accepted', brain: roadmap }),
        at,
        { kind: 'absent' },
        afterTheCreationWindow,
      ),
    ).toEqual({
      route: { kind: 'server', displaced: null },
      event: { kind: 'failed', brainId: roadmap.brainId, failure: 'setup-failed' },
    });
  });

  test('fails a ready Brain the server no longer has once the creation window has passed, and offers the writing back', () => {
    const ready = transitionPendingBrains(settingUp, { kind: 'ready', brainId: roadmap.brainId });
    expect(routePendingBrain(ready, at, { kind: 'absent' }, soon).route).toEqual({
      kind: 'pending',
      record: { ...roadmapStored, phase: 'ready', wroteAt: 5 },
    });
    expect(routePendingBrain(ready, at, { kind: 'absent' }, afterTheCreationWindow)).toEqual({
      route: {
        kind: 'failed',
        record: { ...roadmapStored, phase: 'failed', wroteAt: 5, failure: 'setup-failed' },
      },
      event: { kind: 'failed', brainId: roadmap.brainId, failure: 'setup-failed' },
    });
  });

  test('refuses to route when the server answers another Brain at the path, and offers the writing back', () => {
    expect(
      routePendingBrain(
        settingUp,
        at,
        { kind: 'served', brainId: 'brain-someone-else', ready: true },
        soon,
      ),
    ).toEqual({
      route: {
        kind: 'server',
        displaced: { ...roadmapStored, phase: 'failed', wroteAt: 5, failure: 'brain-replaced' },
      },
      event: { kind: 'failed', brainId: roadmap.brainId, failure: 'brain-replaced' },
    });
  });

  test('another Brain at the path of a record with no writing displaces nothing', () => {
    expect(
      routePendingBrain(
        run({ kind: 'accepted', brain: roadmap }),
        at,
        { kind: 'served', brainId: 'brain-someone-else', ready: true },
        soon,
      ),
    ).toEqual({
      route: { kind: 'server', displaced: null },
      event: { kind: 'failed', brainId: roadmap.brainId, failure: 'brain-replaced' },
    });
  });

  test('a failed record offers its writing back at its path, and steps aside for a live Brain there', () => {
    const failed = transitionPendingBrains(settingUp, {
      kind: 'failed',
      brainId: roadmap.brainId,
      failure: 'setup-failed',
    });
    const record = { ...roadmapStored, phase: 'failed', wroteAt: 5, failure: 'setup-failed' };
    expect(routePendingBrain(failed, at, { kind: 'absent' }, afterTheCreationWindow)).toEqual({
      route: { kind: 'failed', record },
      event: null,
    });
    expect(
      routePendingBrain(failed, at, { kind: 'served', brainId: 'brain-new', ready: true }, soon),
    ).toEqual({
      route: { kind: 'server', displaced: record },
      event: null,
    });
  });

  test('prefers the Brain still being set up over a failed one at the same path', () => {
    const retried = transitionPendingBrains(
      transitionPendingBrains(settingUp, {
        kind: 'failed',
        brainId: roadmap.brainId,
        failure: 'setup-failed',
      }),
      { kind: 'accepted', brain: { ...roadmap, brainId: 'brain-retry' } },
    );
    expect(routePendingBrain(retried, at, { kind: 'absent' }, soon).route).toMatchObject({
      kind: 'pending',
      record: { brainId: 'brain-retry' },
    });
  });
});

describe('a stored record', () => {
  test('must say who has access, so creating it again never widens a brain to the whole team', () => {
    const { audience: _, ...withoutAudience } = {
      ...roadmap,
      phase: 'failed',
      wroteAt: 2_000,
      failure: 'setup-failed',
    } as const;
    expect(pendingBrainRecordSchema.safeParse(withoutAudience).success).toBe(false);
    expect(
      pendingBrainRecordSchema.safeParse({ ...withoutAudience, audience: 'restricted' }).success,
    ).toBe(true);
  });
});
