import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { CustodyStore } from '../custody-store.ts';
import {
  buildReviewSnapshot,
  type ReviewSnapshot,
  restoreReviewSnapshot,
} from '../review-snapshot.ts';
import { RETAINED_REVIEW_REVISIONS } from './review-store.ts';

function snapshot(sequence: number, path = 'a.md'): ReviewSnapshot {
  return buildReviewSnapshot({
    reviewId: `review-${sequence}`,
    sequence,
    bindingId: 'binding-1',
    safetyGeneration: 3,
    coveragePolicyRevision: '0',
    rootIdentity: '1:2',
    operations: [
      {
        operationId: 'op-1',
        entity: 'doc-a',
        kind: 'delete',
        lane: 'document',
        itemId: 'doc-a',
        sourcePath: path,
        destinationPath: null,
        local: { path, presence: { kind: 'absent' } },
        intendedDigest: null,
        expectedCloud: [{ kind: 'version', itemId: 'doc-a', version: 'r1' }],
        dependsOn: [],
        derived: false,
        outsideBinding: false,
        conflictId: null,
      },
    ],
    stagedChoices: [],
    localEffects: [],
    createdAtMs: 1_000 + sequence,
  });
}

describe('BindingReviewStore over real custody', () => {
  let base: string;
  let path: string;
  const open: CustodyStore[] = [];

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'ok-review-store-')));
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

  function reopen(custody: CustodyStore): CustodyStore {
    custody.close();
    open.splice(open.indexOf(custody), 1);
    return openCustody();
  }

  test('a recorded review survives a restart byte for byte and restores to the same revision', () => {
    let custody = openCustody();
    const recorded = snapshot(1);
    custody.reviewsFor('ws').record(recorded);
    custody = reopen(custody);
    const current = custody.reviewsFor('ws').current();
    expect(current).toMatchObject({
      reviewId: 'review-1',
      revision: recorded.revision,
      sequence: 1,
      policyVersion: recorded.detectorVersion,
    });
    expect(restoreReviewSnapshot(current?.snapshot)).toEqual(recorded);
  });

  test('a new revision replaces the current one and keeps a bounded history', () => {
    const custody = openCustody();
    const reviews = custody.reviewsFor('ws');
    const recorded: ReviewSnapshot[] = [];
    for (let sequence = 1; sequence <= RETAINED_REVIEW_REVISIONS + 3; sequence += 1) {
      const next = snapshot(sequence);
      recorded.push(next);
      reviews.record(next);
    }
    expect(reviews.current()?.revision).toBe(recorded.at(-1)?.revision);
    const history = reviews.history();
    expect(history).toHaveLength(RETAINED_REVIEW_REVISIONS);
    expect(history.map((entry) => entry.sequence)).toEqual(
      recorded
        .slice(-RETAINED_REVIEW_REVISIONS - 1, -1)
        .map((entry) => entry.sequence)
        .reverse(),
    );
    reviews.retire();
    expect(reviews.current()).toBeNull();
    expect(reviews.history()).toHaveLength(RETAINED_REVIEW_REVISIONS);
  });

  test('review sequences only grow, across restarts', () => {
    let custody = openCustody();
    const first = custody.reviewsFor('ws').nextSequence();
    const second = custody.reviewsFor('ws').nextSequence();
    custody = reopen(custody);
    const third = custody.reviewsFor('ws').nextSequence();
    expect(second).toBeGreaterThan(first);
    expect(third).toBeGreaterThan(second);
  });

  test('keeping a review paused is recorded, and a new revision clears that record', () => {
    let custody = openCustody();
    const reviews = custody.reviewsFor('ws');
    const first = snapshot(1);
    reviews.record(first);
    expect(reviews.keptPaused()).toBeNull();
    reviews.keepPaused(first.revision);
    custody = reopen(custody);
    expect(custody.reviewsFor('ws').keptPaused()).toMatchObject({ revision: first.revision });
    custody.reviewsFor('ws').record(snapshot(2));
    expect(custody.reviewsFor('ws').keptPaused()).toBeNull();
  });

  test('a new binding starts importing unless it already has an inventory, and the first choice sticks', () => {
    let custody = openCustody();
    expect(custody.reviewsFor('fresh').initializeInventory(false)).toBe(false);
    expect(custody.reviewsFor('upgraded').initializeInventory(true)).toBe(true);
    custody = reopen(custody);
    expect(custody.reviewsFor('fresh').initializeInventory(true)).toBe(false);
    custody.reviewsFor('fresh').establishInventory();
    expect(custody.reviewsFor('fresh').initializeInventory(false)).toBe(true);
  });

  test('an established inventory is durable and each workspace keeps its own reviews', () => {
    let custody = openCustody();
    expect(custody.reviewsFor('ws').inventoryEstablished()).toBe(false);
    custody.reviewsFor('ws').establishInventory();
    custody.reviewsFor('ws').record(snapshot(1));
    custody = reopen(custody);
    expect(custody.reviewsFor('ws').inventoryEstablished()).toBe(true);
    expect(custody.reviewsFor('other').inventoryEstablished()).toBe(false);
    expect(custody.reviewsFor('other').current()).toBeNull();
    expect(custody.reviewsFor('ws').current()).not.toBeNull();
  });

  test('an unparseable stored snapshot reads back as null rather than throwing', () => {
    const custody = openCustody();
    custody.reviewsFor('ws').record(snapshot(1));
    custody.close();
    open.splice(0);
    const raw = new DatabaseSync(path);
    raw.exec("UPDATE binding_review SET snapshot = '{broken'");
    raw.close();
    const reopened = openCustody();
    expect(reopened.reviewsFor('ws').current()).toMatchObject({ sequence: 1, snapshot: null });
  });
});
