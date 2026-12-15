import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { CustodyStore } from '../custody-store.ts';

describe('UnackedPushStore over real custody', () => {
  let base: string;
  let path: string;
  const open: CustodyStore[] = [];

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'ok-unacked-push-')));
    path = join(base, 'custody.db');
  });

  afterEach(() => {
    for (const custody of open.splice(0)) custody.close();
    rmSync(base, { recursive: true, force: true });
  });

  function openCustody(): CustodyStore {
    const custody = CustodyStore.open(path);
    open.push(custody);
    return custody;
  }

  test('a fence covers only the pushes recorded before it, survives a restart, and an acknowledgement retires either kind', () => {
    let custody = openCustody();
    const pushes = custody.unackedPushesFor('ws-1');
    pushes.note('doc-a');
    pushes.note('doc-b');
    pushes.note('doc-a');
    expect(pushes.unfenced()).toEqual(['doc-a', 'doc-b']);
    for (const docId of pushes.unfenced()) pushes.fence(docId);
    pushes.note('doc-c');
    pushes.note('doc-a');
    expect(pushes.fenced()).toEqual(['doc-a', 'doc-b']);
    expect(pushes.unfenced()).toEqual(['doc-c']);
    expect(custody.unackedPushesFor('ws-2').fenced()).toEqual([]);

    custody.close();
    open.splice(0);
    custody = openCustody();
    const reopened = custody.unackedPushesFor('ws-1');
    expect(reopened.isFenced('doc-a')).toBe(true);
    expect(reopened.isFenced('doc-c')).toBe(false);
    reopened.acknowledge('doc-a');
    reopened.acknowledge('doc-c');
    expect(reopened.fenced()).toEqual(['doc-b']);
    expect(reopened.unfenced()).toEqual([]);
  });
});
