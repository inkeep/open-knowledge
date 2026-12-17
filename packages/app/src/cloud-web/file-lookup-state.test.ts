import { describe, expect, test } from 'vitest';
import {
  type FileLookup,
  type FileLookupEvent,
  type FileLookupInput,
  fileLookupHandoff,
  fileLookupLabel,
  fileLookupQueries,
  fileLookupView,
  noFileLookup,
  transitionFileLookup,
} from './file-lookup-state';

type Data = { readonly documentPath: string };

const NONE = noFileLookup<Data>();
const renamedData: Data = { documentPath: 'renamed' };

function run(...events: FileLookupEvent<Data>[]): FileLookup<Data> {
  return events.reduce(transitionFileLookup<Data>, NONE);
}

function refusedAs(name: string | null, ended: boolean, lookup: FileLookup<Data>): string | null {
  const view = fileLookupView(input({ name, ended, lookup }));
  return view.kind === 'refused' ? view.cause : null;
}

function input(overrides: Partial<FileLookupInput<Data>> = {}): FileLookupInput<Data> {
  return {
    name: 'shared',
    ended: false,
    lookup: NONE,
    data: undefined,
    failed: false,
    fetching: true,
    ...overrides,
  };
}

describe('refusals', () => {
  test('a refused file is refused at its own name only', () => {
    const lookup = run({ kind: 'file-refused', name: 'shared' });
    expect(refusedAs('shared', false, lookup)).toBe('file-refused');
    expect(refusedAs('another', false, lookup)).toBeNull();
  });

  test('a later refusal moves to the newer name', () => {
    const lookup = run(
      { kind: 'file-refused', name: 'shared' },
      { kind: 'file-refused', name: 'another' },
    );
    expect(refusedAs('shared', false, lookup)).toBeNull();
    expect(refusedAs('another', false, lookup)).toBe('file-refused');
  });

  test('an account change refuses every name and outlasts a file refusal', () => {
    const lookup = run({ kind: 'account-changed' }, { kind: 'file-refused', name: 'shared' });
    expect(lookup.refusal?.kind).toBe('account-changed');
    expect(refusedAs('another', false, lookup)).toBe('account-changed');
  });

  test('repeating a refusal keeps the same state', () => {
    const refused = run({ kind: 'file-refused', name: 'shared' });
    expect(transitionFileLookup(refused, { kind: 'file-refused', name: 'shared' })).toBe(refused);
    const changed = run({ kind: 'account-changed' });
    expect(transitionFileLookup(changed, { kind: 'account-changed' })).toBe(changed);
  });

  test.each([
    ['an ended session', 'shared', true, NONE, 'session-ended'],
    ['no file in the address', null, false, NONE, 'no-file'],
    [
      'an ended session before an account change',
      'shared',
      true,
      run({ kind: 'account-changed' }),
      'session-ended',
    ],
    [
      'an account change before a missing name',
      null,
      false,
      run({ kind: 'account-changed' }),
      'account-changed',
    ],
  ] as const)('%s', (_case, name, ended, lookup, cause) => {
    expect(fileLookupView(input({ name, ended, lookup }))).toEqual({ kind: 'refused', cause });
  });

  test('the lookup runs only for a file with no refusal', () => {
    const refused = run({ kind: 'file-refused', name: 'shared' });
    const changed = run({ kind: 'account-changed' });
    expect(fileLookupQueries('shared', false, NONE)).toBe(true);
    expect(fileLookupQueries(null, false, NONE)).toBe(false);
    expect(fileLookupQueries('shared', true, NONE)).toBe(false);
    expect(fileLookupQueries('shared', false, refused)).toBe(false);
    expect(fileLookupQueries('another', false, refused)).toBe(true);
    expect(fileLookupQueries('shared', false, changed)).toBe(false);
    expect(fileLookupQueries('another', false, changed)).toBe(false);
  });
});

describe('the view', () => {
  test('each view has one label, and a running retry reads as retrying', () => {
    expect(fileLookupLabel(fileLookupView(input()))).toBe('opening');
    expect(fileLookupLabel(fileLookupView(input({ failed: true, fetching: false })))).toBe(
      'could-not-connect',
    );
    expect(fileLookupLabel(fileLookupView(input({ failed: true, fetching: true })))).toBe(
      'retrying',
    );
    expect(fileLookupLabel(fileLookupView(input({ data: { documentPath: 'shared' } })))).toBe(
      'open',
    );
    expect(fileLookupLabel(fileLookupView(input({ ended: true })))).toBe('refused');
  });

  test('waiting for the first answer shows the file opening', () => {
    expect(fileLookupView(input())).toEqual({ kind: 'opening', name: 'shared' });
  });

  test('a failed first answer offers a retry that is pending while it runs', () => {
    expect(fileLookupView(input({ failed: true, fetching: false }))).toEqual({
      kind: 'could-not-connect',
      name: 'shared',
      retryPending: false,
    });
    expect(fileLookupView(input({ failed: true, fetching: true }))).toEqual({
      kind: 'could-not-connect',
      name: 'shared',
      retryPending: true,
    });
  });

  test('an answer opens the file, and a later failed check keeps it open', () => {
    const data = { documentPath: 'shared' };
    expect(fileLookupView(input({ data, failed: true }))).toEqual({
      kind: 'open',
      name: 'shared',
      data,
      announceArrival: false,
    });
  });

  test('a refusal wins over an answer already held', () => {
    const lookup = run({ kind: 'file-refused', name: 'shared' });
    expect(fileLookupView(input({ lookup, data: { documentPath: 'shared' } }))).toEqual({
      kind: 'refused',
      cause: 'file-refused',
    });
  });
});

describe('announcing an arrival the person asked for', () => {
  test('a manual retry announces the file once it opens', () => {
    const lookup = run({ kind: 'retry-requested', name: 'shared' });
    expect(fileLookupView(input({ lookup, data: { documentPath: 'shared' } }))).toMatchObject({
      announceArrival: true,
    });
  });

  test('a failed retry forgets the announcement', () => {
    const lookup = run(
      { kind: 'retry-requested', name: 'shared' },
      { kind: 'retry-failed', name: 'shared' },
    );
    expect(lookup.announceArrivalOf).toBeNull();
    expect(transitionFileLookup(lookup, { kind: 'retry-failed', name: 'shared' })).toBe(lookup);
  });

  test('the announcement is spent once the file is shown loaded, or another file is shown', () => {
    const asked = run({ kind: 'retry-requested', name: 'shared' });
    expect(transitionFileLookup(asked, { kind: 'shown', name: 'shared', loaded: false })).toBe(
      asked,
    );
    expect(
      transitionFileLookup(asked, { kind: 'shown', name: 'shared', loaded: true })
        .announceArrivalOf,
    ).toBeNull();
    expect(
      transitionFileLookup(asked, { kind: 'shown', name: 'another', loaded: false })
        .announceArrivalOf,
    ).toBeNull();
  });
});

describe('following a rename', () => {
  const followed = run({
    kind: 'rename-followed',
    from: 'shared',
    to: 'renamed',
    data: renamedData,
    announce: true,
  });

  test('hands the answer to the new name and carries the announcement', () => {
    expect(fileLookupHandoff(followed, 'renamed')).toBe(renamedData);
    expect(fileLookupHandoff(followed, 'shared')).toBeUndefined();
    expect(fileLookupView(input({ name: 'renamed', lookup: followed, data: renamedData }))).toEqual(
      {
        kind: 'open',
        name: 'renamed',
        data: renamedData,
        announceArrival: true,
      },
    );
  });

  test('a quiet rename forgets an announcement asked for at the old name', () => {
    const lookup = run(
      { kind: 'retry-requested', name: 'shared' },
      {
        kind: 'rename-followed',
        from: 'shared',
        to: 'renamed',
        data: renamedData,
        announce: false,
      },
    );
    expect(fileLookupView(input({ name: 'renamed', lookup, data: renamedData }))).toMatchObject({
      announceArrival: false,
    });
    expect(fileLookupView(input({ lookup, data: { documentPath: 'shared' } }))).toMatchObject({
      announceArrival: false,
    });
  });

  test('the hand-off is kept until the address leaves the old name', () => {
    expect(
      transitionFileLookup(followed, { kind: 'shown', name: 'shared', loaded: true }).handoff,
    ).toEqual(followed.handoff);
    const arrived = transitionFileLookup(followed, {
      kind: 'shown',
      name: 'renamed',
      loaded: true,
    });
    expect(arrived.handoff).toBeNull();
    expect(arrived.announceArrivalOf).toBeNull();
  });

  test('showing a state with nothing to forget keeps the same state', () => {
    expect(transitionFileLookup(NONE, { kind: 'shown', name: 'shared', loaded: true })).toBe(NONE);
  });
});
