import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { describe, expect, test } from 'vitest';
import { DUPLICATE_WINDOW_MS } from '../storage/providers.ts';
import { ConnectionViews } from './connection-views.ts';

describe('ConnectionViews', () => {
  test('a connection keeps the version it saw for the window, then forgets it', () => {
    let now = 1_000;
    const views = new ConnectionViews(() => now);
    views.remember('conn-a', [
      { documentPath: storedDocumentPath('plan.md'), version: { epoch: 'e1', seq: 3 } },
    ]);

    now += DUPLICATE_WINDOW_MS - 1;
    expect(views.lastSeen('conn-a', storedDocumentPath('plan.md'))).toEqual({
      epoch: 'e1',
      seq: 3,
    });
    expect(views.lastSeen('conn-b', storedDocumentPath('plan.md'))).toBeUndefined();

    now += 1;
    expect(views.lastSeen('conn-a', storedDocumentPath('plan.md'))).toBeUndefined();
  });

  test('a later view of the same document replaces the earlier one', () => {
    const views = new ConnectionViews();
    views.remember('conn-a', [
      { documentPath: storedDocumentPath('plan.md'), version: { epoch: 'e1', seq: 3 } },
    ]);
    views.remember('conn-a', [
      { documentPath: storedDocumentPath('plan.md'), version: { epoch: 'e1', seq: 7 } },
    ]);

    expect(views.lastSeen('conn-a', storedDocumentPath('plan.md'))).toEqual({
      epoch: 'e1',
      seq: 7,
    });
  });

  test('an older view remembered last keeps the newer version, a new epoch replaces it', () => {
    const views = new ConnectionViews();
    views.remember('conn-a', [
      { documentPath: storedDocumentPath('plan.md'), version: { epoch: 'e1', seq: 7 } },
    ]);
    views.remember('conn-a', [
      { documentPath: storedDocumentPath('plan.md'), version: { epoch: 'e1', seq: 3 } },
    ]);
    expect(views.lastSeen('conn-a', storedDocumentPath('plan.md'))).toEqual({
      epoch: 'e1',
      seq: 7,
    });

    views.remember('conn-a', [
      { documentPath: storedDocumentPath('plan.md'), version: { epoch: 'e2', seq: 1 } },
    ]);
    expect(views.lastSeen('conn-a', storedDocumentPath('plan.md'))).toEqual({
      epoch: 'e2',
      seq: 1,
    });
  });

  test('one call records every versioned document and expires other connections', () => {
    let now = 1_000;
    const views = new ConnectionViews(() => now);
    views.remember('conn-b', [
      { documentPath: storedDocumentPath('old.md'), version: { epoch: 'e1', seq: 1 } },
    ]);

    now += DUPLICATE_WINDOW_MS;
    views.remember('conn-a', [
      { documentPath: storedDocumentPath('plan.md'), version: { epoch: 'e1', seq: 3 } },
      { documentPath: storedDocumentPath('notes.md'), version: { epoch: 'e2', seq: 9 } },
      { documentPath: storedDocumentPath('unversioned.md'), version: undefined },
    ]);

    expect(views.lastSeen('conn-a', storedDocumentPath('plan.md'))).toEqual({
      epoch: 'e1',
      seq: 3,
    });
    expect(views.lastSeen('conn-a', storedDocumentPath('notes.md'))).toEqual({
      epoch: 'e2',
      seq: 9,
    });
    expect(views.lastSeen('conn-a', storedDocumentPath('unversioned.md'))).toBeUndefined();
    now -= DUPLICATE_WINDOW_MS;
    expect(views.lastSeen('conn-b', storedDocumentPath('old.md'))).toBeUndefined();
  });

  test('a connection lists exactly the views a walk over every page would find, without walking pages', () => {
    let now = 1_000;
    const views = new ConnectionViews(() => now);
    views.remember('conn-a', [
      { documentPath: storedDocumentPath('expired.md'), version: { epoch: 'e1', seq: 1 } },
    ]);
    now += DUPLICATE_WINDOW_MS;
    views.remember('conn-a', [
      { documentPath: storedDocumentPath('plan.md'), version: { epoch: 'e1', seq: 3 } },
      { documentPath: storedDocumentPath('notes/deep.md'), version: { epoch: 'e2', seq: 9 } },
    ]);
    views.remember('conn-b', [
      { documentPath: storedDocumentPath('other.md'), version: { epoch: 'e1', seq: 2 } },
    ]);
    const pages = ['plan.md', 'notes/deep.md', 'expired.md', 'other.md', 'unseen.md'].map(
      storedDocumentPath,
    );
    const walked = pages.flatMap((documentPath) => {
      const version = views.lastSeen('conn-a', documentPath);
      return version === undefined ? [] : [{ documentPath, version }];
    });

    expect(views.seenBy('conn-a')).toEqual(expect.arrayContaining(walked));
    expect(views.seenBy('conn-a')).toHaveLength(walked.length);
    expect(views.seenBy('conn-none')).toEqual([]);
  });
});

function page(name: string, seq = 1, epoch = 'e1') {
  return { documentPath: storedDocumentPath(name), version: { epoch, seq } };
}

test('rotating session IDs keeps 32 active sessions and re-admits a late reply within that limit', () => {
  const views = new ConnectionViews(() => 1);
  const read = page('plan.md');
  const sessions = Array.from({ length: 33 }, (_, i) => String(i));
  const retained = () => sessions.filter((id) => views.lastSeen(id, read.documentPath));
  for (const id of sessions.slice(0, 31)) views.remember(id, [read]);
  expect(retained()).toHaveLength(31);
  views.remember('31', [read]);
  expect(retained()).toHaveLength(32);
  views.remember('0', [read]);
  views.remember('32', [read]);
  expect(retained()).toEqual(sessions.filter((id) => id !== '1'));

  views.remember('1', [page('plan.md', 2)]);
  expect(views.lastSeen('1', read.documentPath)).toEqual({ epoch: 'e1', seq: 2 });
  expect(retained()).toEqual(sessions.filter((id) => id !== '2'));
});

function pages(count: number) {
  return Array.from({ length: count }, (_, i) => page(`p${i}.md`));
}

test('a session keeps its latest 8,192 paths in accepted read order', () => {
  const views = new ConnectionViews(() => 1);
  views.remember('s', pages(8191));
  expect(views.seenBy('s')).toHaveLength(8191);
  views.remember('s', [page('last.md'), page('p0.md'), page('p1.md', 0)]);
  expect(views.seenBy('s')).toHaveLength(8192);
  views.remember('s', [page('new.md')]);
  expect(views.seenBy('s')).toHaveLength(8192);
  expect(views.lastSeen('s', storedDocumentPath('p0.md'))).toEqual({ epoch: 'e1', seq: 1 });
  expect(views.lastSeen('s', storedDocumentPath('p1.md'))).toBeUndefined();
  expect(views.lastSeen('s', storedDocumentPath('new.md'))).toBeDefined();
});

test('at 16,384 paths a member reclaims its coldest other session first', () => {
  const views = new ConnectionViews(() => 1);
  views.remember('warm', pages(8192));
  views.remember('cold', pages(3192));
  views.remember('warm', [page('p0.md', 2)]);
  views.remember('current', pages(4999));
  expect(views.seenBy('cold')).toHaveLength(3192);
  views.remember('current', [page('last.md')]);
  expect(views.seenBy('cold')).toHaveLength(3192);
  views.remember('current', [page('new.md')]);
  expect(views.seenBy('cold')).toHaveLength(0);
  expect(views.seenBy('warm')).toHaveLength(8192);
  expect(views.seenBy('current')).toHaveLength(5001);
});

test.each(['first', 'last'])(
  'three heavy members leave room for a light member arriving %s',
  (arrival) => {
    const views = new ConnectionViews(() => 1);
    const light = views.forMember('light');
    const heavy = ['a', 'b', 'c'].map((id) => views.forMember(id));
    const smallRead = page('plan.md');
    const total = () => [light, ...heavy].reduce((n, member) => n + member.seenBy('s').length, 0);
    if (arrival === 'first') light.remember('s', [smallRead]);
    const full = pages(8192);
    heavy[0].remember('s', full);
    heavy[1].remember('s', full);
    heavy[2].remember('s', full.slice(0, arrival === 'first' ? 8190 : 8191));
    expect(total()).toBe(24_575);
    heavy[2].remember('s', [page('next.md')]);
    expect(total()).toBe(24_576);
    if (arrival === 'first') heavy[2].remember('s', [page('last.md')]);
    else light.remember('s', [smallRead]);
    expect(light.seenBy('s')).toEqual([smallRead]);
    expect(total()).toBe(24_576);
    expect(
      heavy.filter((member) => !member.lastSeen('s', storedDocumentPath('p0.md'))),
    ).toHaveLength(1);
  },
);

test('a brain shares 256 nonempty sessions across members including a new arrival', () => {
  const views = new ConnectionViews(() => 1);
  const read = page('one.md');
  const members = Array.from({ length: 257 }, (_, i) => views.forMember(String(i)));
  const count = () => members.filter((m) => m.lastSeen('s', read.documentPath)).length;
  for (const member of members.slice(0, 255)) member.remember('s', [read]);
  expect(count()).toBe(255);
  members[255].remember('s', [read]);
  expect(count()).toBe(256);
  members[256].remember('s', [read]);
  expect(count()).toBe(256);
  expect(members[256].seenBy('s')).toEqual([read]);
});

test('a member pays for its name, session, paths and epochs, reclaiming other sessions before current paths', () => {
  const views = new ConnectionViews(() => 1, { memberBytes: 1620 }).forMember('a');
  const long = page('頁'.repeat(176));
  views.remember('x', [page('x')]);
  views.remember('s', [page('a')]);
  expect(views.seenBy('x')).toHaveLength(1);
  views.remember('s', [page('b')]);
  expect(views.seenBy('x')).toHaveLength(0);
  views.remember('s', [long]);
  expect(views.seenBy('s')).toHaveLength(3);
  views.remember('s', [page('b', 2, 'abc')]);
  expect(views.seenBy('s')).toEqual([long, page('b', 2, 'abc')]);
});

test('at the brain byte limit the largest holder loses its oldest path across sessions', () => {
  const views = new ConnectionViews(() => 1, { brainBytes: 2722 });
  const light = views.forMember('l');
  const heavy = views.forMember('h');
  light.remember('s', [page('a')]);
  heavy.remember('x', [page('b')]);
  heavy.remember('y', [page('c')]);
  heavy.remember('x', [page('d')]);
  expect(heavy.seenBy('x')).toEqual([page('b'), page('d')]);
  heavy.remember('x', [page('d', 1, 'abc')]);
  expect(heavy.seenBy('x')).toEqual([page('d', 1, 'abc')]);
  expect(heavy.seenBy('y')).toEqual([page('c')]);
  expect(light.seenBy('s')).toEqual([page('a')]);
});

test('snapshots do not extend the window, and only accepted reads refresh it', () => {
  let now = 0;
  const views = new ConnectionViews(() => now);
  views.remember('s', [page('equal'), page('late', 2), page('unversioned'), page('looked-up')]);
  now = DUPLICATE_WINDOW_MS - 1;
  views.remember('s', [
    page('equal'),
    page('late'),
    { documentPath: storedDocumentPath('unversioned'), version: undefined },
  ]);
  expect(views.seenBy('s')).toHaveLength(4);
  expect(views.lastSeen('s', storedDocumentPath('looked-up'))).toBeDefined();
  now++;
  expect(views.seenBy('s')).toEqual([page('equal')]);
  now += DUPLICATE_WINDOW_MS - 1;
  expect(views.seenBy('s')).toEqual([]);
});

test('empty and expired sessions return their slots and full byte charges before admission', () => {
  let now = 0;
  const views = new ConnectionViews(() => now, { brainSessions: 2, brainBytes: 1876 });
  const old = views.forMember('a');
  const live = views.forMember('b');
  const fresh = views.forMember('c');
  const read = page('p');
  old.remember('s', [read]);
  now++;
  live.remember('s', [read]);
  fresh.remember('s', []);
  fresh.remember('s', [{ ...read, version: undefined }]);
  expect(old.seenBy('s')).toEqual([read]);
  now = DUPLICATE_WINDOW_MS;
  fresh.remember('s', [read]);
  now = 1;
  expect(old.seenBy('s')).toEqual([]);
  expect(live.seenBy('s')).toEqual([read]);
  expect(fresh.seenBy('s')).toEqual([read]);
});

test('an oversized replacement forgets its old version without displacing another session', () => {
  const views = new ConnectionViews(() => 1, { memberBytes: 1618 }).forMember('a');
  views.remember('x', [page('x')]);
  views.remember('s', [page('a')]);
  expect(views.seenBy('s')).toEqual([page('a')]);
  views.remember('s', [page('a', 1, 'e'.repeat(400)), page('p'.repeat(400))]);
  expect(views.seenBy('s')).toEqual([]);
  views.remember('t', [page('y')]);
  expect(views.seenBy('x')).toEqual([page('x')]);
  expect(views.seenBy('t')).toEqual([page('y')]);
});

test('one member can retain three full local read budgets with independent sessions', () => {
  const views = new ConnectionViews(() => 1);
  const member = views.forMember('local');
  const batch = Array.from({ length: 5000 }, (_, i) =>
    page(`notes/plan-${i}.md`, 1, 'e2cfd501-439f-4fb0-bc49-a1da5ebec421'),
  );
  views.remember('a', [page('local.md')]);
  for (const id of ['a', 'b', 'c']) member.remember(id, batch);
  for (const id of ['a', 'b', 'c']) expect(member.seenBy(id)).toHaveLength(5000);
  expect(views.seenBy('a')).toEqual([page('local.md')]);
});

test('a new session takes a slot from the member with the most sessions', () => {
  const views = new ConnectionViews(() => 1, { brainSessions: 3 });
  const light = views.forMember('light');
  const heavy = views.forMember('heavy');
  const read = page('one.md');
  light.remember('s', [read]);
  heavy.remember('a', [read]);
  heavy.remember('b', [read]);
  views.forMember('new').remember('s', [read]);
  expect(heavy.seenBy('a')).toEqual([]);
  expect(heavy.seenBy('b')).toEqual([read]);
  expect(light.seenBy('s')).toEqual([read]);
  expect(views.forMember('new').seenBy('s')).toEqual([read]);
});

test('expiry still frees capacity when the clock moves backwards between reads', () => {
  let now = 10;
  const views = new ConnectionViews(() => now, { sessionPaths: 2 });
  views.remember('s', [page('fresh')]);
  now = 0;
  views.remember('s', [page('older')]);
  expect(views.seenBy('s')).toHaveLength(2);
  now = DUPLICATE_WINDOW_MS;
  views.remember('s', [page('new')]);
  expect(views.seenBy('s')).toEqual([page('fresh'), page('new')]);
});

test.each(['memberBytes', 'brainBytes'])(
  'a single version fits exactly at its %s charge',
  (key) => {
    const read = page('p');
    const retained = (bytes: number) => {
      const views = new ConnectionViews(() => 1, { [key]: bytes }).forMember('a');
      views.remember('s', [read]);
      return views.seenBy('s');
    };
    expect(retained(937)).toEqual([]);
    expect(retained(938)).toEqual([read]);
    expect(retained(939)).toEqual([read]);
  },
);

test('a reply cannot restore an older version that its own reads evicted', () => {
  const views = new ConnectionViews(() => 1, { sessionPaths: 2 });
  views.remember('s', [page('plan.md', 2)]);
  views.remember('s', [page('a'), page('b'), page('plan.md', 1)]);
  expect(views.lastSeen('s', storedDocumentPath('plan.md'))).toBeUndefined();
  expect(views.seenBy('s')).toEqual([page('a'), page('b')]);
});

test('a new session at the brain limit drops only the holder’s coldest session', () => {
  const views = new ConnectionViews(() => 1, { brainSessions: 3 });
  const heavy = views.forMember('heavy');
  for (const id of ['a', 'b', 'c']) heavy.remember(id, [page(`${id}1`), page(`${id}2`)]);
  for (const id of ['b', 'a', 'c']) heavy.remember(id, [page(`${id}3`)]);
  views.forMember('new').remember('s', [page('one')]);
  expect(heavy.seenBy('b')).toEqual([]);
  expect(heavy.seenBy('a')).toEqual([page('a1'), page('a2'), page('a3')]);
  expect(heavy.seenBy('c')).toEqual([page('c1'), page('c2'), page('c3')]);
  expect(views.forMember('new').seenBy('s')).toEqual([page('one')]);
});

test('at the brain byte limit the member holding the most bytes loses history, not the one with the most paths', () => {
  const views = new ConnectionViews(() => 1, { brainBytes: 2605 });
  const long = views.forMember('l');
  const many = views.forMember('m');
  long.remember('s', [page('p'.repeat(200))]);
  many.remember('s', [page('a'), page('b')]);
  many.remember('s', [page('c')]);
  expect(long.seenBy('s')).toEqual([]);
  expect(many.seenBy('s')).toEqual([page('a'), page('b'), page('c')]);
});

test('a fresh read skipped after trimming keeps an overlapping older reply from becoming the base', () => {
  const views = new ConnectionViews(() => 1, { sessionPaths: 2 });
  const fresh = views.mark();
  views.remember('s', [page('x'), page('y'), page('z')]);
  const stale = views.mark();
  views.remember('s', [page('plan.md', 2)], fresh);
  views.remember('s', [page('plan.md', 1)], stale);
  expect(views.lastSeen('s', storedDocumentPath('plan.md'))).toBeUndefined();
  expect(views.seenBy('s')).not.toContainEqual(page('plan.md', 1));
});

test('a reply cannot replace a version remembered before it started and evicted while it ran', () => {
  const views = new ConnectionViews(() => 1, { sessionPaths: 2 });
  views.remember('s', [page('plan.md', 2)]);
  const since = views.mark();
  views.remember('s', [page('a'), page('b')]);
  views.remember('s', [page('plan.md', 1)], since);
  expect(views.lastSeen('s', storedDocumentPath('plan.md'))).toBeUndefined();
});

test('refreshing a member’s only path does not discard another member’s first read', () => {
  const views = new ConnectionViews(() => 1, { brainSessions: 2 });
  const first = views.forMember('a');
  const since = first.mark();
  const busy = views.forMember('b');
  busy.remember('s1', [page('one')]);
  busy.remember('s2', [page('two')]);
  views.forMember('c').remember('s', [page('three')]);
  busy.remember('s2', [page('two', 2)]);
  first.remember('s', [page('mine')], since);
  expect(first.seenBy('s')).toEqual([page('mine')]);
});

test('a delayed older reply stays out after another member evicts the last session', () => {
  const views = new ConnectionViews(() => 1, { brainSessions: 1 });
  const alex = views.forMember('alex');
  const since = alex.mark();
  alex.remember('s', [page('plan.md', 2)]);
  views.forMember('sam').remember('t', [page('x')]);
  expect(alex.seenBy('s')).toEqual([]);
  alex.remember('s', [page('plan.md', 1)], since);
  expect(alex.lastSeen('s', storedDocumentPath('plan.md'))).toBeUndefined();
  expect(alex.seenBy('s')).toEqual([]);
});
