import { EventEmitter } from 'node:events';
import type { LinkLease } from '@inkeep/openknowledge-daemon';
import { describe, expect, test } from 'vitest';
import { createAssetLinkLeases } from './asset-link-leases.ts';

const BRAIN = 'https://cloud.example/projects/11111111-1111-4111-8111-111111111111';
const OTHER = 'https://cloud.example/projects/22222222-2222-4222-8222-222222222222';

function window(id: number) {
  return Object.assign(new EventEmitter(), { id });
}

function rig() {
  const forwarded: string[] = [];
  const show = (verb: string, brainUrl: string, lease: LinkLease) =>
    forwarded.push(
      `${verb} ${brainUrl === BRAIN ? 'A' : 'B'} ${lease.relPath} ${lease.documentPath}`,
    );
  const leases = createAssetLinkLeases({
    lease: (brainUrl, lease) => show('lease', brainUrl, lease),
    release: (brainUrl, lease) => show('release', brainUrl, lease),
  });
  return { leases, forwarded };
}

const take = (relPath = 'notes/shot.png', parentPath = 'notes.md', brainUrl = BRAIN) => ({
  kind: 'asset-link-lease',
  projectUrl: brainUrl,
  action: 'take',
  relPath,
  parentPath,
});
const release = (relPath = 'notes/shot.png', parentPath = 'notes.md', brainUrl = BRAIN) => ({
  ...take(relPath, parentPath, brainUrl),
  action: 'release',
});
const { projectUrl: _named, ...takeNamingNoBrain } = take();

describe('window leases on a dropped file page link fix', () => {
  test('a take forwards one lease for the sender brain and its release forwards the release', () => {
    const { leases, forwarded } = rig();
    const sender = window(7);

    expect(leases.decide(sender, BRAIN, take())).toEqual({ ok: true });
    expect(leases.decide(sender, BRAIN, release())).toEqual({ ok: true });

    expect(forwarded).toEqual([
      'lease A notes/shot.png notes.md',
      'release A notes/shot.png notes.md',
    ]);
  });

  test('a destroyed window releases every lease it still holds, and only its own', () => {
    const { leases, forwarded } = rig();
    const dropping = window(7);
    const other = window(8);
    leases.decide(dropping, BRAIN, take('notes/a.png'));
    leases.decide(dropping, BRAIN, take('notes/b.png'));
    leases.decide(other, OTHER, take('notes/c.png', 'notes.md', OTHER));
    forwarded.length = 0;

    dropping.emit('destroyed');

    expect(forwarded.sort()).toEqual([
      'release A notes/a.png notes.md',
      'release A notes/b.png notes.md',
    ]);
    expect(leases.decide(other, OTHER, release('notes/c.png', 'notes.md', OTHER))).toEqual({
      ok: true,
    });
    expect(forwarded).toContain('release B notes/c.png notes.md');
  });

  test.each(['did-navigate', 'render-process-gone'])(
    'a window whose page is replaced (%s) lets go of its leases and can take new ones',
    (event) => {
      const { leases, forwarded } = rig();
      const sender = window(7);
      leases.decide(sender, BRAIN, take());

      sender.emit(event);
      leases.decide(sender, BRAIN, take('notes/again.png'));
      sender.emit(event);

      expect(forwarded).toEqual([
        'lease A notes/shot.png notes.md',
        'release A notes/shot.png notes.md',
        'lease A notes/again.png notes.md',
        'release A notes/again.png notes.md',
      ]);
      expect(sender.listenerCount(event)).toBe(1);
    },
  );

  test('two windows holding the same link forward one lease, and the release waits for the last of them', () => {
    const { leases, forwarded } = rig();
    const first = window(7);
    const second = window(8);

    leases.decide(first, BRAIN, take());
    leases.decide(second, BRAIN, take());
    leases.decide(first, BRAIN, take());
    leases.decide(first, BRAIN, release());
    expect(forwarded).toEqual(['lease A notes/shot.png notes.md']);

    second.emit('destroyed');
    expect(forwarded).toEqual([
      'lease A notes/shot.png notes.md',
      'release A notes/shot.png notes.md',
    ]);
  });

  test('a release of a lease never taken forwards nothing', () => {
    const { leases, forwarded } = rig();

    expect(leases.decide(window(7), BRAIN, release())).toEqual({ ok: true });
    expect(forwarded).toEqual([]);
  });

  test.each([
    ['another brain', OTHER],
    ['no Cloud brain', null],
  ])('a lease is released by the brain it names after its window shows %s', (_label, shown) => {
    const { leases, forwarded } = rig();
    const sender = window(7);
    leases.decide(sender, BRAIN, take());

    expect(leases.decide(sender, shown, release())).toEqual({ ok: true });

    expect(forwarded).toEqual([
      'lease A notes/shot.png notes.md',
      'release A notes/shot.png notes.md',
    ]);
  });

  test('a window cannot release a lease another window took, even naming its brain', () => {
    const { leases, forwarded } = rig();
    const holder = window(7);
    leases.decide(holder, BRAIN, take());

    expect(leases.decide(window(8), OTHER, release())).toEqual({ ok: true });
    expect(forwarded).toEqual(['lease A notes/shot.png notes.md']);

    leases.decide(holder, BRAIN, release());
    expect(forwarded).toEqual([
      'lease A notes/shot.png notes.md',
      'release A notes/shot.png notes.md',
    ]);
  });

  test.each([
    ['a take from a window that shows no Cloud brain', null, take(), 'not-cloud-window'],
    ['a take naming a brain its window does not show', OTHER, take(), 'not-cloud-window'],
    ['a request naming no brain', BRAIN, takeNamingNoBrain, 'invalid-request'],
    ['an unknown action', BRAIN, { ...take(), action: 'steal' }, 'invalid-request'],
    ['an empty path', BRAIN, take(''), 'invalid-request'],
    ['a path with a NUL byte', BRAIN, take('a\u0000b.png'), 'invalid-request'],
    ['a blank page name', BRAIN, take('notes/shot.png', '  '), 'invalid-request'],
    ['a page name that is not a string', BRAIN, { ...take(), parentPath: 7 }, 'invalid-request'],
    ['a bare string', BRAIN, 'notes/shot.png', 'invalid-request'],
  ] as const)('%s is refused and forwards nothing', (_label, brainUrl, request, reason) => {
    const { leases, forwarded } = rig();
    const sender = window(7);

    expect(leases.decide(sender, brainUrl, request)).toEqual({ ok: false, reason });
    sender.emit('destroyed');
    expect(forwarded).toEqual([]);
  });
});
