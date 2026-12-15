import { storageName } from '@inkeep/openknowledge-core/names';
import { afterEach, expect, test, vi } from 'vitest';
import {
  beginPendingDraftMove,
  draftsInPendingMoves,
  finishPendingDraftMove,
  forgetPendingDraftChanges,
} from './pending-draft-moves';
import { cloudBrainScope } from './stored-names.test-helper';

const accountId = 'creator';
const scope = { accountId, storageScope: cloudBrainScope(accountId) };
const movesName =
  storageName('pending-draft-moves-v1', scope.storageScope) ??
  expect.unreachable('a Cloud brain names its moves record');

function addUnreadableMove(): void {
  const recorded = JSON.parse(localStorage.getItem(movesName) ?? '[]');
  localStorage.setItem(movesName, JSON.stringify([{ phase: 'paused' }, ...recorded]));
}

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

test('a recorded move this build cannot read does not hide the moves it can', () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  beginPendingDraftMove(scope, { branch: 'main', fromDocName: 'old', toDocName: 'new' });
  beginPendingDraftMove(scope, { branch: 'main', fromDocName: 'draft', toDocName: 'final' });
  addUnreadableMove();

  expect(draftsInPendingMoves(scope)).toEqual(new Set(['old', 'new', 'draft', 'final']));

  finishPendingDraftMove(scope, { branch: 'main', fromDocName: 'old', toDocName: 'new' });

  expect(draftsInPendingMoves(scope)).toEqual(new Set(['draft', 'final']));
});

test('forgetting a brain’s pending changes leaves no recorded move, even one this build cannot read', () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  beginPendingDraftMove(scope, { branch: 'main', fromDocName: 'old', toDocName: 'new' });
  addUnreadableMove();

  expect(forgetPendingDraftChanges(scope)).toBe(true);

  expect(localStorage.getItem(movesName)).toBeNull();
});
