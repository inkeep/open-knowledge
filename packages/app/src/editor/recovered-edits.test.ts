import { describe, expect, test } from 'vitest';
import { readRecoveredEdits, removeRecoveredEdit, saveRecoveredEdit } from './recovered-edits';
import { cloudBrainScope } from './stored-names.test-helper';

const scope = {
  namespace: '/projects/a',
  accountId: 'account-a',
  storageScope: cloudBrainScope('account-a'),
};
const edit = { documentPath: 'notes', branch: 'main', markdown: 'offline version' };

describe('durable recovered edits', () => {
  test('keeps the full Markdown version across readers and deduplicates repeated cleanup', async () => {
    const saved = await saveRecoveredEdit(scope, edit);
    expect(await saveRecoveredEdit(scope, edit)).toEqual(saved);
    expect(await readRecoveredEdits(scope)).toEqual([saved]);
    await saveRecoveredEdit(scope, { ...edit, markdown: 'new offline version' });
    expect(await readRecoveredEdits(scope)).toHaveLength(2);
  });
  test('records every reason and upgrades a fallback without duplicating the backup', async () => {
    const saved = await saveRecoveredEdit(scope, edit);
    expect(saved.reason).toBe('merge-unavailable');
    const updated = await saveRecoveredEdit(scope, { ...edit, reason: 'document-changed' });
    expect(updated).toMatchObject({ id: saved.id, reason: 'document-changed' });
    expect(await readRecoveredEdits(scope)).toEqual([updated]);
  });
  test('promotes a known editor kind onto a matching legacy backup without replacing a durable kind', async () => {
    const legacy = await saveRecoveredEdit(scope, { ...edit, editorKind: undefined });
    const promoted = await saveRecoveredEdit(scope, { ...edit, editorKind: 'text' });
    expect(promoted).toMatchObject({ id: legacy.id, editorKind: 'text' });
    const retained = await saveRecoveredEdit(scope, { ...edit, editorKind: 'markdown' });
    expect(retained).toMatchObject({ id: legacy.id, editorKind: 'text' });
  });
  test('isolates both brains and accounts', async () => {
    await saveRecoveredEdit(scope, edit);
    expect(
      await readRecoveredEdits({
        ...scope,
        storageScope: cloudBrainScope('account-a', '0e8c9a52-6b1d-4f6e-9c3a-2d7b5e4f1a90'),
      }),
    ).toEqual([]);
    expect(
      await readRecoveredEdits({ ...scope, storageScope: cloudBrainScope('account-b') }),
    ).toEqual([]);
    expect(await readRecoveredEdits({ namespace: '/projects/a' })).toEqual([]);
  });
  test('only removes the explicitly discarded version', async () => {
    const first = await saveRecoveredEdit(scope, edit);
    const second = await saveRecoveredEdit(scope, { ...edit, markdown: '' });
    await removeRecoveredEdit(scope, first.id);
    expect(await readRecoveredEdits(scope)).toEqual([second]);
  });
});
