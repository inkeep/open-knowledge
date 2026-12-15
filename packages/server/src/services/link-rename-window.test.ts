import { expect, onTestFinished, test } from 'vitest';
import { setRuntimeLoggerFactory } from '../runtime-logger.ts';
import { parseDocId } from '../storage/doc-id.ts';
import type {
  CommittedPageRewrite,
  LinkRenameSettlement,
  LinkRenameWindows,
} from '../storage/providers.ts';
import { withLinkRenameWindow } from './link-rename-window.ts';

const referrers: readonly CommittedPageRewrite[] = [
  { id: parseDocId('referrer-a'), epoch: 'epoch-1', seq: 2, markdown: 'see [[b]]\n' },
];

function windows(close: (settlement?: LinkRenameSettlement) => Promise<void>) {
  const events: (string | (LinkRenameSettlement & { renameId: string }))[] = [];
  const port: LinkRenameWindows = {
    async open() {
      events.push('open');
      return 'rename-1';
    },
    async close(renameId, settlement) {
      events.push(settlement === undefined ? `close ${renameId}` : { renameId, ...settlement });
      await close(settlement);
    },
  };
  return { port, events };
}

test('a rename runs inside the window it opened and closes it whether it commits or throws', async () => {
  const committed = windows(async () => {});
  expect(
    await withLinkRenameWindow(committed.port, async (window) => {
      committed.events.push(`run ${window?.id}`);
      return 'committed';
    }),
  ).toBe('committed');
  expect(committed.events).toEqual(['open', 'run rename-1', 'close rename-1']);

  const failed = windows(async () => {});
  await expect(
    withLinkRenameWindow(failed.port, async () => {
      throw new Error('catalog change refused');
    }),
  ).rejects.toThrow('catalog change refused');
  expect(failed.events).toEqual(['open', 'close rename-1']);
});

test('a rename that settles its window with rewritten pages closes it with them and not again', async () => {
  const settled = windows(async () => {});

  await withLinkRenameWindow(settled.port, async (window) => window?.settle(referrers));

  expect(settled.events).toEqual(['open', { renameId: 'rename-1', phase: 'settle', referrers }]);
});

test('a failed settle queues the rewritten pages and registers their mirror waits', async () => {
  const flaky = windows(async (settlement) => {
    if (settlement?.phase === 'settle') throw new Error('storage unavailable');
  });

  expect(
    await withLinkRenameWindow(flaky.port, async (window) => {
      await window?.settle(referrers);
      return 'committed';
    }),
  ).toBe('committed');
  expect(flaky.events).toEqual([
    'open',
    { renameId: 'rename-1', phase: 'settle', referrers },
    { renameId: 'rename-1', phase: 'requeue', referrers },
  ]);
});

function captureLogs() {
  const lines: { level: string; data: unknown; message: string }[] = [];
  const restore = setRuntimeLoggerFactory((name) => {
    const record = (level: string) => (data: unknown, message: string) => {
      if (name === 'services:link-rename-window') lines.push({ level, data, message });
    };
    return {
      error: record('error'),
      warn: record('warn'),
      info: record('info'),
      debug: record('debug'),
    };
  });
  onTestFinished(() => {
    setRuntimeLoggerFactory(restore);
  });
  return lines;
}

const unwaitedReferrers = [
  {
    level: 'error',
    data: { renameWindow: 'rename-1', rewrittenPages: 1, referrers: ['referrer-a'] },
    message:
      'a file move registered no link waits because every close failed; link reads can return older links once its rename window ends',
  },
];

test.each([
  { moved: 'rewrote a referrer', settled: referrers, unwaited: unwaitedReferrers },
  { moved: 'rewrote no page', settled: [], unwaited: [] },
])(
  'a settle that $moved and whose closes all fail leaves the window to expire',
  async ({ settled, unwaited }) => {
    const logs = captureLogs();
    const broken = windows(async () => {
      throw new Error('storage unavailable');
    });

    expect(
      await withLinkRenameWindow(broken.port, async (window) => {
        await window?.settle(settled);
        return 'committed';
      }),
    ).toBe('committed');
    expect(broken.events).toEqual([
      'open',
      { renameId: 'rename-1', phase: 'settle', referrers: settled },
      { renameId: 'rename-1', phase: 'requeue', referrers: settled },
      { renameId: 'rename-1', phase: 'wait-only', referrers: settled },
    ]);
    expect(logs).toMatchObject([
      ...(['settle', 'requeue'] as const).map((phase) => ({
        level: 'warn',
        data: { renameWindow: 'rename-1', phase, rewrittenPages: settled.length },
        message: 'closing a link rename window failed',
      })),
      {
        level: 'warn',
        data: { renameWindow: 'rename-1', phase: 'wait-only', rewrittenPages: settled.length },
        message:
          'closing a link rename window failed; reads refuse until it expires or storage reopens',
      },
      ...unwaited,
    ]);
  },
);

test('a window that fails to close leaves the committed rename result as it was and says reads refuse', async () => {
  const logs = captureLogs();
  const broken = windows(async () => {
    throw new Error('storage unavailable');
  });

  expect(await withLinkRenameWindow(broken.port, async () => 'committed')).toBe('committed');
  expect(broken.events).toEqual(['open', 'close rename-1']);
  expect(logs).toMatchObject([
    {
      level: 'warn',
      data: { renameWindow: 'rename-1', phase: 'close', rewrittenPages: 0 },
      message:
        'closing a link rename window failed; reads refuse until it expires or storage reopens',
    },
  ]);
});

test('without rename windows the rename runs with no window id', async () => {
  expect(await withLinkRenameWindow(undefined, async (window) => window?.id ?? 'none')).toBe(
    'none',
  );
});
